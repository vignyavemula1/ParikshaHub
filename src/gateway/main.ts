import express from 'express';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { createProxyMiddleware } from 'http-proxy-middleware';
import { config } from '../common/config.ts';
import { log } from '../common/logger.ts';
import { redis } from '../common/redis.ts';
import { newTraceId, TRACE_HEADER } from '../common/trace.ts';

// Public entry point. Routes /api/<area>/... to the owning service, adds a trace ID
// to every request, applies per-IP rate limits, and serves the built web app.
// It holds no business logic and no database.
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);

app.use((req, res, next) => {
  const t = (req.header(TRACE_HEADER) as string) || newTraceId();
  req.headers[TRACE_HEADER] = t;
  res.setHeader(TRACE_HEADER, t);
  next();
});

// Fixed-window rate limit in Redis, shared by every gateway replica.
function rateLimit(name: string, perMinute: number) {
  return async (req: express.Request, res: express.Response, next: express.NextFunction) => {
    try {
      const key = `ph:rl:${name}:${req.ip}:${Math.floor(Date.now() / 60_000)}`;
      const n = await redis().incr(key);
      if (n === 1) await redis().expire(key, 70);
      if (n > perMinute) return res.status(429).json({ error: 'Too many requests, slow down' });
    } catch { /* if Redis is down, fail open rather than take the site down */ }
    next();
  };
}

app.get('/health', (_req, res) => res.json({ service: 'gateway', status: 'ok' }));

const routes: [string, string, string][] = [
  // [public prefix, target service base URL, prefix on the target]
  ['/api/auth', config.urls.registration, '/auth'],
  ['/api/registration', config.urls.registration, ''],
  ['/api/payments', config.urls.payment, '/payments'],
  ['/api/finance', config.urls.payment, '/finance'],
  ['/api/allocation', config.urls.allocation, ''],
  ['/api/admitcards', config.urls.admitcard, ''],
  ['/api/exam', config.urls.exam, ''],
  ['/api/evaluation', config.urls.evaluation, ''],
  ['/api/results', config.urls.result, ''],
  ['/api/notifications', config.urls.notification, ''],
  ['/api/public', config.urls.query, '/public'],
  ['/api/ops', config.urls.audit, '/ops'],
  ['/api/sim', config.urls.simulators, ''],
];

app.use('/api/auth/login', rateLimit('login', 60));
app.use('/api/public', rateLimit('public', Number(process.env.PUBLIC_RATE_PER_MIN ?? 100_000)));

for (const [prefix, target, targetPrefix] of routes) {
  app.use(prefix, createProxyMiddleware({
    target, changeOrigin: true, xfwd: true, proxyTimeout: 60_000,
    pathRewrite: (p: string) => `${targetPrefix}${p === '/' ? '' : p}` || '/',
    on: {
      error: (err, _req, res: any) => {
        log.warn('upstream unavailable', { prefix, err: err.message });
        if (res && !res.headersSent && res.writeHead) { res.writeHead(503, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: `${prefix.slice(5)} service unavailable` })); }
      },
    },
  }));
}

// Built React app (web/dist) with SPA fallback.
const webDir = path.resolve(process.env.WEB_DIST ?? 'web/dist');
if (existsSync(webDir)) {
  app.use(express.static(webDir, { maxAge: '1h', index: false }));
  app.get(/^\/(?!api\/).*/, (_req, res) => res.sendFile(path.join(webDir, 'index.html')));
}

app.use((_req, res) => res.status(404).json({ error: 'Not found' }));
app.listen(config.port || 8080, () => log.info('gateway listening', { port: config.port || 8080 }));
