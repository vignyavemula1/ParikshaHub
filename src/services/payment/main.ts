import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { bootstrap, addHealth, listen } from '../../common/service.ts';
import { createApp, ah, requireRole, requireInternal, HttpError } from '../../common/http.ts';
import { withInbox, withTx } from '../../common/tx.ts';
import { emitEvent } from '../../common/outbox.ts';
import { consume, purgeQueues } from '../../common/rabbit.ts';
import { QUEUES } from '../../common/topology.ts';
import { clock } from '../../common/clock.ts';
import { EXAM } from '../../common/domain.ts';
import { log } from '../../common/logger.ts';
import { startPayment, settle, verifyGatewaySignature, startReconciler, startRefundWorker, reconcileOne } from './logic.ts';

const { sdb } = await bootstrap({ db: 'payment' });
const pool = sdb!.pool;
const app = createApp();
addHealth(app, sdb);

// ---- candidate endpoints ------------------------------------------------------
app.post('/payments/exam-fee', requireRole('candidate'), ah(async (req, res) => {
  const cid = req.user!.candidateId!;
  const acct = await pool.query('select fee_waiver from fee_accounts where candidate_id = $1', [cid]);
  if (!acct.rowCount) throw new HttpError(409, 'Your application is still being processed. Try again in a few seconds.');
  if (acct.rows[0].fee_waiver) throw new HttpError(409, 'You have a fee waiver; no payment is needed.');
  res.json(await startPayment(pool, cid, 'exam_fee', 'exam_fee', EXAM.feeRupees));
}));

app.post('/payments/objections/:objectionId', requireRole('candidate'), ah(async (req, res) => {
  const oid = z.string().uuid().parse(req.params.objectionId);
  const ch = await pool.query('select * from objection_charges where objection_id = $1', [oid]);
  if (!ch.rowCount) throw new HttpError(404, 'Objection not found yet. If you just filed it, retry in a moment.');
  if (ch.rows[0].candidate_id !== req.user!.candidateId) throw new HttpError(403, 'Not your objection');
  res.json(await startPayment(pool, ch.rows[0].candidate_id, 'objection', oid, ch.rows[0].amount));
}));

app.get('/payments/me', requireRole('candidate'), ah(async (req, res) => {
  const cid = req.user!.candidateId!;
  const p = await pool.query('select id, purpose, purpose_ref, amount, status, created_at, settled_at from payments where candidate_id = $1 order by created_at desc', [cid]);
  const r = await pool.query('select id, payment_id, amount, reason, status, created_at, completed_at from refunds where candidate_id = $1 order by created_at desc', [cid]);
  const a = await pool.query('select fee_waiver from fee_accounts where candidate_id = $1', [cid]);
  res.json({ feeWaiver: a.rows[0]?.fee_waiver ?? null, payments: p.rows, refunds: r.rows });
}));

app.post('/payments/:id/refresh', requireRole('candidate'), ah(async (req, res) => {
  const p = await pool.query('select candidate_id from payments where id = $1', [req.params.id]);
  if (!p.rowCount || p.rows[0].candidate_id !== req.user!.candidateId) throw new HttpError(404, 'not found');
  await reconcileOne(pool, req.params.id as string);
  const f = await pool.query('select id, status from payments where id = $1', [req.params.id]);
  res.json(f.rows[0]);
}));

// ---- gateway callback (public, but HMAC-signed by the gateway) -----------------
app.post('/payments/gateway/callback', ah(async (req, res) => {
  const raw = req.rawBody ?? Buffer.from('');
  if (!verifyGatewaySignature(raw, req.header('x-gateway-signature'))) throw new HttpError(401, 'bad signature');
  const body = JSON.parse(raw.toString());
  const effect = await settle(pool, body.orderId, body.status, 'callback', body.txnId ?? null, body);
  res.json({ ok: true, effect });
}));

// ---- finance ------------------------------------------------------------------
app.get('/finance/summary', requireRole('finance', 'board_admin', 'ops'), ah(async (_req, res) => {
  const p = await pool.query(`select purpose, status, count(*)::int n, coalesce(sum(amount),0)::int amount from payments group by purpose, status order by purpose, status`);
  const r = await pool.query(`select reason, status, count(*)::int n, coalesce(sum(amount),0)::int amount from refunds group by reason, status`);
  const s = await pool.query(`select source, effect, count(*)::int n from payment_signals group by source, effect order by source, effect`);
  const review = await pool.query(`select count(*)::int n from payments where needs_review`);
  res.json({ payments: p.rows, refunds: r.rows, signals: s.rows, needsReview: review.rows[0].n });
}));

app.get('/finance/payments', requireRole('finance', 'board_admin', 'ops'), ah(async (req, res) => {
  const status = req.query.status ? String(req.query.status) : null;
  const page = Math.max(1, Number(req.query.page ?? 1));
  const r = await pool.query(`select p.*, (select count(*) from payment_signals s where s.payment_id = p.id)::int signals
      from payments p where ($1::text is null or status = $1 or ($1 = 'review' and needs_review)) order by updated_at desc limit 50 offset $2`, [status, (page - 1) * 50]);
  res.json({ items: r.rows, page });
}));

app.get('/finance/payments/:id/signals', requireRole('finance', 'board_admin', 'ops'), ah(async (req, res) => {
  const r = await pool.query('select * from payment_signals where payment_id = $1 order by seq', [req.params.id]);
  res.json(r.rows);
}));

app.get('/finance/refunds', requireRole('finance', 'board_admin', 'ops'), ah(async (_req, res) => {
  const r = await pool.query('select * from refunds order by created_at desc limit 200');
  res.json(r.rows);
}));

// ---- internal (runner) ----------------------------------------------------------
app.get('/internal/invariants', requireInternal, ah(async (_req, res) => {
  // Platform-side view; the runner also checks the gateway simulator's own ledger.
  const multi = await pool.query(`select candidate_id, purpose, purpose_ref, count(*)::int n from payments where status in ('success','waived')
                                  group by 1,2,3 having count(*) > 1`);
  const dupRefunds = await pool.query(`select refund_key, count(*)::int n from refunds group by 1 having count(*) > 1`);
  const dupUnrefunded = await pool.query(`select p.id from payments p left join refunds r on r.refund_key = 'duplicate:' || p.id where p.status = 'duplicate' and r.id is null`);
  res.json({ multipleSuccess: multi.rows, duplicateRefundKeys: dupRefunds.rows, duplicatesWithoutRefund: dupUnrefunded.rows });
}));

app.get('/internal/payments', requireInternal, ah(async (req, res) => {
  const r = await pool.query('select * from payments where ($1::uuid is null or candidate_id = $1) order by created_at', [req.query.candidateId ?? null]);
  const f = await pool.query('select * from refunds where ($1::uuid is null or candidate_id = $1) order by created_at', [req.query.candidateId ?? null]);
  res.json({ payments: r.rows, refunds: f.rows });
}));

app.post('/internal/reconcile-now', requireInternal, ah(async (_req, res) => {
  const r = await pool.query(`select id from payments where status in ('created','pending','unknown')`);
  for (const row of r.rows) await reconcileOne(pool, row.id);
  res.json({ reconciled: r.rowCount });
}));

app.post('/internal/reset', requireInternal, ah(async (_req, res) => {
  await pool.query('truncate fee_accounts, payments, payment_signals, objection_charges, refunds, outbox, processed_messages');
  await purgeQueues([QUEUES.paymentEvents.name]);
  res.json({ ok: true });
}));

// ---- events consumed ------------------------------------------------------------
await consume(QUEUES.paymentEvents, async (msg) => {
  await withInbox(pool, 'payment', msg.id, async (c) => {
    const d = msg.data;
    if (msg.type === 'candidate.registered') {
      const ins = await c.query('insert into fee_accounts (candidate_id, fee_waiver) values ($1,$2) on conflict do nothing returning candidate_id', [d.candidateId, d.feeWaiver]);
      if (!ins.rowCount) return;
      const now = clock.now();
      if (d.feeWaiver || d.seedPrepaid) {
        // Waiver (eligibility decided at application) or demo data that arrives already paid.
        const id = randomUUID();
        await c.query(`insert into payments (id, candidate_id, purpose, purpose_ref, amount, status, gateway_txn_id, created_at, updated_at, settled_at)
                       values ($1,$2,'exam_fee','exam_fee',$3,$4,$5,$6,$6,$6) on conflict do nothing`,
          [id, d.candidateId, d.feeWaiver ? 0 : EXAM.feeRupees, d.feeWaiver ? 'waived' : 'success', d.feeWaiver ? null : 'SEED', now]);
        await emitEvent(c, 'payment.fee_settled', 1, { candidateId: d.candidateId, paymentId: id, waived: !!d.feeWaiver, amount: d.feeWaiver ? 0 : EXAM.feeRupees }, { key: d.candidateId });
      }
    } else if (msg.type === 'objection.filed') {
      await c.query(`insert into objection_charges (objection_id, candidate_id, questions, amount, status) values ($1,$2,$3,$4,'awaiting_payment') on conflict do nothing`,
        [d.objectionId, d.candidateId, d.questions.length, d.questions.length * EXAM.objectionFeePerQuestion]);
    } else if (msg.type === 'objection.decided') {
      await c.query("update objection_charges set status = 'decided' where objection_id = $1", [d.objectionId]);
      if (d.refundAmount > 0) {
        const p = await c.query(`select id, candidate_id from payments where purpose = 'objection' and purpose_ref = $1 and status = 'success'`, [d.objectionId]);
        if (!p.rowCount) throw new Error(`no successful payment for upheld objection ${d.objectionId}`);
        // refund_key is UNIQUE: however many times this event arrives, one refund row exists (invariant 1).
        await c.query(`insert into refunds (id, refund_key, payment_id, candidate_id, amount, reason, status, next_attempt_at, created_at)
                       values ($1,$2,$3,$4,$5,'objection_upheld','pending',$6,$6) on conflict (refund_key) do nothing`,
          [randomUUID(), `objection:${d.objectionId}`, p.rows[0].id, p.rows[0].candidate_id, d.refundAmount, clock.now()]);
      }
    }
  });
});

startReconciler(pool);
startRefundWorker(pool);
log.info('payment service ready');
listen(app);
