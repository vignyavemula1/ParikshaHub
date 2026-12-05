import type pg from 'pg';

export type Client = pg.PoolClient;

/** Run fn inside a transaction on one pooled connection. Rolls back on any throw. */
export async function withTx<T>(pool: pg.Pool, fn: (c: Client) => Promise<T>, isolation?: 'serializable' | 'repeatable read'): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query(isolation ? `begin isolation level ${isolation}` : 'begin');
    const out = await fn(c);
    await c.query('commit');
    return out;
  } catch (err) {
    await c.query('rollback').catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}

/**
 * Idempotent consumer: records (consumer, messageId) in the same transaction as the
 * handler's effects. Returns false if the message was already processed.
 */
export async function withInbox(pool: pg.Pool, consumer: string, messageId: string, fn: (c: Client) => Promise<void>): Promise<boolean> {
  return withTx(pool, async (c) => {
    const r = await c.query(
      'insert into processed_messages (consumer, message_id) values ($1, $2) on conflict do nothing returning message_id',
      [consumer, messageId]);
    if (r.rowCount === 0) return false;
    await fn(c);
    return true;
  });
}
