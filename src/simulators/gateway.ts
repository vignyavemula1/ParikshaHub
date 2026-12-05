import type express from 'express';
import { createHmac, randomUUID } from 'node:crypto';
import { redis } from '../common/redis.ts';
import { faults } from '../common/faults.ts';
import { config } from '../common/config.ts';
import { ah } from '../common/http.ts';
import { log } from '../common/logger.ts';

// Payment gateway simulator.
// Fault switches (faults area "gateway"):
//   createDelayMs     respond to order creation this late (platform times out at 3s) - the order still exists
//   autoPay           (default true) candidate completes payment at the gateway automatically
//   payDelayMs        delay before the payment succeeds
//   callbackCopies    how many success callbacks to send (default 1)
//   lateCallbackMs    extra delay for every copy after the first
//   dropCallbacks     send no callbacks at all (platform must rely on status queries)
//   failRate          fraction of payments that fail
//   statusLiesMs      status API reports 'pending' for this long after success
//   refundFailRate    fraction of refund calls that fail (platform must retry)
//
// Ledger: every real charge and refund is appended, so the runner can check the
// candidate's actual money movement independently of the platform's records.
const K = { order: (id: string) => `sim:gw:order:${id}`, charges: 'sim:gw:charges', refunds: 'sim:gw:refunds', refundIds: 'sim:gw:refund_ids' };

const sign = (body: string) => createHmac('sha256', config.gatewayWebhookSecret).update(body).digest('hex');

async function sendCallback(order: any) {
  const body = JSON.stringify({ orderId: order.orderId, status: order.status, txnId: order.txnId, amount: order.amount, sentAt: new Date().toISOString(), nonce: randomUUID() });
  try {
    const r = await fetch(order.callbackUrl, { method: 'POST', headers: { 'content-type': 'application/json', 'x-gateway-signature': sign(body) }, body, signal: AbortSignal.timeout(5000) });
    log.info('gateway callback sent', { orderId: order.orderId, status: r.status });
  } catch (err: any) { log.warn('gateway callback failed', { orderId: order.orderId, err: err?.message }); }
}

export function mountGateway(app: express.Express) {
  app.post('/gateway/orders', ah(async (req, res) => {
    const { orderId, amount, callbackUrl, purpose } = req.body;
    const f = await faults.get<any>('gateway');
    const existing = await redis().get(K.order(orderId));
    let order = existing ? JSON.parse(existing) : null;
    if (!order) {
      order = { orderId, amount, callbackUrl, purpose, status: 'created', txnId: null, createdAt: Date.now() };
      await redis().set(K.order(orderId), JSON.stringify(order));
      if (f.autoPay !== false) {
        setTimeout(async () => {
          const o = JSON.parse((await redis().get(K.order(orderId)))!);
          if (o.status !== 'created') return;
          const failed = Math.random() < (f.failRate ?? 0);
          o.status = failed ? 'failed' : 'success'; o.txnId = failed ? null : `TXN${Date.now()}${Math.floor(Math.random() * 1000)}`; o.paidAt = Date.now();
          await redis().set(K.order(orderId), JSON.stringify(o));
          if (!failed) await redis().rpush(K.charges, JSON.stringify({ orderId, amount: o.amount, purpose: o.purpose, at: Date.now() }));
          if (f.dropCallbacks) return;
          const copies = Math.max(1, f.callbackCopies ?? 1);
          for (let i = 0; i < copies; i++) setTimeout(() => void sendCallback(o), i === 0 ? 0 : (f.lateCallbackMs ?? 1000) * i);
        }, f.payDelayMs ?? 300);
      }
    }
    if (f.createDelayMs) await new Promise((r) => setTimeout(r, f.createDelayMs));
    res.json({ orderId, status: order.status, paymentPage: `/gateway/pay/${orderId}` });
  }));

  app.get('/gateway/orders/:id', ah(async (req, res) => {
    const raw = await redis().get(K.order(req.params.id as string));
    if (!raw) return res.status(404).json({ status: 'not_found' });
    const o = JSON.parse(raw);
    const f = await faults.get<any>('gateway');
    if (o.status === 'success' && f.statusLiesMs && Date.now() - o.paidAt < f.statusLiesMs) return res.json({ orderId: o.orderId, status: 'pending' });
    res.json({ orderId: o.orderId, status: o.status, txnId: o.txnId, amount: o.amount });
  }));

  /** Re-send the success callback for an order (used to simulate the "one hour late" duplicate). */
  app.post('/gateway/orders/:id/replay-callback', ah(async (req, res) => {
    const raw = await redis().get(K.order(req.params.id as string));
    if (!raw) return res.status(404).json({ error: 'no order' });
    await sendCallback(JSON.parse(raw));
    res.json({ ok: true });
  }));

  /** Force an order's outcome (e.g. gateway marks failed but money moved later). */
  app.post('/gateway/orders/:id/force', ah(async (req, res) => {
    const raw = await redis().get(K.order(req.params.id as string));
    if (!raw) return res.status(404).json({ error: 'no order' });
    const o = JSON.parse(raw);
    const wasSuccess = o.status === 'success';
    o.status = req.body.status; o.paidAt = Date.now();
    if (o.status === 'success' && !wasSuccess) { o.txnId = `TXN${Date.now()}`; await redis().rpush(K.charges, JSON.stringify({ orderId: o.orderId, amount: o.amount, purpose: o.purpose, at: Date.now() })); }
    await redis().set(K.order(o.orderId), JSON.stringify(o));
    if (req.body.callback) await sendCallback(o);
    res.json(o);
  }));

  app.post('/gateway/refunds', ah(async (req, res) => {
    const { refundId, orderId, amount } = req.body;
    const f = await faults.get<any>('gateway');
    if (await redis().sismember(K.refundIds, refundId)) return res.json({ refundId, status: 'refunded', duplicate: true });
    if (Math.random() < (f.refundFailRate ?? 0)) return res.status(503).json({ error: 'refund service unavailable' });
    const added = await redis().sadd(K.refundIds, refundId);
    if (added) await redis().rpush(K.refunds, JSON.stringify({ refundId, orderId, amount, at: Date.now() }));
    res.json({ refundId, status: 'refunded' });
  }));

  app.get('/gateway/ledger', ah(async (_req, res) => {
    const charges = (await redis().lrange(K.charges, 0, -1)).map((x) => JSON.parse(x));
    const refunds = (await redis().lrange(K.refunds, 0, -1)).map((x) => JSON.parse(x));
    res.json({ charges, refunds });
  }));
}

export async function resetGateway() {
  const keys = await redis().keys('sim:gw:*');
  for (let i = 0; i < keys.length; i += 1000) await redis().del(...keys.slice(i, i + 1000));
}
