import type express from 'express';
import { randomUUID } from 'node:crypto';
import { redis } from '../common/redis.ts';
import { faults } from '../common/faults.ts';
import { ah } from '../common/http.ts';
import { log } from '../common/logger.ts';

// SMS and WhatsApp vendor simulators.
// SMS (faults area "sms"):      ratePerSec (100), dropRate (0.02 = silently lost, no DLR), dlrDelayMs (500), outage
// WhatsApp (faults "whatsapp"): ratePerSec (1000), dropRate (0), dlrDelayMs (4000 = receipts arrive late), outage
// Both vendors deduplicate on clientRef (our notification ID), the way real vendors
// honour an idempotency/reference key. A request over the rate limit gets HTTP 429.
// Every message actually delivered to a handset is logged, so the runner can check
// "at least one channel" and "never twice on the same channel" from the vendor's side.

const defaults: Record<string, any> = {
  sms: { ratePerSec: 100, dropRate: 0.02, dlrDelayMs: 500 },
  whatsapp: { ratePerSec: 1000, dropRate: 0, dlrDelayMs: 4000 },
};

async function handle(channel: 'sms' | 'whatsapp', req: express.Request, res: express.Response) {
  const f = { ...defaults[channel], ...(await faults.get<any>(channel)) };
  const { clientRef, to, text, callbackUrl, notificationKey } = req.body;
  if (f.outage) return res.status(503).json({ error: 'vendor outage' });
  const sec = Math.floor(Date.now() / 1000);
  const n = await redis().incr(`sim:${channel}:rate:${sec}`);
  if (n === 1) await redis().expire(`sim:${channel}:rate:${sec}`, 5);
  if (n > f.ratePerSec) return res.status(429).json({ error: 'rate limit exceeded' });
  // Idempotent on clientRef: a retry of the same message is accepted but not sent again.
  const first = await redis().sadd(`sim:${channel}:refs`, clientRef);
  if (!first) return res.json({ vendorId: `dup-${clientRef}`, accepted: true, duplicate: true });
  const vendorId = randomUUID();
  const dropped = Math.random() < f.dropRate;
  await redis().rpush(`sim:${channel}:log`, JSON.stringify({ clientRef, to, notificationKey, delivered: !dropped, at: Date.now(), textLength: String(text ?? '').length }));
  if (!dropped && callbackUrl) {
    setTimeout(() => {
      fetch(callbackUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ clientRef, vendorId, channel, status: 'delivered' }) })
        .catch((err) => log.warn('DLR callback failed', { channel, err: err?.message }));
    }, f.dlrDelayMs);
  }
  res.json({ vendorId, accepted: true });
}

export function mountMessaging(app: express.Express) {
  app.post('/sms/send', ah(async (req, res) => { await handle('sms', req, res); }));
  app.post('/whatsapp/send', ah(async (req, res) => { await handle('whatsapp', req, res); }));
  app.get('/messaging/log/:channel', ah(async (req, res) => {
    const items = (await redis().lrange(`sim:${req.params.channel}:log`, 0, -1)).map((x) => JSON.parse(x));
    res.json(items);
  }));
  app.get('/messaging/stats', ah(async (_req, res) => {
    const out: Record<string, any> = {};
    for (const ch of ['sms', 'whatsapp']) {
      const items = (await redis().lrange(`sim:${ch}:log`, 0, -1)).map((x) => JSON.parse(x));
      out[ch] = { accepted: items.length, delivered: items.filter((i) => i.delivered).length, silentlyDropped: items.filter((i) => !i.delivered).length };
    }
    res.json(out);
  }));
}

export async function resetMessaging() {
  const keys = [...(await redis().keys('sim:sms:*')), ...(await redis().keys('sim:whatsapp:*'))];
  for (let i = 0; i < keys.length; i += 1000) await redis().del(...keys.slice(i, i + 1000));
}
