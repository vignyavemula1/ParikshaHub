import { z } from 'zod';
import { bootstrap, addHealth, listen } from '../../common/service.ts';
import { createApp, ah, requireRole, requireInternal } from '../../common/http.ts';
import { withInbox, withTx } from '../../common/tx.ts';
import { consume, purgeQueues } from '../../common/rabbit.ts';
import { QUEUES } from '../../common/topology.ts';
import { clock } from '../../common/clock.ts';
import { upcast } from '../../common/events.ts';
import { log } from '../../common/logger.ts';
import { inNewTrace } from '../../common/trace.ts';
import { notifyMany, fallback } from './logic.ts';

const { sdb } = await bootstrap({ db: 'notification' });
const pool = sdb!.pool;
const app = createApp();
addHealth(app, sdb);
const staff = requireRole('board_admin', 'ops');

const SMS_DLR_TIMEOUT_MS = Number(process.env.SMS_DLR_TIMEOUT_MS ?? 60_000);
const WA_RECEIPT_TIMEOUT_MS = Number(process.env.WA_RECEIPT_TIMEOUT_MS ?? 15 * 60_000);

// Delivery receipts from the vendors (public endpoint behind the gateway).
app.post('/notifications/dlr', ah(async (req, res) => {
  const b = z.object({ clientRef: z.string().uuid(), status: z.string(), channel: z.string().optional() }).parse(req.body);
  if (b.status === 'delivered') {
    await pool.query(`update notifications set status = 'delivered', delivered_at = $2 where id = $1 and status in ('sent','undelivered','queued')`, [b.clientRef, clock.now()]);
  }
  res.json({ ok: true });
}));

app.get('/notifications/me', requireRole('candidate'), ah(async (req, res) => {
  res.json((await pool.query('select key, channel, status, text, created_at, sent_at, delivered_at from notifications where candidate_id = $1 order by created_at desc', [req.user!.candidateId])).rows);
}));
app.get('/admin/stats', staff, ah(async (_req, res) => {
  const r = await pool.query(`select key, channel, status, count(*)::int n from notifications group by 1,2,3 order by 1,2,3`);
  const unreached = await pool.query(`select key, count(*)::int n from (select candidate_id, key from notifications group by 1,2 having bool_and(status not in ('delivered'))) x group by key`);
  res.json({ breakdown: r.rows, notYetConfirmed: unreached.rows });
}));
app.get('/admin/alerts', requireRole('board_admin', 'ops', 'scanning_agency'), ah(async (_req, res) => res.json((await pool.query('select * from alerts order by seq desc limit 200')).rows)));

// ---- internal ---------------------------------------------------------------------
app.get('/internal/invariants', requireInternal, ah(async (req, res) => {
  const key = String(req.query.key ?? '');
  const dup = await pool.query(`select candidate_id, key, channel, count(*)::int n from notifications group by 1,2,3 having count(*) > 1`); // impossible by UNIQUE
  const perKey = await pool.query(`select count(distinct candidate_id)::int candidates,
      count(distinct candidate_id) filter (where status = 'delivered')::int delivered,
      count(distinct candidate_id) filter (where channel = 'whatsapp')::int via_whatsapp,
      count(*) filter (where fallback_of is not null)::int fallbacks,
      count(*) filter (where status in ('queued','sent'))::int in_flight from notifications where key = $1`, [key]);
  const notDelivered = await pool.query(`select candidate_id from notifications where key = $1 group by candidate_id having not bool_or(status = 'delivered')`, [key]);
  res.json({ key, duplicateRows: dup.rowCount, ...perKey.rows[0], candidatesNotDelivered: notDelivered.rowCount });
}));
app.post('/internal/sweep', requireInternal, ah(async (_req, res) => res.json({ fellBack: await sweep() })));
app.get('/internal/contacts/:id', requireInternal, ah(async (req, res) => res.json((await pool.query('select * from contacts where candidate_id = $1', [req.params.id])).rows[0] ?? null)));
app.post('/internal/reset', requireInternal, ah(async (_req, res) => {
  await pool.query('truncate contacts, notifications, alerts, outbox, processed_messages');
  await purgeQueues([QUEUES.notificationEvents.name, QUEUES.notifySms.name, QUEUES.notifyWhatsapp.name]);
  res.json({ ok: true });
}));

// ---- fallback sweeper: no delivery receipt in time -> try the other channel -----------------
async function sweep() {
  let n = 0;
  const now = clock.nowMs();
  const due = await pool.query(`select * from notifications where status = 'sent' and ((channel = 'sms' and sent_at < $1) or (channel = 'whatsapp' and sent_at < $2)) limit 2000`,
    [new Date(now - SMS_DLR_TIMEOUT_MS), new Date(now - WA_RECEIPT_TIMEOUT_MS)]);
  for (const row of due.rows) {
    await inNewTrace(() => withTx(pool, async (c) => { if (await fallback(c, row, `no delivery receipt after ${row.channel === 'sms' ? SMS_DLR_TIMEOUT_MS : WA_RECEIPT_TIMEOUT_MS} ms`)) n++; }));
  }
  return n;
}
const loop = async () => { try { await sweep(); } catch (err) { log.error('sweep failed', { err }); } setTimeout(loop, 2000); };
void loop();

// ---- events consumed ----------------------------------------------------------------------
await consume(QUEUES.notificationEvents, async (msg) => {
  await withInbox(pool, 'notification', msg.id, async (c) => {
    if (msg.type === 'candidate.registered') {
      // This service is on v2. A v1 message (old producer, or history replay) is upcast to v2.
      const d = upcast(msg.type, msg.version, msg.data, 2);
      await c.query(`insert into contacts (candidate_id, roll_number, phone, whatsapp_opt_in, schema_version) values ($1,$2,$3,$4,$5)
         on conflict (candidate_id) do update set schema_version = greatest(contacts.schema_version, excluded.schema_version)`,
        [d.candidateId, d.rollNumber, d.contact.phone, !!d.contact.whatsapp, msg.version]);
      return;
    }
    const d = msg.data;
    if (msg.type === 'admitcard.generated') {
      const text = d.version > 1
        ? (roll: string) => `SSRB: Your admit card (roll ${roll}) has been REISSUED (version ${d.version}). Your old card is no longer valid. Download the new one at parikshahub.`
        : (roll: string) => `SSRB: Your admit card for roll ${roll} is ready. Download it at parikshahub.`;
      await notifyMany(c, [d.candidateId], `admitcard:v${d.version}`, text);
    } else if (msg.type === 'result.candidates_affected') {
      const text = d.kind === 'correction'
        ? (roll: string) => `SSRB: Your result (roll ${roll}) was revised in revision ${d.revision}: ${d.reason}. See the reason and your updated marks at parikshahub.`
        : (roll: string) => `SSRB: Results are out. Check the result for roll ${roll} at parikshahub.`;
      await notifyMany(c, d.candidateIds, `result:rev${d.revision}`, text);
    } else if (msg.type === 'scan.sheet_corrupt') {
      // Scenario 16: someone is told. The scanning agency and the ops desk both get an alert.
      await c.query(`insert into alerts (kind, audience, message, data) values ('corrupt_sheet', 'scanning_agency,ops', $1, $2)`,
        [`Sheet ${d.serial} from hub ${d.hubId} (batch ${d.batchId}) is corrupt and was isolated: ${d.reason}. Please rescan and re-upload it.`, d]);
    }
  });
}, { prefetch: 20 });

listen(app);
