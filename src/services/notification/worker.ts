import { bootstrap } from '../../common/service.ts';
import { consume } from '../../common/rabbit.ts';
import { QUEUES } from '../../common/topology.ts';
import { withTx } from '../../common/tx.ts';
import { clock } from '../../common/clock.ts';
import { config } from '../../common/config.ts';
import { redis } from '../../common/redis.ts';
import { log } from '../../common/logger.ts';
import { fallback, type Channel } from './logic.ts';

// Notification sender workers (SMS and WhatsApp queues in one process; scale with
// --scale notification-worker=N). Back-pressure: a shared Redis token bucket keeps the
// whole fleet under each vendor's rate limit; when it is exhausted, workers wait and
// the remaining messages stay safely in RabbitMQ (prefetch bounds what is in memory).
// The vendor gets our notification ID as clientRef, so a retry after a timeout cannot
// send the same message twice on that channel.
const { sdb } = await bootstrap({ db: 'notification', relay: false, poolSize: 6 });
const pool = sdb!.pool;
const LIMITS: Record<Channel, number> = { sms: Number(process.env.SMS_RATE_PER_SEC ?? 95), whatsapp: Number(process.env.WHATSAPP_RATE_PER_SEC ?? 900) };

async function takeToken(channel: Channel) {
  for (;;) {
    const sec = Math.floor(Date.now() / 1000);
    const k = `ph:send-rate:${channel}:${sec}`;
    const n = await redis().incr(k);
    if (n === 1) await redis().expire(k, 5);
    if (n <= LIMITS[channel]) return;
    await new Promise((r) => setTimeout(r, 1000 - (Date.now() % 1000) + Math.random() * 20));
  }
}

function sender(channel: Channel) {
  const spec = channel === 'sms' ? QUEUES.notifySms : QUEUES.notifyWhatsapp;
  return consume(spec, async (msg, meta) => {
    const n = (await pool.query('select n.*, c.phone from notifications n join contacts c using (candidate_id) where n.id = $1', [msg.data.notificationId])).rows[0];
    if (!n || n.status !== 'queued') return;
    await takeToken(channel);
    try {
      const res = await fetch(`${config.urls.simulators}/${channel}/send`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(5000),
        body: JSON.stringify({ clientRef: n.id, to: n.phone, text: n.text, notificationKey: n.key, callbackUrl: `${config.urls.platformCallbackBase}/api/notifications/notifications/dlr` }),
      });
      if (res.status === 429) throw new Error('vendor rate limited');
      if (!res.ok) throw new Error(`vendor HTTP ${res.status}`);
      const body = (await res.json()) as any;
      await pool.query(`update notifications set status = 'sent', vendor_id = $2, sent_at = $3, attempts = attempts + 1 where id = $1 and status = 'queued'`, [n.id, body.vendorId, clock.now()]);
    } catch (err: any) {
      await pool.query('update notifications set attempts = attempts + 1, last_error = $2 where id = $1', [n.id, String(err?.message).slice(0, 300)]);
      if (meta.attempt >= (spec.maxAttempts ?? 6)) {
        // Out of retries on this channel: try the other one instead of giving up on the candidate.
        await withTx(pool, async (c) => { await fallback(c, n, `send failed: ${err?.message}`); });
        log.warn('channel exhausted, fell back', { notificationId: n.id, channel });
        return;
      }
      throw err; // retried with back-off (1s, 10s, 60s ...)
    }
  }, { prefetch: Number(process.env.NOTIFY_PREFETCH ?? 50) });
}

await sender('sms');
await sender('whatsapp');
log.info('notification worker ready', LIMITS);
