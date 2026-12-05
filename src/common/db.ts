import pg from 'pg';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import path from 'node:path';
import { config } from './config.ts';
import { log } from './logger.ts';

// Each service has its own PostgreSQL database (ph_<service>) and its own
// credentials-equivalent connection. No service is ever given another's DB name.
export type Db = NodePgDatabase<Record<string, unknown>>;
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

export interface ServiceDb { pool: pg.Pool; db: Db; name: string }

const ROOT = process.env.PH_ROOT ?? process.cwd();

async function ensureDatabase(name: string) {
  const admin = new pg.Client({ host: config.pgHost, port: config.pgPort, user: config.pgUser, password: config.pgPassword, database: 'postgres' });
  await admin.connect();
  try {
    const r = await admin.query('select 1 from pg_database where datname = $1', [name]);
    if (r.rowCount === 0) {
      try { await admin.query(`create database "${name}"`); } catch (e: any) {
        if (e.code !== '42P04' && e.code !== '23505') throw e; // created concurrently by a replica
      }
    }
  } finally { await admin.end(); }
}

export async function openServiceDb(service: string, opts: { migrateOnStart?: boolean; poolSize?: number } = {}): Promise<ServiceDb> {
  const name = `ph_${service}`;
  await ensureDatabase(name);
  const pool = new pg.Pool({
    host: config.pgHost, port: config.pgPort, user: config.pgUser, password: config.pgPassword,
    database: name, max: opts.poolSize ?? 10,
  });
  pool.on('error', (err) => log.error('pg pool error', { err }));
  const db = drizzle(pool) as Db;
  if (opts.migrateOnStart !== false) {
    // Several replicas may boot at once; a session advisory lock makes migration single-runner.
    const client = await pool.connect();
    try {
      await client.query('select pg_advisory_lock(727001)');
      await migrate(drizzle(client) as any, { migrationsFolder: path.join(ROOT, 'drizzle', service) });
    } finally {
      await client.query('select pg_advisory_unlock(727001)').catch(() => {});
      client.release();
    }
    log.info('migrations applied', { db: name });
  }
  return { pool, db, name };
}

/** Run a raw parameterised query and return rows. Used for locking/aggregate SQL. */
export async function q<T = any>(exec: { query: (text: string, params?: any[]) => Promise<any> }, text: string, params: any[] = []): Promise<T[]> {
  const r = await exec.query(text, params);
  return r.rows as T[];
}
