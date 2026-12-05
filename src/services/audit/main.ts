import { z } from 'zod';
import amqp from 'amqplib';
import { bootstrap, addHealth, listen } from '../../common/service.ts';
import { createApp, ah, requireRole, requireInternal, callJson, HttpError } from '../../common/http.ts';
import { consume, purgeQueues } from '../../common/rabbit.ts';
import { QUEUES, RETRY_TIERS } from '../../common/topology.ts';
import { clock } from '../../common/clock.ts';
import { faults } from '../../common/faults.ts';
import { config } from '../../common/config.ts';
import type { Envelope } from '../../common/events.ts';

// Audit + operations service: stores every event/job (history and tracing) and
// serves the Ops console: health of every component, queue depths, DLQs, the
// platform clock, fault switches and trace lookup.
const { sdb } = await bootstrap({ db: 'audit', relay: false });
const pool = sdb!.pool;
const app = createApp();
addHealth(app, sdb);
const ops = requireRole('ops', 'board_admin');

async function store(msg: Envelope, exchange: string, routingKey: string) {
  await pool.query(`insert into event_log (id, exchange, routing_key, type, version, producer, trace_id, key, occurred_at, envelope)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) on conflict (id) do nothing`,
    [msg.id, exchange, routingKey, msg.type, msg.version, msg.producer, msg.traceId, msg.key ?? null, msg.occurredAt, msg]);
}
await consume(QUEUES.auditEvents, async (msg, meta) => store(msg, 'events', meta.routingKey), { prefetch: 200 });
await consume(QUEUES.auditJobs, async (msg, meta) => store(msg, 'jobs', meta.routingKey), { prefetch: 200 });

// ---- history / tracing ------------------------------------------------------------
app.get('/internal/events', requireInternal, ah(async (req, res) => {
  const types = String(req.query.types ?? '').split(',').filter(Boolean);
  const after = Number(req.query.after ?? 0); const limit = Math.min(5000, Number(req.query.limit ?? 1000));
  const r = await pool.query(`select seq, envelope from event_log where exchange = 'events' and ($1::text[] = '{}' or type = any($1)) and seq > $2 order by seq limit $3`, [types, after, limit]);
  res.json(r.rows.map((x) => ({ seq: Number(x.seq), envelope: x.envelope })));
}));

app.get('/internal/event-counts', requireInternal, ah(async (req, res) => {
  const r = await pool.query(`select type, version, count(*)::int n from event_log where exchange = 'events' and ($1::text is null or type = $1) group by 1,2 order by 1,2`, [req.query.type ?? null]);
  res.json(r.rows);
}));

app.get('/ops/trace/:traceId', ops, ah(async (req, res) => {
  const r = await pool.query(`select seq, exchange, routing_key, type, version, producer, key, occurred_at, received_at, envelope->'data' as data
     from event_log where trace_id = $1 order by occurred_at, seq limit 2000`, [req.params.traceId]);
  res.json({ traceId: req.params.traceId, count: r.rowCount, items: r.rows });
}));

app.get('/ops/events', ops, ah(async (req, res) => {
  const type = req.query.type ? String(req.query.type) : null; const key = req.query.key ? String(req.query.key) : null;
  const r = await pool.query(`select seq, exchange, routing_key, type, version, producer, trace_id, key, occurred_at from event_log
     where ($1::text is null or type like $1 || '%') and ($2::text is null or key = $2) order by seq desc limit 200`, [type, key]);
  res.json(r.rows);
}));

app.get('/ops/alerts', ops, ah(async (_req, res) => {
  const r = await pool.query(`select seq, type, occurred_at, envelope->'data' as data, trace_id from event_log
     where type in ('scan.sheet_corrupt', 'payment.needs_review', 'result.delivery_failing') order by seq desc limit 100`);
  res.json(r.rows);
}));

// ---- health / queues ----------------------------------------------------------------
const SERVICES = ['registration', 'payment', 'allocation', 'admitcard', 'exam', 'evaluation', 'result', 'notification', 'query', 'simulators'] as const;
app.get('/ops/health', ops, ah(async (_req, res) => {
  const out = await Promise.all(SERVICES.map(async (s) => {
    const t0 = Date.now();
    try { const r = await callJson(`${(config.urls as any)[s]}/health`, { timeoutMs: 2000 }); return { service: s, status: r.status === 200 ? 'up' : 'degraded', ms: Date.now() - t0, pid: r.body?.pid }; } catch { return { service: s, status: 'down', ms: Date.now() - t0 }; }
  }));
  res.json([{ service: 'audit', status: 'up', ms: 0 }, ...out]);
}));

app.get('/ops/queues', ops, ah(async (_req, res) => {
  const u = new URL(config.rabbitMgmtUrl);
  const r = await fetch(`${u.origin}/api/queues?columns=name,messages,messages_ready,messages_unacknowledged,consumers,message_stats`, {
    headers: { authorization: 'Basic ' + Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64') }, signal: AbortSignal.timeout(3000),
  });
  if (!r.ok) throw new HttpError(502, `rabbitmq management API: ${r.status}`);
  const list = (await r.json()) as any[];
  res.json(list.map((q) => ({ name: q.name, messages: q.messages, ready: q.messages_ready, unacked: q.messages_unacknowledged, consumers: q.consumers,
    publishRate: q.message_stats?.publish_details?.rate ?? 0, ackRate: q.message_stats?.ack_details?.rate ?? 0 })).sort((a, b) => a.name.localeCompare(b.name)));
}));

/** Move messages from a dead-letter queue back to their main queue (after fixing the cause). */
app.post('/ops/dlq/:queue/replay', requireRole('ops'), ah(async (req, res) => {
  const queue = String(req.params.queue);
  if (!Object.values(QUEUES).some((q) => q.name === queue)) throw new HttpError(404, 'unknown queue');
  const conn = await amqp.connect(config.rabbitUrl); const ch = await conn.createConfirmChannel();
  let moved = 0;
  for (;;) {
    const m = await ch.get(`${queue}.dlq`, { noAck: false });
    if (!m) break;
    const headers = { ...m.properties.headers, 'x-attempt': 1, 'x-replayed-from-dlq': true };
    ch.sendToQueue(queue, m.content, { persistent: true, headers, priority: m.properties.priority, messageId: m.properties.messageId });
    await ch.waitForConfirms(); ch.ack(m); moved++;
  }
  await ch.close(); await conn.close();
  res.json({ moved });
}));

app.get('/ops/dlq/:queue', ops, ah(async (req, res) => {
  const conn = await amqp.connect(config.rabbitUrl); const ch = await conn.createChannel();
  const items: any[] = [];
  for (let i = 0; i < 50; i++) { const m = await ch.get(`${req.params.queue}.dlq`, { noAck: false }); if (!m) break; items.push({ headers: m.properties.headers, body: JSON.parse(m.content.toString()) }); }
  await ch.close(); await conn.close(); // closing without ack returns them to the DLQ
  res.json(items);
}));
void RETRY_TIERS;

// ---- clock & faults -------------------------------------------------------------------
app.get('/ops/clock', ah(async (_req, res) => res.json({ now: clock.now().toISOString(), offsetMs: await clock.getOffset() })));
app.post('/ops/clock', requireRole('ops'), ah(async (req, res) => {
  const b = z.object({ offsetMs: z.number().optional(), advanceMs: z.number().optional(), setTo: z.string().datetime({ offset: true }).optional() }).parse(req.body);
  if (b.setTo) await clock.setOffset(Date.parse(b.setTo) - Date.now());
  else if (b.offsetMs !== undefined) await clock.setOffset(b.offsetMs);
  else if (b.advanceMs !== undefined) await clock.advance(b.advanceMs);
  res.json({ now: clock.now().toISOString(), offsetMs: await clock.getOffset() });
}));
app.get('/ops/faults', ops, ah(async (_req, res) => res.json(await faults.all())));
app.put('/ops/faults/:area', requireRole('ops'), ah(async (req, res) => { await faults.set(String(req.params.area), req.body ?? {}); res.json({ ok: true }); }));

app.post('/internal/reset', requireInternal, ah(async (_req, res) => {
  await pool.query('truncate event_log, outbox, processed_messages');
  await purgeQueues([QUEUES.auditEvents.name, QUEUES.auditJobs.name]);
  res.json({ ok: true });
}));

listen(app);
