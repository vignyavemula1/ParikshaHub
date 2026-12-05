import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { makeEnvelope } from '../../common/events.ts';
import { stageMany } from '../../common/outbox.ts';
import { QUEUES } from '../../common/topology.ts';
import { clock } from '../../common/clock.ts';
import { faults } from '../../common/faults.ts';

type Exec = pg.PoolClient;
export type Channel = 'sms' | 'whatsapp';
export const queueFor = (ch: Channel) => (ch === 'sms' ? QUEUES.notifySms.name : QUEUES.notifyWhatsapp.name);

/**
 * Channel policy (decision, see docs/solution.md): 9 lakh SMS at 100/s takes 2.5 hours,
 * which cannot meet "within 30 minutes". So by default WhatsApp (faster, costlier) is the
 * primary channel for candidates who opted in and SMS for the rest; whichever channel
 * fails to confirm delivery falls back to the other. The policy is switchable at runtime
 * (faults area "notification": { primary: "sms" | "whatsapp_if_opted_in" }).
 */
export async function primaryChannel(optIn: boolean): Promise<Channel> {
  const f = await faults.get<any>('notification');
  if (f.primary === 'sms') return 'sms';
  if (f.primary === 'whatsapp') return 'whatsapp';
  return optIn ? 'whatsapp' : 'sms';
}

/** Create notifications for many candidates (idempotent per candidate+key+channel) and queue them. */
export async function notifyMany(c: Exec, candidateIds: string[], key: string, text: (roll: string) => string) {
  if (!candidateIds.length) return 0;
  const contacts = (await c.query('select * from contacts where candidate_id = any($1::uuid[])', [candidateIds])).rows;
  const now = clock.now();
  const rows: any[] = [];
  let created = 0;
  for (const ct of contacts) {
    const channel = await primaryChannel(ct.whatsapp_opt_in);
    const id = randomUUID();
    const ins = await c.query(`insert into notifications (id, candidate_id, key, channel, status, text, created_at) values ($1,$2,$3,$4,'queued',$5,$6)
       on conflict (candidate_id, key, channel) do nothing returning id`, [id, ct.candidate_id, key, channel, text(ct.roll_number), now]);
    if (!ins.rowCount) continue; // already notified for this key on this channel
    created++;
    rows.push({ exchange: 'jobs', routingKey: queueFor(channel), env: makeEnvelope(`job.${queueFor(channel)}`, 1, { notificationId: id }, { key: ct.candidate_id }) });
  }
  await stageMany(c, rows);
  return created;
}

/** Fall back to the other channel for a notification that was not confirmed. Idempotent. */
export async function fallback(c: Exec, n: any, reason: string) {
  const other: Channel = n.channel === 'sms' ? 'whatsapp' : 'sms';
  await c.query(`update notifications set status = $2, last_error = coalesce(last_error, $3) where id = $1 and status in ('queued','sent')`, [n.id, n.status === 'queued' ? 'failed' : 'undelivered', reason]);
  const id = randomUUID();
  const ins = await c.query(`insert into notifications (id, candidate_id, key, channel, status, text, created_at, fallback_of) values ($1,$2,$3,$4,'queued',$5,$6,$7)
     on conflict (candidate_id, key, channel) do nothing returning id`, [id, n.candidate_id, n.key, other, n.text, clock.now(), n.id]);
  if (ins.rowCount) await stageMany(c, [{ exchange: 'jobs', routingKey: queueFor(other), env: makeEnvelope(`job.${queueFor(other)}`, 1, { notificationId: id }, { key: n.candidate_id }) }]);
  return !!ins.rowCount;
}
