import type express from 'express';
import { config } from './config.ts';
import { log } from './logger.ts';
import { clock } from './clock.ts';
import { connectRabbit } from './rabbit.ts';
import { openServiceDb, type ServiceDb } from './db.ts';
import { startOutboxRelay } from './outbox.ts';
import { finishApp } from './http.ts';
import { redis } from './redis.ts';

process.on('unhandledRejection', (err) => { log.error('unhandled rejection', { err }); });
process.on('uncaughtException', (err) => { log.error('uncaught exception; exiting', { err }); process.exit(70); });

/** Common start-up for a service process (API) or worker process. */
export async function bootstrap(opts: { db?: string; relay?: boolean; poolSize?: number }): Promise<{ sdb?: ServiceDb }> {
  await clock.start();
  await connectRabbit();
  let sdb: ServiceDb | undefined;
  if (opts.db) {
    sdb = await openServiceDb(opts.db, { poolSize: opts.poolSize });
    if (opts.relay !== false) startOutboxRelay(sdb.pool);
  }
  return { sdb };
}

export function addHealth(app: express.Express, sdb?: ServiceDb) {
  app.get('/health', async (_req, res) => {
    const checks: Record<string, string> = {};
    try { if (sdb) await sdb.pool.query('select 1'); checks.db = 'ok'; } catch { checks.db = 'down'; }
    try { await redis().ping(); checks.redis = 'ok'; } catch { checks.redis = 'down'; }
    const ok = Object.values(checks).every((v) => v === 'ok');
    res.status(ok ? 200 : 503).json({ service: config.serviceName, status: ok ? 'ok' : 'degraded', checks, pid: process.pid, clock: clock.now().toISOString() });
  });
}

export function listen(app: express.Express, port = config.port) {
  finishApp(app);
  app.listen(port, () => log.info('listening', { port }));
}
