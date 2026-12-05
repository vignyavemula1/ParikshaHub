import type pg from 'pg';
import { makeEnvelope, routingKeyOf, type Envelope } from './events.ts';
import { publishRaw } from './rabbit.ts';
import { log } from './logger.ts';

type Exec = { query: (text: string, params?: any[]) => Promise<any> };

/** Stage a domain event inside the caller's transaction. */
export async function emitEvent(tx: Exec, type: string, version: number, data: any, opts: { key?: string; id?: string } = {}): Promise<Envelope> {
  const env = makeEnvelope(type, version, data, opts);
  await tx.query(
    'insert into outbox (id, exchange, routing_key, message, priority) values ($1,$2,$3,$4,0) on conflict (id) do nothing',
    [env.id, 'events', routingKeyOf(type, version), env],
  );
  return env;
}

/** Stage a job for a worker queue inside the caller's transaction. */
export async function enqueueJob(tx: Exec, queue: string, data: any, opts: { priority?: number; key?: string; id?: string } = {}): Promise<Envelope> {
  const env = makeEnvelope(`job.${queue}`, 1, data, opts);
  await tx.query(
    'insert into outbox (id, exchange, routing_key, message, priority) values ($1,$2,$3,$4,$5) on conflict (id) do nothing',
    [env.id, 'jobs', queue, env, opts.priority ?? 0],
  );
  return env;
}

/** Bulk-stage many jobs/events with one statement (used for 9-lakh-sized runs). */
export async function stageMany(tx: Exec, rows: { exchange: 'events' | 'jobs'; routingKey: string; env: Envelope; priority?: number }[]) {
  const chunk = 1000;
  for (let i = 0; i < rows.length; i += chunk) {
    const part = rows.slice(i, i + chunk);
    const params: any[] = [];
    const values = part.map((r, j) => {
      params.push(r.env.id, r.exchange, r.routingKey, r.env, r.priority ?? 0);
      const b = j * 5;
      return `($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5})`;
    });
    await tx.query(`insert into outbox (id, exchange, routing_key, message, priority) values ${values.join(',')} on conflict (id) do nothing`, params);
  }
}

/**
 * Outbox relay: publishes unpublished rows in order. Safe with several replicas
 * (FOR UPDATE SKIP LOCKED). A crash after publish but before marking the row
 * means the message is published again: consumers are idempotent (inbox table).
 */
export function startOutboxRelay(pool: pg.Pool, opts: { intervalMs?: number; batch?: number } = {}) {
  const batch = opts.batch ?? 500;
  let stopped = false;
  const tick = async () => {
    while (!stopped) {
      let published = 0;
      const client = await pool.connect();
      try {
        await client.query('begin');
        const r = await client.query(
          'select seq, exchange, routing_key, message, priority from outbox where published_at is null order by seq limit $1 for update skip locked', [batch]);
        for (const row of r.rows) {
          await publishRaw(row.exchange, row.routing_key, row.message, { priority: row.priority });
        }
        if (r.rows.length) {
          await client.query('update outbox set published_at = now() where seq = any($1::bigint[])', [r.rows.map((x: any) => x.seq)]);
        }
        await client.query('commit');
        published = r.rows.length;
      } catch (err) {
        await client.query('rollback').catch(() => {});
        log.error('outbox relay error', { err });
      } finally { client.release(); }
      if (published < batch) await new Promise((res) => setTimeout(res, opts.intervalMs ?? 150));
    }
  };
  void tick();
  // Housekeeping: published rows older than a day are deleted.
  const sweep = setInterval(() => {
    pool.query("delete from outbox where published_at < now() - interval '1 day'").catch(() => {});
  }, 60_000);
  sweep.unref();
  return () => { stopped = true; clearInterval(sweep); };
}
