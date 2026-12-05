import express, { type Request, type Response, type NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { ZodError } from 'zod';
import { config } from './config.ts';
import { log } from './logger.ts';
import { runWithTrace, newTraceId, TRACE_HEADER, currentTraceId } from './trace.ts';

export type Role = 'candidate' | 'board_admin' | 'exam_controller' | 'finance' | 'scanning_agency' | 'subject_expert' | 'department' | 'ops';
export interface AuthUser { sub: string; role: Role; name: string; candidateId?: string; deptCode?: string; hubId?: string }

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express { interface Request { user?: AuthUser; rawBody?: Buffer } }
}

export class HttpError extends Error {
  constructor(public status: number, message: string, public details?: unknown) { super(message); }
}

export const signToken = (u: AuthUser, ttl = '12h') => jwt.sign(u, config.jwtSecret, { expiresIn: ttl } as any);

export function createApp(): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    const traceId = (req.header(TRACE_HEADER) as string) || newTraceId();
    res.setHeader(TRACE_HEADER, traceId);
    runWithTrace(traceId, () => next());
  });
  // Keep the raw bytes too: webhook signatures are computed over the exact body.
  app.use(express.json({ limit: '5mb', verify: (req: any, _res, buf) => { req.rawBody = buf; } }));
  app.use((req, _res, next) => {
    const h = req.header('authorization');
    if (h?.startsWith('Bearer ')) {
      try { req.user = jwt.verify(h.slice(7), config.jwtSecret) as AuthUser; } catch { /* treated as anonymous */ }
    }
    next();
  });
  return app;
}

/** Wrap async route handlers so thrown errors reach the error middleware. */
export const ah = (fn: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) => { fn(req, res).catch(next); };

export const requireRole = (...roles: Role[]) => (req: Request, _res: Response, next: NextFunction) => {
  if (!req.user) return next(new HttpError(401, 'Login required'));
  if (!roles.includes(req.user.role)) return next(new HttpError(403, `Requires role: ${roles.join(' or ')}`));
  next();
};

/** Internal endpoints (service-to-service, runner) require the shared internal token. */
export const requireInternal = (req: Request, _res: Response, next: NextFunction) => {
  if (req.header('x-internal-token') !== config.internalToken) return next(new HttpError(403, 'internal only'));
  next();
};

export function finishApp(app: express.Express) {
  app.use((_req, _res, next) => next(new HttpError(404, 'Not found')));
  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ZodError) {
      return res.status(400).json({ error: 'validation_failed', details: err.issues, traceId: currentTraceId() });
    }
    const status = err instanceof HttpError ? err.status : (err.status ?? 500);
    if (status >= 500) log.error('request failed', { err });
    res.status(status).json({ error: err.message ?? 'error', details: err.details, traceId: currentTraceId() });
  });
  return app;
}

/** fetch() wrapper for service-to-service calls: propagates the trace ID and has a timeout. */
export async function callJson<T = any>(url: string, init: { method?: string; body?: unknown; headers?: Record<string, string>; timeoutMs?: number } = {}): Promise<{ status: number; body: T }> {
  const res = await fetch(url, {
    method: init.method ?? (init.body ? 'POST' : 'GET'),
    headers: { 'content-type': 'application/json', [TRACE_HEADER]: currentTraceId(), 'x-internal-token': config.internalToken, ...init.headers },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: AbortSignal.timeout(init.timeoutMs ?? 10_000),
  });
  const text = await res.text();
  let body: any = text;
  try { body = text ? JSON.parse(text) : null; } catch { /* keep text */ }
  return { status: res.status, body };
}
