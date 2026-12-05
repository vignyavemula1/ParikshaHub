import { randomUUID, createHmac, timingSafeEqual } from 'node:crypto';
import type pg from 'pg';
import { withTx } from '../../common/tx.ts';
import { emitEvent } from '../../common/outbox.ts';
import { clock } from '../../common/clock.ts';
import { config } from '../../common/config.ts';
import { callJson, HttpError } from '../../common/http.ts';
import { log } from '../../common/logger.ts';
import { inNewTrace } from '../../common/trace.ts';

// ---- Payment state machine ----------------------------------------------------
//  created --(gateway accepted)--> pending --(success signal)--> success
//     |                              |  \--(failed signal)---> failed (candidate may retry)
//     \--(create timed out)--> unknown --(status query / callback)--> success | failed
//  A success signal for an order when another order for the same purpose already
//  succeeded -> 'duplicate' + automatic refund (net charge stays exactly one).
//  A success is never undone by a later 'failed' signal: it is flagged for review.

export const verifyGatewaySignature = (raw: Buffer, sig: string | undefined) => {
  if (!sig) return false;
  const expected = createHmac('sha256', config.gatewayWebhookSecret).update(raw).digest('hex');
  const a = Buffer.from(expected); const b = Buffer.from(sig);
  return a.length === b.length && timingSafeEqual(a, b);
};

export async function startPayment(pool: pg.Pool, candidateId: string, purpose: 'exam_fee' | 'objection', purposeRef: string, amount: number) {
  // Step 1 (transaction): decide whether a new order may be created.
  const decision = await withTx(pool, async (c) => {
    // Serialise per candidate+purpose with a transaction-scoped advisory lock.
    await c.query('select pg_advisory_xact_lock(hashtext($1))', [`${candidateId}:${purpose}:${purposeRef}`]);
    const existing = await c.query(
      `select * from payments where candidate_id = $1 and purpose = $2 and purpose_ref = $3 and status in ('success','waived','created','pending','unknown')
       order by created_at desc limit 1`, [candidateId, purpose, purposeRef]);
    if (existing.rowCount) return { kind: 'existing' as const, payment: existing.rows[0] };
    const id = randomUUID(); const now = clock.now();
    await c.query(`insert into payments (id, candidate_id, purpose, purpose_ref, amount, status, created_at, updated_at)
                   values ($1,$2,$3,$4,$5,'created',$6,$6)`, [id, candidateId, purpose, purposeRef, amount, now]);
    return { kind: 'new' as const, id };
  });

  if (decision.kind === 'existing') {
    const p = decision.payment;
    if (p.status === 'success' || p.status === 'waived') return { paymentId: p.id, status: p.status, message: 'Already paid' };
    // An attempt is in flight: never create a second order. Ask the gateway what happened instead.
    await reconcileOne(pool, p.id);
    const fresh = await pool.query('select id, status from payments where id = $1', [p.id]);
    return { paymentId: p.id, status: fresh.rows[0].status, message: 'A previous attempt is still being confirmed with the gateway' };
  }

  // Step 2 (outside any transaction): call the gateway with our payment ID as idempotency key.
  try {
    const r = await callJson(`${config.urls.simulators}/gateway/orders`, {
      body: { orderId: decision.id, amount, purpose, callbackUrl: `${config.urls.platformCallbackBase}/api/payments/gateway/callback` },
      timeoutMs: 3000,
    });
    if (r.status >= 500) throw new Error(`gateway ${r.status}`);
    await recordSignal(pool, decision.id, 'create', 'accepted', 'pending', r.body);
    await pool.query("update payments set status = 'pending', updated_at = $2 where id = $1 and status = 'created'", [decision.id, clock.now()]);
    return { paymentId: decision.id, status: 'pending', message: 'Payment initiated at gateway' };
  } catch (err: any) {
    // Timeout or network error: we do NOT know whether the candidate was charged.
    log.warn('gateway create failed/timed out; outcome unknown', { paymentId: decision.id, err: err?.message });
    await recordSignal(pool, decision.id, 'create', 'timeout', 'unknown', { error: String(err?.message) });
    await pool.query("update payments set status = 'unknown', updated_at = $2 where id = $1 and status = 'created'", [decision.id, clock.now()]);
    return { paymentId: decision.id, status: 'unknown', message: 'The gateway did not respond. We will confirm your payment automatically; do not pay again.' };
  }
}

async function recordSignal(exec: { query: any }, paymentId: string, source: string, reported: string, effect: string, raw: unknown) {
  await exec.query('insert into payment_signals (payment_id, source, reported, effect, raw) values ($1,$2,$3,$4,$5)', [paymentId, source, reported, effect, raw ?? null]);
}

/** Apply a success/failed signal from a callback or a status query. Idempotent. */
export async function settle(pool: pg.Pool, paymentId: string, reported: 'success' | 'failed' | 'pending' | 'not_found', source: string, txnId: string | null, raw: unknown) {
  return withTx(pool, async (c) => {
    const r = await c.query('select * from payments where id = $1 for update', [paymentId]);
    if (!r.rowCount) { log.warn('signal for unknown payment', { paymentId }); return 'unknown_payment'; }
    const p = r.rows[0];
    const now = clock.now();
    let effect = 'ignored';
    if (reported === 'success') {
      if (p.status === 'success' || p.status === 'duplicate') {
        effect = 'ignored_duplicate_signal';
      } else {
        await c.query('select pg_advisory_xact_lock(hashtext($1))', [`${p.candidate_id}:${p.purpose}:${p.purpose_ref}`]);
        const other = await c.query(`select id from payments where candidate_id = $1 and purpose = $2 and purpose_ref = $3 and status in ('success','waived') and id <> $4`,
          [p.candidate_id, p.purpose, p.purpose_ref, p.id]);
        if (other.rowCount) {
          // Money was taken twice at the gateway (e.g. it said 'failed' and later succeeded). Refund this one, exactly once.
          await c.query("update payments set status = 'duplicate', gateway_txn_id = $2, updated_at = $3, settled_at = $3 where id = $1", [p.id, txnId, now]);
          await c.query(`insert into refunds (id, refund_key, payment_id, candidate_id, amount, reason, status, next_attempt_at, created_at)
                         values ($1,$2,$3,$4,$5,'duplicate_charge','pending',$6,$6) on conflict (refund_key) do nothing`,
            [randomUUID(), `duplicate:${p.id}`, p.id, p.candidate_id, p.amount, now]);
          effect = 'duplicate_charge_refund_scheduled';
        } else {
          if (p.status === 'failed') {
            await c.query('update payments set needs_review = true, review_note = $2 where id = $1', [p.id, 'success arrived after failure was reported']);
          }
          await c.query("update payments set status = 'success', gateway_txn_id = $2, updated_at = $3, settled_at = $3 where id = $1", [p.id, txnId, now]);
          if (p.purpose === 'exam_fee') {
            await emitEvent(c, 'payment.fee_settled', 1, { candidateId: p.candidate_id, paymentId: p.id, waived: false, amount: p.amount }, { key: p.candidate_id });
          } else {
            await c.query("update objection_charges set status = 'paid' where objection_id = $1", [p.purpose_ref]);
            await emitEvent(c, 'payment.objection_paid', 1, { objectionId: p.purpose_ref, candidateId: p.candidate_id, paymentId: p.id, amount: p.amount }, { key: p.purpose_ref });
          }
          effect = 'applied_success';
        }
      }
    } else if (reported === 'failed' || reported === 'not_found') {
      if (['created', 'pending', 'unknown'].includes(p.status)) {
        await c.query("update payments set status = 'failed', updated_at = $2 where id = $1", [p.id, now]);
        effect = 'applied_failed';
      } else if (p.status === 'success') {
        // Callback and status query disagree. A verified success is never reversed automatically.
        await c.query('update payments set needs_review = true, review_note = $2 where id = $1', [p.id, `gateway reported ${reported} after success via ${source}`]);
        effect = 'conflict_flagged';
      }
    } else {
      effect = 'still_pending';
    }
    await recordSignal(c, p.id, source, reported, effect, raw);
    return effect;
  });
}

export async function reconcileOne(pool: pg.Pool, paymentId: string) {
  try {
    const r = await callJson(`${config.urls.simulators}/gateway/orders/${paymentId}`, { timeoutMs: 3000 });
    if (r.status === 404) {
      // The gateway never received the order. Only conclude 'failed' once it is old enough that a slow create cannot still land.
      const p = await pool.query('select created_at from payments where id = $1', [paymentId]);
      if (p.rowCount && clock.nowMs() - new Date(p.rows[0].created_at).getTime() > 120_000) await settle(pool, paymentId, 'not_found', 'status_query', null, r.body);
      return;
    }
    if (r.status !== 200) return;
    await settle(pool, paymentId, r.body.status, 'status_query', r.body.txnId ?? null, r.body);
  } catch (err: any) {
    log.warn('status query failed', { paymentId, err: err?.message });
  }
}

/** Background: confirm every in-flight payment with the gateway's status API. */
export function startReconciler(pool: pg.Pool) {
  const run = async () => {
    try {
      const r = await pool.query(`select id from payments where status in ('created','pending','unknown') and updated_at < $1 order by updated_at limit 200`,
        [new Date(clock.nowMs() - 10_000)]);
      for (const row of r.rows) await inNewTrace(() => reconcileOne(pool, row.id));
    } catch (err) { log.error('reconciler error', { err }); }
    setTimeout(run, 3000);
  };
  setTimeout(run, 3000);
}

/** Background: drive pending refunds to completion. The gateway refund call is idempotent by refund ID. */
export function startRefundWorker(pool: pg.Pool) {
  const run = async () => {
    try {
      const due = await pool.query(`select * from refunds where status = 'pending' and next_attempt_at <= $1 order by created_at limit 100`, [clock.now()]);
      for (const rf of due.rows) await inNewTrace(async () => {
        try {
          const r = await callJson(`${config.urls.simulators}/gateway/refunds`, { body: { refundId: rf.id, orderId: rf.payment_id, amount: rf.amount }, timeoutMs: 3000 });
          if (r.status === 200 && (r.body.status === 'refunded')) {
            await withTx(pool, async (c) => {
              const u = await c.query("update refunds set status = 'succeeded', completed_at = $2, attempts = attempts + 1 where id = $1 and status = 'pending' returning id", [rf.id, clock.now()]);
              if (u.rowCount) await emitEvent(c, 'payment.refund_completed', 1, { refundId: rf.id, refundKey: rf.refund_key, candidateId: rf.candidate_id, amount: rf.amount, reason: rf.reason }, { key: rf.candidate_id });
            });
          } else throw new Error(`refund rejected: ${r.status} ${JSON.stringify(r.body)}`);
        } catch (err: any) {
          const backoff = Math.min(15 * 60_000, 2_000 * 2 ** Math.min(rf.attempts, 9));
          await pool.query('update refunds set attempts = attempts + 1, last_error = $2, next_attempt_at = $3 where id = $1',
            [rf.id, String(err?.message).slice(0, 300), new Date(clock.nowMs() + backoff)]);
        }
      });
    } catch (err) { log.error('refund worker error', { err }); }
    setTimeout(run, 2000);
  };
  setTimeout(run, 2000);
}

export function assertCandidate(userCandidateId: string | undefined, candidateId: string) {
  if (userCandidateId !== candidateId) throw new HttpError(403, 'Not your payment');
}
