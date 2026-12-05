import { z } from 'zod';
import { createApp, ah, requireRole, requireInternal, HttpError, callJson } from '../../common/http.ts';
import { addHealth, listen } from '../../common/service.ts';
import { connectRabbit, consume, purgeQueues } from '../../common/rabbit.ts';
import { QUEUES } from '../../common/topology.ts';
import { clock } from '../../common/clock.ts';
import { newRedis } from '../../common/redis.ts';
import { config } from '../../common/config.ts';
import { BUCKETS, getObject } from '../../common/s3.ts';
import { log } from '../../common/logger.ts';
import type { Envelope } from '../../common/events.ts';

// Query service: the public read side. It answers admit-card status and downloads,
// QR verification and result lookups from Redis read models built from events.
// It has no database of its own and never calls the services that own the data,
// so it keeps serving when scoring, results or admit-card services are down
// (scenarios 6 and 12). The read models can be rebuilt at any time by replaying
// the event history kept by the audit service (POST /internal/rebuild).
await clock.start();
await connectRabbit();
const rd = newRedis(Number(process.env.READ_MODEL_DB ?? 1));

const K = {
  ac: (cid: string) => `ac:${cid}`, acQueue: 'ac:queue', acRate: (bucket: number) => `ac:rate:${bucket}`,
  qr: (token: string) => `qr:${token}`, cand: (cid: string) => `cand:${cid}`,
  revMeta: (rev: number) => `res:rev:${rev}:meta`, revEntries: (rev: number) => `res:rev:${rev}:entries`, schedule: 'res:schedule',
};
const maskRoll = (r: string) => (r ? `${r.slice(0, 2)}****${r.slice(-2)}` : '');

// ---- projection handlers (also used by rebuild) -------------------------------
async function apply(msg: Envelope) {
  const d = msg.data;
  switch (msg.type) {
    case 'allocation.seat_assigned':
      await rd.hset(K.cand(d.candidateId), { rollNumber: d.rollNumber, centreCode: d.centreCode, shift: String(d.shift) });
      break;
    case 'admitcard.queued': {
      const cur = Number((await rd.hget(K.ac(d.candidateId), 'version')) ?? 0);
      if (d.version < cur) return;
      await rd.zadd(K.acQueue, (10 - d.priority) * 1e12 + d.seq, `${d.candidateId}:${d.version}`);
      await rd.hset(K.ac(d.candidateId), { status: 'queued', version: String(d.version), priority: String(d.priority), reason: d.reason, queuedAt: msg.occurredAt });
      break;
    }
    case 'admitcard.generated': {
      await rd.zrem(K.acQueue, `${d.candidateId}:${d.version}`);
      const cur = Number((await rd.hget(K.ac(d.candidateId), 'version')) ?? 0);
      await rd.set(K.qr(d.token), JSON.stringify({ valid: true, version: d.version, roll: maskRoll(d.rollNumber), centreCode: d.centreCode, centreName: d.centreName,
        district: d.district, shift: d.shift, examAt: d.examAt, photoVersion: d.photoVersion, issuedAt: msg.occurredAt }), 'NX');
      await rd.incr(K.acRate(Math.floor(Date.parse(msg.occurredAt) / 10_000)));
      await rd.expire(K.acRate(Math.floor(Date.parse(msg.occurredAt) / 10_000)), 600);
      if (d.version < cur) return;
      await rd.hset(K.ac(d.candidateId), { status: 'generated', version: String(d.version), token: d.token, objectKey: d.objectKey, rollNumber: d.rollNumber,
        centreCode: d.centreCode, centreName: d.centreName, shift: String(d.shift), seatNo: String(d.seatNo), examAt: d.examAt, generatedAt: msg.occurredAt });
      await rd.hset(K.cand(d.candidateId), { rollNumber: d.rollNumber });
      break;
    }
    case 'admitcard.revoked': {
      // Invariant 8: a replaced card shows as invalid everywhere, including its QR code.
      await rd.zrem(K.acQueue, `${d.candidateId}:${d.version}`);
      const prev = JSON.parse((await rd.get(K.qr(d.token))) ?? '{}');
      await rd.set(K.qr(d.token), JSON.stringify({ ...prev, valid: false, version: d.version, reason: d.reason, revokedAt: msg.occurredAt }));
      break;
    }
    case 'result.revision_staged':
      await rd.hset(K.revMeta(d.revision), { revision: String(d.revision), reason: d.reason, total: String(d.total), checksum: d.checksum, runId: d.runId, stagedAt: msg.occurredAt });
      break;
    case 'result.revision_entries': {
      const fields: Record<string, string> = {};
      for (const e of d.entries) fields[e.rollNumber] = JSON.stringify(e);
      await rd.hset(K.revEntries(d.revision), fields);
      await rd.hset(K.revMeta(d.revision), { [`batch:${d.batch}`]: String(d.entries.length) });
      break;
    }
    case 'result.revision_scheduled':
      // Staged in advance; becomes visible when the platform clock reaches publishAt. Every
      // query replica compares against the same clock, so it goes live for everyone at once.
      await rd.hset(K.revMeta(d.revision), { publishAt: d.publishAt, scheduledReason: d.reason });
      await rd.zadd(K.schedule, Date.parse(d.publishAt), String(d.revision));
      break;
    case 'result.revision_published':
      await rd.hset(K.revMeta(d.revision), { publishedEventAt: msg.occurredAt });
      break;
    default: break;
  }
}

// In-process cache of the publication schedule (refreshed every second) keeps peak lookups to one Redis HGET each.
interface RevInfo { revision: number; publishAt: number; reason: string; total: number; complete: boolean }
let schedule: RevInfo[] = [];
async function refreshSchedule() {
  try {
    const revs = await rd.zrange(K.schedule, 0, -1, 'WITHSCORES');
    const out: RevInfo[] = [];
    for (let i = 0; i < revs.length; i += 2) {
      const revision = Number(revs[i]); const meta = await rd.hgetall(K.revMeta(revision));
      const received = Object.entries(meta).filter(([k]) => k.startsWith('batch:')).reduce((s, [, v]) => s + Number(v), 0);
      out.push({ revision, publishAt: Number(revs[i + 1]), reason: meta.scheduledReason ?? meta.reason, total: Number(meta.total ?? 0), complete: received === Number(meta.total ?? -1) });
    }
    schedule = out.sort((a, b) => a.revision - b.revision);
  } catch (err) { log.warn('schedule refresh failed', { err }); }
}
await refreshSchedule();
setInterval(refreshSchedule, 1000).unref();

/** Revisions visible right now: scheduled time reached AND all entries present. */
const visibleRevisions = () => schedule.filter((r) => r.publishAt <= clock.nowMs() && r.complete);

const app = createApp();
addHealth(app);

// ---- admit cards ----------------------------------------------------------------
app.get('/public/admit-cards/me', requireRole('candidate'), ah(async (req, res) => {
  const cid = req.user!.candidateId!;
  const ac = await rd.hgetall(K.ac(cid));
  if (!ac.status) return res.json({ status: 'not_released', message: 'Admit cards have not been released for you yet.' });
  if (ac.status === 'queued') {
    const rank = await rd.zrank(K.acQueue, `${cid}:${ac.version}`);
    const pending = await rd.zcard(K.acQueue);
    const now = Math.floor(clock.nowMs() / 10_000);
    let produced = 0;
    for (let b = now - 5; b <= now; b++) produced += Number((await rd.get(K.acRate(b))) ?? 0);
    const perSec = produced / 60;
    const position = rank === null ? null : rank + 1;
    return res.json({ status: 'queued', version: Number(ac.version), position, pending, reason: ac.reason,
      estimatedSeconds: position && perSec > 0 ? Math.ceil(position / perSec) : null, message: position ? `Your admit card is being prepared. ${position - 1} cards are ahead of yours.` : 'Your admit card is being prepared.' });
  }
  res.json({ status: ac.status, version: Number(ac.version), rollNumber: ac.rollNumber, centreCode: ac.centreCode, centreName: ac.centreName,
    shift: Number(ac.shift), seatNo: Number(ac.seatNo), examAt: ac.examAt, generatedAt: ac.generatedAt, token: ac.token, downloadUrl: '/api/public/admit-cards/me/download' });
}));

app.get('/public/admit-cards/me/download', requireRole('candidate'), ah(async (req, res) => {
  const ac = await rd.hgetall(K.ac(req.user!.candidateId!));
  if (ac.status !== 'generated') throw new HttpError(409, 'Your admit card is not ready yet');
  const pdf = await getObject(BUCKETS.admitCards, ac.objectKey);
  res.setHeader('content-disposition', `attachment; filename="admit-card-${ac.rollNumber}-v${ac.version}.pdf"`);
  res.type('application/pdf').send(pdf);
}));

app.get('/public/verify/:token', ah(async (req, res) => {
  const token = z.string().uuid().safeParse(req.params.token);
  if (!token.success) return res.status(404).json({ valid: false, reason: 'unknown card' });
  const v = await rd.get(K.qr(token.data));
  if (!v) return res.status(404).json({ valid: false, reason: 'unknown card' });
  res.json(JSON.parse(v));
}));

// ---- results --------------------------------------------------------------------
function present(e: any, history: any[]) {
  return { ...e, dob: undefined, candidateId: undefined, history };
}
async function lookup(roll: string) {
  const vis = visibleRevisions();
  if (!vis.length) return null;
  const history: any[] = [];
  let latest: any = null;
  for (const r of vis) {
    const raw = await rd.hget(K.revEntries(r.revision), roll);
    if (!raw) continue;
    const e = JSON.parse(raw);
    history.push({ revision: r.revision, reason: r.reason, publishedAt: new Date(r.publishAt).toISOString(), raw: e.raw, normalised: e.normalised, rank: e.rank, selectedDept: e.selectedDept, changes: e.changes ?? [] });
    latest = { ...e, revision: r.revision, publishedAt: new Date(r.publishAt).toISOString(), revisionReason: r.reason };
  }
  return latest ? { latest, history } : null;
}

app.get('/public/results/status', ah(async (_req, res) => {
  const vis = visibleRevisions();
  const next = schedule.find((r) => r.publishAt > clock.nowMs());
  res.json({ published: vis.length > 0, currentRevision: vis.at(-1)?.revision ?? null, revisions: vis.map((r) => ({ revision: r.revision, reason: r.reason, publishedAt: new Date(r.publishAt).toISOString() })),
    nextScheduled: next ? { publishAt: new Date(next.publishAt).toISOString() } : null, serverTime: clock.now().toISOString() });
}));

app.get('/public/results/lookup', ah(async (req, res) => {
  const q = z.object({ roll: z.string().regex(/^\d{8}$/), dob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).parse(req.query);
  const out = await lookup(q.roll);
  // Same answer for "no such roll" and "wrong date of birth": no enumeration of candidates (invariant 10).
  if (!out || String(out.latest.dob).slice(0, 10) !== q.dob) {
    if (!visibleRevisions().length) return res.status(425).json({ error: 'Results are not published yet' });
    return res.status(404).json({ error: 'No result found for this roll number and date of birth' });
  }
  res.json(present(out.latest, out.history));
}));

app.get('/public/results/me', requireRole('candidate'), ah(async (req, res) => {
  const roll = await rd.hget(K.cand(req.user!.candidateId!), 'rollNumber');
  if (!visibleRevisions().length) return res.json({ published: false });
  if (!roll) throw new HttpError(404, 'No result for this candidate');
  const out = await lookup(roll);
  if (!out) return res.json({ published: true, found: false });
  res.json({ published: true, found: true, ...present(out.latest, out.history) });
}));

// ---- internal ---------------------------------------------------------------------
const TYPES = ['allocation.seat_assigned', 'admitcard.queued', 'admitcard.generated', 'admitcard.revoked', 'result.revision_staged', 'result.revision_entries', 'result.revision_scheduled', 'result.revision_published'];

app.post('/internal/rebuild', requireInternal, ah(async (_req, res) => {
  // Rebuild every read model from the audit service's event history.
  const t0 = Date.now();
  await rd.flushdb();
  let after = 0; let applied = 0;
  for (;;) {
    const r = await callJson(`${config.urls.audit}/internal/events?types=${TYPES.join(',')}&after=${after}&limit=2000`, { timeoutMs: 60_000 });
    if (r.status !== 200) throw new HttpError(502, `audit unavailable: ${r.status}`);
    const page = r.body as { seq: number; envelope: Envelope }[];
    if (!page.length) break;
    for (const ev of page) { await apply(ev.envelope); applied++; }
    after = page[page.length - 1].seq;
  }
  await refreshSchedule();
  res.json({ rebuilt: true, eventsApplied: applied, ms: Date.now() - t0 });
}));

app.get('/internal/qr/:token', requireInternal, ah(async (req, res) => res.json(JSON.parse((await rd.get(K.qr(req.params.token as string))) ?? 'null'))));
app.get('/internal/admitcard/:cid', requireInternal, ah(async (req, res) => res.json(await rd.hgetall(K.ac(req.params.cid as string)))));
app.get('/internal/revision/:rev', requireInternal, ah(async (req, res) => {
  const rev = Number(req.params.rev);
  const entries = await rd.hgetall(K.revEntries(rev));
  res.json({ meta: await rd.hgetall(K.revMeta(rev)), entries: Object.values(entries).map((x) => JSON.parse(x)) });
}));

app.post('/internal/reset', requireInternal, ah(async (_req, res) => {
  await rd.flushdb(); schedule = [];
  await purgeQueues([QUEUES.queryEvents.name]);
  res.json({ ok: true });
}));

await consume(QUEUES.queryEvents, async (msg) => { await apply(msg); }, { prefetch: 100 });
listen(app);
