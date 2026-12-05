// Local process supervisor (used when not running under Docker Compose).
// Starts every service, worker and simulator as its own process, restarts any
// process that dies (like `restart: unless-stopped` in compose), and exposes a
// small control API on :4999 so the scenario runner can kill/stop/start a
// component by name, exactly as it would with `docker compose kill <name>`.
import { spawn, type ChildProcess } from 'node:child_process';
import http from 'node:http';
import { mkdirSync, createWriteStream } from 'node:fs';

interface Proc { name: string; script: string; port?: number; env?: Record<string, string>; child?: ChildProcess; stopped?: boolean; restarts: number }

const replicas = (name: string, n: number) => Number(process.env[`SCALE_${name.toUpperCase().replace(/-/g, '_')}`] ?? n);
const defs: Omit<Proc, 'restarts'>[] = [
  { name: 'gateway', script: 'src/gateway/main.ts', port: 8080 },
  { name: 'registration', script: 'src/services/registration/main.ts', port: 4001 },
  { name: 'payment', script: 'src/services/payment/main.ts', port: 4002 },
  { name: 'allocation', script: 'src/services/allocation/main.ts', port: 4003 },
  { name: 'admitcard', script: 'src/services/admitcard/main.ts', port: 4004 },
  { name: 'exam', script: 'src/services/exam/main.ts', port: 4005 },
  { name: 'evaluation', script: 'src/services/evaluation/main.ts', port: 4006 },
  { name: 'result', script: 'src/services/result/main.ts', port: 4007 },
  { name: 'notification', script: 'src/services/notification/main.ts', port: 4008 },
  { name: 'query', script: 'src/services/query/main.ts', port: 4009 },
  { name: 'audit', script: 'src/services/audit/main.ts', port: 4010 },
  { name: 'simulators', script: 'src/simulators/main.ts', port: 4100 },
  ...Array.from({ length: replicas('allocation-worker', 1) }, (_, i) => ({ name: `allocation-worker-${i + 1}`, script: 'src/services/allocation/worker.ts' })),
  ...Array.from({ length: replicas('admitcard-worker', 2) }, (_, i) => ({ name: `admitcard-worker-${i + 1}`, script: 'src/services/admitcard/worker.ts' })),
  ...Array.from({ length: replicas('ingest-worker', 2) }, (_, i) => ({ name: `ingest-worker-${i + 1}`, script: 'src/services/exam/worker.ts' })),
  ...Array.from({ length: replicas('scoring-worker', 2) }, (_, i) => ({ name: `scoring-worker-${i + 1}`, script: 'src/services/evaluation/worker.ts' })),
  ...Array.from({ length: replicas('department-worker', 1) }, (_, i) => ({ name: `department-worker-${i + 1}`, script: 'src/services/result/worker.ts' })),
  ...Array.from({ length: replicas('notification-worker', 1) }, (_, i) => ({ name: `notification-worker-${i + 1}`, script: 'src/services/notification/worker.ts' })),
];
const only = process.env.ONLY?.split(',');
const procs: Proc[] = defs.filter((d) => !only || only.some((o) => d.name.startsWith(o))).map((d) => ({ ...d, restarts: 0 }));
mkdirSync('.data/logs', { recursive: true });

function start(p: Proc) {
  p.stopped = false;
  const svc = p.name.replace(/-\d+$/, '');
  const child = spawn(process.execPath, ['--import', 'tsx', p.script], {
    env: { ...process.env, SERVICE_NAME: svc, PORT: String(p.port ?? 0), WORKER_ID: p.name, ...p.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const out = createWriteStream(`.data/logs/${p.name}.log`, { flags: 'a' });
  child.stdout!.pipe(out); child.stderr!.pipe(out);
  child.on('exit', (code, signal) => {
    out.write(JSON.stringify({ supervisor: true, name: p.name, code, signal }) + '\n');
    p.child = undefined;
    if (!p.stopped) { p.restarts++; setTimeout(() => start(p), 1500); }
  });
  p.child = child;
}

procs.forEach(start);

http.createServer((req, res) => {
  const [, action, name] = (req.url ?? '').split('/');
  const targets = procs.filter((p) => p.name === name || p.name.replace(/-\d+$/, '') === name);
  const json = (code: number, body: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  if (action === 'list') return json(200, procs.map((p) => ({ name: p.name, running: !!p.child, pid: p.child?.pid, restarts: p.restarts, stopped: !!p.stopped })));
  if (!targets.length) return json(404, { error: 'no such process' });
  for (const p of targets) {
    if (action === 'kill') p.child?.kill('SIGKILL');              // crash: supervisor restarts it
    else if (action === 'stop') { p.stopped = true; p.child?.kill('SIGTERM'); }
    else if (action === 'start') { if (!p.child) start(p); }
  }
  json(200, { ok: true, action, targets: targets.map((t) => t.name) });
}).listen(4999, () => console.log(`supervisor: ${procs.length} processes, control API on :4999`));

const shutdown = () => { procs.forEach((p) => { p.stopped = true; p.child?.kill('SIGTERM'); }); setTimeout(() => process.exit(0), 500); };
process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
