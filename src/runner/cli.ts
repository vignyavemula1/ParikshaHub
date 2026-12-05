// Scenario runner CLI.
//   npm run scenario -- 4                 run scenario 4 (seed 42, scale 1)
//   npm run scenario -- 1,2,4,7,10 --seed 7 --scale 2
//   npm run scenario -- all               run all 18
//   npm run scenario -- invariants        only check every invariant against the current state
//   npm run scenario -- demo              load the demo data set (used by docker compose)
// Each scenario resets the platform, builds its world from the seed, injects its
// faults, and then every invariant is checked. Exit code 1 if anything failed.
import { mkdirSync, writeFileSync } from 'node:fs';
import { SCENARIOS } from './scenarios.ts';
import { checkInvariants, summarise, type Check } from './invariants.ts';
import { lifecycleToDraft, releaseAdmitCards, waitAdmitcardsSettled, scheduleRevision } from './world.ts';
import { api, internal, expectOk, waitFor, setFaults } from './client.ts';

const args = process.argv.slice(2);
const flag = (name: string, def: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : def; };
const seed = Number(flag('seed', '42'));
const scale = Number(flag('scale', '1'));
const target = args.find((a) => !a.startsWith('--') && args[args.indexOf(a) - 1]?.startsWith('--') !== true) ?? 'all';

const green = (s: string) => `\x1b[32m${s}\x1b[0m`, red = (s: string) => `\x1b[31m${s}\x1b[0m`, bold = (s: string) => `\x1b[1m${s}\x1b[0m`;

function printChecks(checks: Check[]) {
  for (const c of checks) {
    console.log(`    ${c.ok ? green('PASS') : red('FAIL')}  ${c.invariant}`);
    if (!c.ok || process.env.RUNNER_VERBOSE) console.log(`          ${JSON.stringify(c.details ?? null).slice(0, 600)}`);
  }
}

async function runDemo() {
  if (args.includes('--if-empty')) {
    const st = await api('/public/results/status').catch(() => null);
    const cands = await internal('registration', '/internal/candidates?limit=1').catch(() => null);
    if (st?.body?.published || (cands?.body?.length ?? 0) > 0) { console.log('Demo data already present; nothing to do.'); return; }
  }
  console.log(bold('Loading demo data (seed 2026, 1500 candidates) ...'));
  const { draft } = await lifecycleToDraft({ seed: 2026, candidates: 1500, unreadable: 12, corrupt: 2, absent: 20 });
  await releaseAdmitCards(); await waitAdmitcardsSettled();
  const now = Date.parse(expectOk(await api('/ops/clock'), 'clock').now);
  const at = new Date(now + 2 * 60_000); at.setUTCSeconds(0, 0);
  await scheduleRevision(draft.number, at, 'Combined Recruitment Examination 2027: final results');
  await waitFor('demo results published', async () => expectOk(await api('/public/results/status'), 's').published, { timeoutMs: 240_000, intervalMs: 3000 });
  console.log(green(`Demo ready: revision ${draft.number} published at ${at.toISOString()}. Log in as candidate@parikshahub.demo / Candidate@123`));
}

async function main() {
  if (target === 'demo') return runDemo();
  if (target === 'invariants') { const c = await checkInvariants(); printChecks(c); const s = summarise(c); console.log(`${s.passed}/${s.total} invariant checks passed`); process.exit(s.failed.length ? 1 : 0); }
  const ids = target === 'all' ? SCENARIOS.map((s) => s.id) : target.split(',').map(Number);
  const report: any[] = [];
  let failures = 0;
  for (const id of ids) {
    const sc = SCENARIOS.find((s) => s.id === id);
    if (!sc) { console.error(`unknown scenario ${id}`); process.exit(2); }
    console.log(bold(`\n[Scenario ${id}] ${sc.title}`) + `  (seed ${seed}, scale ${scale})`);
    const t0 = Date.now();
    let result: any; let error: string | undefined;
    try { result = await sc.run({ seed, scale }); } catch (e: any) { error = e.stack ?? String(e); }
    if (error) {
      console.log(red(`    ERROR  ${error.split('\n').slice(0, 4).join('\n           ')}`));
      failures++; report.push({ id, title: sc.title, ok: false, error, ms: Date.now() - t0 });
      await setFaults('gateway', {}).catch(() => {});
      continue;
    }
    console.log('  scenario checks:'); printChecks(result.checks);
    // Let notifications finish (receipts arrive late) before judging invariant 9.
    for (const key of result.notificationKeys ?? []) {
      await waitFor(`notifications for ${key} settled`, async () => { const s = (await internal('notification', `/internal/invariants?key=${key}`)).body; return s.in_flight === 0 && s.candidatesNotDelivered === 0; }, { timeoutMs: 240_000, intervalMs: 2000 }).catch(() => {});
    }
    const inv = await checkInvariants({ notificationKeys: result.notificationKeys });
    console.log('  invariants:'); printChecks(inv);
    const ok = result.checks.every((c: Check) => c.ok) && inv.every((c) => c.ok);
    if (!ok) failures++;
    console.log(`  ${ok ? green('SCENARIO PASSED') : red('SCENARIO FAILED')} in ${((Date.now() - t0) / 1000).toFixed(1)}s  metrics: ${JSON.stringify(result.metrics ?? {})}`);
    report.push({ id, title: sc.title, ok, ms: Date.now() - t0, seed, scale, checks: result.checks, invariants: inv, metrics: result.metrics });
  }
  mkdirSync('reports', { recursive: true });
  const file = `reports/scenarios-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
  writeFileSync(file, JSON.stringify(report, null, 2));
  console.log(bold(`\n${ids.length - failures}/${ids.length} scenarios passed. Report: ${file}`));
  process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
