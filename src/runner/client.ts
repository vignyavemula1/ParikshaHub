// Client used by the scenario runner and the automated tests to drive the live
// platform through its documented interfaces (public API via the gateway, plus
// the internal endpoints guarded by the internal token).
import http from 'node:http';

export const env = {
  gateway: process.env.GATEWAY_URL ?? 'http://localhost:8080',
  internalToken: process.env.INTERNAL_TOKEN ?? 'dev-only-internal-token',
  control: process.env.CONTROL_MODE ?? (process.env.DOCKER_HOST || process.env.DOCKER_SOCKET ? 'docker' : 'supervisor'),
  supervisor: process.env.SUPERVISOR_URL ?? 'http://localhost:4999',
  dockerSocket: process.env.DOCKER_SOCKET ?? '/var/run/docker.sock',
  composeProject: process.env.COMPOSE_PROJECT_NAME ?? 'parikshahub',
  urls: {
    registration: process.env.REGISTRATION_URL ?? 'http://localhost:4001', payment: process.env.PAYMENT_URL ?? 'http://localhost:4002',
    allocation: process.env.ALLOCATION_URL ?? 'http://localhost:4003', admitcard: process.env.ADMITCARD_URL ?? 'http://localhost:4004',
    exam: process.env.EXAM_URL ?? 'http://localhost:4005', evaluation: process.env.EVALUATION_URL ?? 'http://localhost:4006',
    result: process.env.RESULT_URL ?? 'http://localhost:4007', notification: process.env.NOTIFICATION_URL ?? 'http://localhost:4008',
    query: process.env.QUERY_URL ?? 'http://localhost:4009', audit: process.env.AUDIT_URL ?? 'http://localhost:4010',
    simulators: process.env.SIMULATORS_URL ?? 'http://localhost:4100',
  },
};
export type Svc = keyof typeof env.urls;

export interface Res<T = any> { status: number; body: T; headers: Headers }

export async function req<T = any>(url: string, opts: { method?: string; body?: unknown; token?: string; internal?: boolean; raw?: Buffer; contentType?: string; timeoutMs?: number; traceId?: string } = {}): Promise<Res<T>> {
  const headers: Record<string, string> = {};
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.internal) headers['x-internal-token'] = env.internalToken;
  if (opts.traceId) headers['x-trace-id'] = opts.traceId;
  let body: any;
  if (opts.raw) { body = new Uint8Array(opts.raw); headers['content-type'] = opts.contentType ?? 'application/octet-stream'; }
  else if (opts.body !== undefined) { body = JSON.stringify(opts.body); headers['content-type'] = 'application/json'; }
  const r = await fetch(url, { method: opts.method ?? (body ? 'POST' : 'GET'), headers, body, signal: AbortSignal.timeout(opts.timeoutMs ?? 60_000) });
  const text = await r.text();
  let parsed: any = text; try { parsed = text ? JSON.parse(text) : null; } catch { /* binary or text */ }
  return { status: r.status, body: parsed, headers: r.headers };
}

export const internal = <T = any>(svc: Svc, path: string, opts: { method?: string; body?: unknown; timeoutMs?: number } = {}) =>
  req<T>(`${env.urls[svc]}${path}`, { ...opts, internal: true });
export const api = <T = any>(path: string, opts: Parameters<typeof req>[1] = {}) => req<T>(`${env.gateway}/api${path}`, opts);

export function expectOk(r: Res, what: string) {
  if (r.status >= 300) throw new Error(`${what} failed: HTTP ${r.status} ${JSON.stringify(r.body).slice(0, 400)}`);
  return r.body;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function waitFor<T>(what: string, fn: () => Promise<T | false | null | undefined>, opts: { timeoutMs?: number; intervalMs?: number } = {}): Promise<T> {
  const deadline = Date.now() + (opts.timeoutMs ?? 120_000);
  let last: unknown;
  while (Date.now() < deadline) {
    try { const v = await fn(); if (v) return v as T; last = v; } catch (e) { last = e; }
    await sleep(opts.intervalMs ?? 500);
  }
  throw new Error(`timed out waiting for: ${what} (last: ${last instanceof Error ? last.message : JSON.stringify(last)?.slice(0, 300)})`);
}

const tokenCache = new Map<string, string>();
export async function tokenFor(role: string, extra: { candidateId?: string; deptCode?: string } = {}) {
  const k = `${role}:${extra.candidateId ?? ''}:${extra.deptCode ?? ''}`;
  if (!tokenCache.has(k)) tokenCache.set(k, expectOk(await internal('registration', '/internal/token', { body: { role, ...extra } }), 'token').token);
  return tokenCache.get(k)!;
}
export const candidateToken = (candidateId: string) => tokenFor('candidate', { candidateId });

// ---- component control: kill / stop / start (docker or local supervisor) ----------
function docker(method: string, path: string): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const r = http.request({ socketPath: env.dockerSocket, path, method, headers: { 'content-type': 'application/json' } }, (res) => {
      let data = ''; res.on('data', (c) => (data += c)); res.on('end', () => { try { resolve({ status: res.statusCode ?? 0, body: data ? JSON.parse(data) : null }); } catch { resolve({ status: res.statusCode ?? 0, body: data }); } });
    });
    r.on('error', reject); r.end();
  });
}
async function containersFor(service: string): Promise<string[]> {
  const filters = encodeURIComponent(JSON.stringify({ label: [`com.docker.compose.project=${env.composeProject}`, `com.docker.compose.service=${service}`] }));
  const r = await docker('GET', `/containers/json?all=1&filters=${filters}`);
  return (r.body as any[]).map((c) => c.Id);
}

/** kill = crash it (it is restarted by its restart policy); stop = take it down until start. */
export async function control(action: 'kill' | 'stop' | 'start', service: string, opts: { one?: boolean } = {}) {
  if (env.control === 'docker') {
    let ids = await containersFor(service);
    if (opts.one) ids = ids.slice(0, 1);
    for (const id of ids) {
      // SIGKILL = a crash. Docker treats a kill as a manual stop and would not restart it,
      // so we start it again, exactly as its restart policy would after a real crash.
      if (action === 'kill') { await docker('POST', `/containers/${id}/kill?signal=SIGKILL`); setTimeout(() => void docker('POST', `/containers/${id}/start`), 2000); }
      if (action === 'stop') await docker('POST', `/containers/${id}/stop?t=2`);
      if (action === 'start') await docker('POST', `/containers/${id}/start`);
    }
    return ids.length;
  }
  const name = opts.one ? `${service}-1` : service;
  const r = await req(`${env.supervisor}/${action}/${name}`, { method: 'POST' });
  return r.body?.targets?.length ?? 0;
}

// ---- platform-wide helpers ----------------------------------------------------------
export const ALL_SERVICES: Svc[] = ['registration', 'payment', 'allocation', 'admitcard', 'exam', 'evaluation', 'result', 'notification', 'query', 'audit', 'simulators'];

export async function resetPlatform(services: Svc[] = ALL_SERVICES) {
  await clockSet(0);
  for (const s of services) {
    const r = await internal(s, '/internal/reset', { method: 'POST' }).catch((e) => ({ status: 0, body: String(e) }));
    if (r.status !== 200 && r.status !== 404) throw new Error(`reset ${s} failed: ${r.status} ${JSON.stringify(r.body)}`);
  }
}

export async function clockSet(offsetMs: number) { return expectOk(await api('/ops/clock', { body: { offsetMs }, token: await tokenFor('ops') }), 'clock'); }
export async function clockSetTo(at: Date) { return expectOk(await api('/ops/clock', { body: { setTo: at.toISOString() }, token: await tokenFor('ops') }), 'clock'); }
export async function clockAdvance(ms: number) { return expectOk(await api('/ops/clock', { body: { advanceMs: ms }, token: await tokenFor('ops') }), 'clock'); }
export async function setFaults(area: string, value: Record<string, unknown>) { return expectOk(await internal('simulators', `/faults/${area}`, { method: 'PUT', body: value }), 'faults'); }

export async function queueDepth(name: string): Promise<{ messages: number; consumers: number }> {
  const r = expectOk(await api('/ops/queues', { token: await tokenFor('ops') }), 'queues') as any[];
  const q = r.find((x) => x.name === name);
  return { messages: q?.messages ?? 0, consumers: q?.consumers ?? 0 };
}

/** Wait until every outbox has drained into the broker and the named queues are empty. */
export async function settle(queues: string[], timeoutMs = 180_000) {
  await waitFor(`queues drained: ${queues.join(',')}`, async () => {
    for (const q of queues) { const d = await queueDepth(q); if (d.messages > 0) return false; }
    return true;
  }, { timeoutMs, intervalMs: 700 });
}
