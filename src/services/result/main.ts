import { z } from 'zod';
import { bootstrap, addHealth, listen } from '../../common/service.ts';
import { createApp, ah, requireRole, requireInternal, HttpError, callJson } from '../../common/http.ts';
import { withInbox, withTx } from '../../common/tx.ts';
import { emitEvent } from '../../common/outbox.ts';
import { consume, purgeQueues } from '../../common/rabbit.ts';
import { QUEUES } from '../../common/topology.ts';
import { upcast } from '../../common/events.ts';
import { clock } from '../../common/clock.ts';
import { config } from '../../common/config.ts';
import { DEPARTMENTS } from '../../common/domain.ts';
import { log } from '../../common/logger.ts';
import { maybeCreateDraft, publishDue, meritInputs, insertEntries } from './revisions.ts';
import { buildMerit } from './merit.ts';

const { sdb } = await bootstrap({ db: 'result' });
const pool = sdb!.pool;
const app = createApp();
addHealth(app, sdb);
const board = requireRole('board_admin');
const staff = requireRole('board_admin', 'ops', 'exam_controller', 'subject_expert');

// ---- revisions & publication (scenarios 12, 14) ----------------------------------------
app.get('/admin/revisions', staff, ah(async (_req, res) => {
  const r = await pool.query(`select r.*, (select count(*) from revision_entries e where e.revision = r.number)::int entries,
      (select count(*) from revision_entries e where e.revision = r.number and e.selected_dept is not null)::int selected from revisions r order by number desc`);
  const runs = await pool.query('select run_id, final, total, batches, array_length(received_batches, 1) received, reason, revision from runs_seen order by coalesce(revision, 0) desc limit 20');
  res.json({ revisions: r.rows, runs: runs.rows });
}));

const Schedule = z.object({ publishAt: z.string().datetime({ offset: true }), reason: z.string().min(3).max(500).optional() });
async function schedule(number: number, b: z.infer<typeof Schedule>) {
  return withTx(pool, async (c) => {
    const rev = (await c.query('select * from revisions where number = $1 for update', [number])).rows[0];
    if (!rev) throw new HttpError(404, 'revision not found');
    if (!['draft', 'scheduled'].includes(rev.status)) throw new HttpError(409, `revision is ${rev.status}`);
    const n = (await c.query('select count(*)::int n from revision_entries where revision = $1', [number])).rows[0].n;
    if (n !== rev.total) throw new HttpError(409, 'revision is incomplete');
    const later = (await c.query(`select number from revisions where number > $1 and status in ('scheduled','published')`, [number])).rows[0];
    if (later) throw new HttpError(409, `a newer revision (${later.number}) is already scheduled or published`);
    const publishAt = new Date(b.publishAt);
    // Publication happens on a whole minute, so "the exact announced minute" is unambiguous.
    publishAt.setUTCSeconds(0, 0);
    const reason = b.reason ?? rev.reason;
    await c.query(`update revisions set status = 'scheduled', publish_at = $2, reason = $3 where number = $1`, [number, publishAt, reason]);
    await emitEvent(c, 'result.revision_scheduled', 1, { revision: number, publishAt: publishAt.toISOString(), reason }, { key: `rev-${number}` });
    return { revision: number, publishAt: publishAt.toISOString(), reason };
  });
}
app.post('/admin/revisions/:n/schedule', board, ah(async (req, res) => res.json(await schedule(Number(req.params.n), Schedule.parse(req.body)))));
app.post('/internal/revisions/:n/schedule', requireInternal, ah(async (req, res) => res.json(await schedule(Number(req.params.n), Schedule.parse(req.body)))));

app.get('/admin/revisions/:n/entries', staff, ah(async (req, res) => {
  const page = Math.max(1, Number(req.query.page ?? 1));
  const r = await pool.query(`select roll_number, rank, selected_dept, entry->>'normalised' normalised, entry->>'raw' raw, entry->>'wrong' wrong, entry->>'shift' shift
     from revision_entries where revision = $1 order by rank limit 50 offset $2`, [req.params.n, (page - 1) * 50]);
  res.json({ page, items: r.rows });
}));

// ---- merit list rebuild from history (scenario 18) ------------------------------------------
async function rebuildMerit(number: number) {
  const rev = (await pool.query('select * from revisions where number = $1', [number])).rows[0];
  if (!rev) throw new HttpError(404, 'revision not found');
  // Read the run's score batches back from the platform's own event history (audit service).
  const entries: any[] = []; let after = 0;
  for (;;) {
    const r = await callJson(`${config.urls.audit}/internal/events?types=evaluation.scores_batch&after=${after}&limit=500`, { timeoutMs: 60_000 });
    if (r.status !== 200) throw new HttpError(502, 'audit history unavailable');
    if (!r.body.length) break;
    for (const ev of r.body) if (ev.envelope.data.runId === rev.run_id) entries.push(...ev.envelope.data.entries);
    after = r.body[r.body.length - 1].seq;
  }
  const unique = [...new Map(entries.map((e) => [e.candidateId, e])).values()];
  const { rows, checksum } = buildMerit(await meritInputs(pool, unique), new Map((await pool.query('select code, vacancies from departments')).rows.map((r: any) => [r.code, r.vacancies])));
  const matches = checksum === rev.checksum && rows.length === rev.total;
  if (matches) await withTx(pool, async (c) => { await insertEntries(c, number, rows); });
  return { revision: number, rebuiltFromEvents: unique.length, checksum, publishedChecksum: rev.checksum, matches, restoredEntries: matches ? rows.length : 0 };
}
app.post('/admin/revisions/:n/rebuild', board, ah(async (req, res) => res.json(await rebuildMerit(Number(req.params.n)))));
app.post('/internal/revisions/:n/rebuild', requireInternal, ah(async (req, res) => res.json(await rebuildMerit(Number(req.params.n)))));
app.post('/internal/revisions/:n/delete-merit', requireInternal, ah(async (req, res) => {
  const rev = (await pool.query('select run_id from revisions where number = $1', [req.params.n])).rows[0];
  const d1 = await pool.query('delete from revision_entries where revision = $1', [req.params.n]);
  const d2 = await pool.query('delete from run_scores where run_id = $1', [rev?.run_id]);
  res.json({ deletedEntries: d1.rowCount, deletedRunScores: d2.rowCount });
}));
app.get('/internal/revisions/:n/merit', requireInternal, ah(async (req, res) => {
  const r = await pool.query('select candidate_id, roll_number, rank, selected_dept, entry from revision_entries where revision = $1 order by rank', [req.params.n]);
  res.json(r.rows);
}));
app.get('/internal/revisions', requireInternal, ah(async (_req, res) => res.json((await pool.query('select * from revisions order by number')).rows)));

// ---- departments --------------------------------------------------------------------
app.get('/departments', staff, ah(async (_req, res) => {
  res.json((await pool.query(`select d.*, (select count(*) from department_deliveries x where x.dept_code = d.code and x.status = 'pending')::int pending,
      (select count(*) from department_deliveries x where x.dept_code = d.code and x.status = 'delivered')::int delivered from departments d order by code`)).rows);
}));
app.get('/departments/deliveries', staff, ah(async (_req, res) => {
  res.json((await pool.query('select id, seq, dept_code, revision, status, attempts, next_attempt_at, last_error, ack, delivered_at, created_at from department_deliveries order by seq desc limit 200')).rows);
}));
// A department can pull (replay) everything sent to it, e.g. after its own outage.
app.get('/departments/me/notifications', requireRole('department'), ah(async (req, res) => {
  const after = Number(req.query.after ?? 0);
  const r = await pool.query('select seq, id, revision, status, ack, delivered_at, payload from department_deliveries where dept_code = $1 and seq > $2 order by seq', [req.user!.deptCode, after]);
  res.json(r.rows);
}));
app.get('/departments/me/selected', requireRole('department'), ah(async (req, res) => {
  const rev = (await pool.query(`select number, reason, published_at from revisions where status = 'published' order by number desc limit 1`)).rows[0];
  if (!rev) return res.json({ published: false });
  const r = await pool.query(`select roll_number, rank, entry->>'fullName' name, entry->>'normalised' normalised from revision_entries where revision = $1 and selected_dept = $2 order by rank`, [rev.number, req.user!.deptCode]);
  res.json({ published: true, revision: rev.number, reason: rev.reason, publishedAt: rev.published_at, selected: r.rows });
}));
app.get('/internal/deliveries', requireInternal, ah(async (_req, res) => res.json((await pool.query('select * from department_deliveries order by seq')).rows)));

// ---- internal -------------------------------------------------------------------------
app.post('/internal/seed-departments', requireInternal, ah(async (req, res) => {
  const b = z.object({ candidates: z.number().int().min(1), selectionRate: z.number().min(0).max(1).default(0.15) }).parse(req.body);
  const per = Math.max(2, Math.round((b.candidates * b.selectionRate) / DEPARTMENTS.length));
  for (const d of DEPARTMENTS) {
    await pool.query(`insert into departments (code, name, vacancies, endpoint_url) values ($1,$2,$3,$4) on conflict (code) do update set vacancies = excluded.vacancies`,
      [d.code, d.name, per, `${config.urls.simulators}/departments/${d.code}/notify`]);
  }
  res.json({ departments: DEPARTMENTS.length, vacanciesEach: per });
}));
app.get('/internal/candidate/:id', requireInternal, ah(async (req, res) => res.json((await pool.query('select * from candidates where candidate_id = $1', [req.params.id])).rows[0] ?? null)));
app.post('/internal/reset', requireInternal, ah(async (_req, res) => {
  await pool.query('truncate candidates, departments, runs_seen, run_scores, revisions, revision_entries, department_deliveries, outbox, processed_messages');
  await pool.query('alter sequence revisions_number_seq restart with 1');
  await purgeQueues([QUEUES.resultEvents.name]);
  res.json({ ok: true });
}));

// ---- events consumed ------------------------------------------------------------------------
await consume(QUEUES.resultEvents, async (msg) => {
  await withInbox(pool, 'result', msg.id, async (c) => {
    const d = msg.data;
    if (msg.type === 'candidate.registered') {
      // On v2; v1 messages (dual-published, or from a producer still on v1) are upcast. Inserts are idempotent.
      Object.assign(d, upcast(msg.type, msg.version, msg.data, 2));
      await c.query(`insert into candidates (candidate_id, roll_number, full_name, dob, dept_code) values ($1,$2,$3,$4,$5) on conflict do nothing`,
        [d.candidateId, d.rollNumber, d.fullName, d.dob, d.deptCode]);
    } else if (msg.type === 'evaluation.scores_batch') {
      await c.query(`insert into runs_seen (run_id, received_batches) values ($1, array[$2]::int[])
         on conflict (run_id) do update set received_batches = case when $2 = any(runs_seen.received_batches) then runs_seen.received_batches else array_append(runs_seen.received_batches, $2) end`, [d.runId, d.batch]);
      for (let i = 0; i < d.entries.length; i += 1000) {
        const part = d.entries.slice(i, i + 1000);
        await c.query(`insert into run_scores (run_id, candidate_id, entry) select $1, * from unnest($2::uuid[], $3::jsonb[]) on conflict do nothing`,
          [d.runId, part.map((e: any) => e.candidateId), part.map((e: any) => JSON.stringify(e))]);
      }
      await maybeCreateDraft(c, d.runId);
    } else if (msg.type === 'evaluation.run_completed') {
      await c.query(`insert into runs_seen (run_id, final, total, batches, checksum, reason, completed) values ($1,$2,$3,$4,$5,$6,$7)
         on conflict (run_id) do update set final = excluded.final, total = excluded.total, batches = excluded.batches, checksum = excluded.checksum, reason = excluded.reason, completed = excluded.completed`,
        [d.runId, d.final, d.total, d.batches, d.checksum, d.reason, d]);
      await maybeCreateDraft(c, d.runId);
    }
  });
}, { prefetch: 20 });

// Scheduler: publishes due revisions. Driven by the platform clock, so tests can move time.
const tick = async () => { try { await publishDue(pool); } catch (err) { log.error('publish tick failed', { err }); } setTimeout(tick, 500); };
void tick();
void clock;
listen(app);
