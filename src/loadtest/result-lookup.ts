// Scaled-down load test of result lookups (the result-day hot path).
// Steps up concurrency and reports measured throughput, latency percentiles and
// error rates, and the step where the system starts to struggle
// (p99 > 500 ms or > 1% errors). Needs published results (demo data or scenario 12).
//   npm run loadtest            (local)     docker compose run --rm loadtest
import autocannon from 'autocannon';
import { mkdirSync, writeFileSync } from 'node:fs';
import { internal, api, expectOk, env } from '../runner/client.ts';

const STEPS = (process.env.LOAD_STEPS ?? '10,50,100,200,400').split(',').map(Number);
const DURATION = Number(process.env.LOAD_SECONDS ?? 10);

const status = expectOk(await api('/public/results/status'), 'status');
if (!status.published) { console.error('No published results. Load demo data first (npm run seed:demo) or run scenario 12.'); process.exit(2); }
const rev = expectOk(await internal('query', `/internal/revision/${status.currentRevision}`), 'revision');
const people = rev.entries.map((e: any) => ({ roll: e.rollNumber, dob: String(e.dob).slice(0, 10) }));
console.log(`Revision ${status.currentRevision}: ${people.length} candidates. ${DURATION}s per step, steps: ${STEPS.join(', ')} connections.\n`);

const rows: any[] = [];
let struggle: number | null = null;
for (const connections of STEPS) {
  let i = 0;
  const result: any = await autocannon({
    url: env.gateway, connections, duration: DURATION, pipelining: 1,
    requests: [{ method: 'GET', setupRequest: (r: any) => { const p = people[i++ % people.length]; r.path = `/api/public/results/lookup?roll=${p.roll}&dob=${p.dob}`; return r; } }],
  });
  const total = result.requests.total; const errs = result.errors + result.timeouts + (result.non2xx ?? 0);
  const row = { connections, rps: Math.round(result.requests.average), totalRequests: total, p50: result.latency.p50, p90: result.latency.p90, p99: result.latency.p99, max: result.latency.max, errorRate: total ? +(errs / total * 100).toFixed(3) : 0, non2xx: result.non2xx, timeouts: result.timeouts };
  rows.push(row);
  console.log(`${String(connections).padStart(4)} conn | ${String(row.rps).padStart(6)} req/s | p50 ${row.p50} ms | p90 ${row.p90} ms | p99 ${row.p99} ms | errors ${row.errorRate}%`);
  if (struggle === null && (row.p99 > 500 || row.errorRate > 1)) struggle = connections;
}
const best = rows.reduce((a, b) => (b.rps > a.rps ? b : a));
const summary = {
  at: new Date().toISOString(), target: env.gateway, candidates: people.length, durationPerStepSec: DURATION, steps: rows,
  peakThroughputRps: best.rps, peakAtConnections: best.connections, strugglesAtConnections: struggle,
  note: 'Measured, not estimated. Single host; every request goes gateway -> query service -> Redis.',
};
mkdirSync('reports', { recursive: true });
const file = `reports/loadtest-${summary.at.replace(/[:.]/g, '-')}.json`;
writeFileSync(file, JSON.stringify(summary, null, 2));
console.log(`\nPeak ${best.rps} req/s at ${best.connections} connections; ${struggle ? `starts to struggle at ${struggle} connections` : 'no step crossed p99 > 500 ms or 1% errors'}. Report: ${file}`);
