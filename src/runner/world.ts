// Building blocks shared by scenarios: set up a world from a seed and move it
// through the exam lifecycle via the platform's own APIs.
import { api, internal, expectOk, waitFor, settle, tokenFor, resetPlatform, sleep, type Svc } from './client.ts';
import { QUEUES } from '../common/topology.ts';

export interface World { seed: number; candidates: number; firstCandidateId: string }

export const log = (...args: unknown[]) => { if (process.env.RUNNER_QUIET !== '1') console.log('  ·', ...args); };

export async function setupWorld(opts: { seed: number; candidates: number; centresPerDistrict?: number; headroom?: number; waiverRate?: number; prepaidRate?: number; accessibilityRate?: number; services?: Svc[]; withPhotos?: boolean }): Promise<World> {
  log(`reset platform; seed=${opts.seed} candidates=${opts.candidates}`);
  await resetPlatform(opts.services);
  expectOk(await internal('allocation', '/internal/seed-centres', { body: { seed: opts.seed, centresPerDistrict: opts.centresPerDistrict ?? 2, candidates: opts.candidates, headroom: opts.headroom ?? 1.2, accessibilityRate: opts.accessibilityRate ?? 0.03 } }), 'seed centres');
  const s = expectOk(await internal('registration', '/internal/seed', { body: { seed: opts.seed, count: opts.candidates, waiverRate: opts.waiverRate ?? 0.1, prepaidRate: opts.prepaidRate ?? 1, accessibilityRate: opts.accessibilityRate ?? 0.03, withPhotos: opts.withPhotos ?? true }, timeoutMs: 600_000 }), 'seed candidates');
  const expectedEligible = Math.round(opts.candidates * 1); // prepaid + waived by default
  await waitFor('applicants eligible for allocation', async () => {
    const inv = expectOk(await internal('allocation', '/internal/invariants'), 'alloc inv');
    return (opts.prepaidRate ?? 1) < 1 ? inv.eligible > 0 && (await settle([QUEUES.allocationEvents.name, QUEUES.paymentEvents.name]).then(() => true)) : inv.eligible >= expectedEligible;
  }, { timeoutMs: 300_000, intervalMs: 1000 });
  return { seed: opts.seed, candidates: opts.candidates, firstCandidateId: s.firstCandidateId };
}

export async function runAllocation(kind: 'full' | 'incremental' | 'cancel_centre', params: Record<string, unknown> = {}) {
  const { runId } = expectOk(await internal('allocation', '/internal/runs', { body: { kind, params } }), 'request run');
  const run = await waitFor(`allocation run ${runId}`, async () => {
    const r = expectOk(await internal('allocation', `/internal/runs/${runId}`), 'run');
    if (r?.status === 'failed') throw new Error(`run failed: ${r.error}`);
    return r?.status === 'completed' ? r : false;
  }, { timeoutMs: 600_000 });
  return run;
}

export async function allocationInvariants() { return expectOk(await internal('allocation', '/internal/invariants'), 'allocation invariants'); }

export async function waitAdmitcardsSettled(timeoutMs = 600_000) {
  await waitFor('admit cards generated', async () => {
    const inv = expectOk(await internal('admitcard', '/internal/invariants'), 'admitcard inv');
    return inv.pending === 0 && inv.seatedWithoutGeneratedCard === 0 ? inv : false;
  }, { timeoutMs, intervalMs: 1000 });
  await settle([QUEUES.admitcardEvents.name, QUEUES.queryEvents.name, QUEUES.admitcardGenerate.name]);
}

export async function releaseAdmitCards() {
  return expectOk(await api('/admitcards/admin/release', { method: 'POST', token: await tokenFor('board_admin') }), 'release');
}

/** Wait until every downstream service has received every current seat (queue depth alone is not enough: events may still be in an outbox). */
export async function waitAllocationPropagated() {
  const alloc = expectOk(await internal('allocation', '/internal/allocations'), 'allocations') as any[];
  const n = alloc.length;
  const maxVersion = new Map(alloc.map((a) => [a.candidate_id, a.version]));
  await waitFor(`all ${n} seats propagated`, async () => {
    const exp = expectOk(await internal('exam', '/internal/expected-sheets?district=ALL'), 'expected') as any[];
    const ac = expectOk(await internal('admitcard', '/internal/invariants'), 'ac');
    return exp.length === n && ac.seated === n;
  }, { timeoutMs: 300_000, intervalMs: 500 });
  void maxVersion;
  await settle([QUEUES.admitcardEvents.name, QUEUES.examEvents.name, QUEUES.registrationEvents.name, QUEUES.queryEvents.name]);
}

// ---- exam-day and evaluation lifecycle ----------------------------------------------------
import { EXAM } from '../common/domain.ts';

export async function seedKeysAndDepartments(seed: number, candidates: number) {
  expectOk(await internal('evaluation', '/internal/seed-keys', { body: { seed } }), 'seed keys');
  expectOk(await internal('result', '/internal/seed-departments', { body: { candidates } }), 'seed departments');
}

export async function expectedSheets(): Promise<{ rollNumber: string; shift: number; district: string }[]> {
  return expectOk(await internal('exam', '/internal/expected-sheets?district=ALL'), 'expected sheets');
}

/** Centres send attendance (present for everyone except `absent`). */
export async function sendAttendance(opts: { absent?: Set<string>; only?: Set<string>; recordedAt?: string; deviceSeq?: number } = {}) {
  const exp = await expectedSheets();
  const byShift = new Map<number, typeof exp>();
  for (const e of exp) { if (opts.only && !opts.only.has(e.rollNumber)) continue; const l = byShift.get(e.shift) ?? []; l.push(e); byShift.set(e.shift, l); }
  for (const [shift, list] of byShift) {
    for (let i = 0; i < list.length; i += 2000) {
      const records = list.slice(i, i + 2000).map((e) => ({ rollNumber: e.rollNumber, status: opts.absent?.has(e.rollNumber) ? 'absent' : 'present', recordedAt: opts.recordedAt ?? EXAM.shiftDates[shift], deviceSeq: opts.deviceSeq ?? 1 }));
      expectOk(await internal('exam', '/internal/attendance', { body: { centreCode: `shift-${shift}`, records }, timeoutMs: 300_000 }), 'attendance');
    }
  }
}

export async function hubRun(body: Record<string, unknown>) {
  return expectOk(await internal('simulators', '/hub/run', { body, timeoutMs: 900_000 }), 'hub run');
}

export async function waitIngested(timeoutMs = 600_000) {
  await waitFor('all sheets ingested', async () => {
    const inv = expectOk(await internal('exam', '/internal/invariants'), 'exam inv');
    if (inv.inFlight.length) return false;
    // ...and evaluation has received every released sheet (events may still be in flight).
    const ev = expectOk(await internal('evaluation', '/internal/sheets/count'), 'eval count');
    return ev.active === inv.released ? inv : false;
  }, { timeoutMs, intervalMs: 1000 });
}

export async function closeAllShifts() {
  const out: any[] = [];
  for (const s of EXAM.shifts) out.push(expectOk(await internal('exam', `/internal/close-shift/${s}`, { method: 'POST' }), `close shift ${s}`));
  await settle([QUEUES.evaluationEvents.name]);
  return out;
}

/** Request a FINAL scoring run, waiting until evaluation has seen every closure and sheet. */
export async function createFinalRun(reason: string) {
  return waitFor('evaluation ready for a final run', async () => {
    const r = await internal('evaluation', '/internal/runs', { body: { reason, requireFinal: true } });
    if (r.status === 409) return false;
    return expectOk(r, 'final run');
  }, { timeoutMs: 120_000, intervalMs: 1000 });
}

export async function waitRun(runId: string, timeoutMs = 900_000) {
  return waitFor(`scoring run ${runId}`, async () => {
    const r = expectOk(await internal('evaluation', `/internal/runs/${runId}`), 'run');
    if (r?.status === 'failed') throw new Error(`run failed ${r.error}`);
    return r && ['completed', 'superseded'].includes(r.status) ? r : false;
  }, { timeoutMs, intervalMs: 1000 });
}

/** Publish final keys for every shift; `changes` lists upheld decisions per shift. Returns the last (final) run. */
export async function finaliseKeys(changes: Record<number, { question: number; decision: 'upheld' | 'rejected'; newCorrect?: string[]; drop?: boolean }[]> = {}) {
  let last: any;
  for (const s of EXAM.shifts) {
    if (changes[s]?.length) expectOk(await internal('evaluation', `/internal/keys/${s}/decisions`, { body: { decisions: changes[s] } }), 'decisions');
    last = expectOk(await internal('evaluation', `/internal/keys/${s}/publish-revised`, { method: 'POST' }), `publish revised ${s}`);
  }
  const run = await waitRun(last.rescoringRun.runId);
  return { publish: last, run };
}

export async function waitDraftForRun(runId: string, timeoutMs = 300_000) {
  return waitFor(`draft revision for run ${runId}`, async () => {
    const revs = expectOk(await internal('result', '/internal/revisions'), 'revisions') as any[];
    return revs.find((r) => r.run_id === runId) ?? false;
  }, { timeoutMs, intervalMs: 1000 });
}

export async function scheduleRevision(revision: number, publishAt: Date, reason?: string) {
  return expectOk(await internal('result', `/internal/revisions/${revision}/schedule`, { body: { publishAt: publishAt.toISOString(), reason } }), 'schedule');
}

/** Everything up to (not including) result publication, for scenarios that start late in the lifecycle. */
export async function lifecycleToDraft(opts: { seed: number; candidates: number; unreadable?: number; corrupt?: number; absent?: number; keyChanges?: Parameters<typeof finaliseKeys>[0]; afterReset?: () => Promise<unknown> }) {
  const w = await setupWorld({ seed: opts.seed, candidates: opts.candidates });
  if (opts.afterReset) await opts.afterReset();
  await seedKeysAndDepartments(opts.seed, opts.candidates);
  await runAllocation('full');
  await waitAllocationPropagated();
  const exp = await expectedSheets();
  const absent = new Set(exp.slice(0, opts.absent ?? 0).map((e) => e.rollNumber));
  await sendAttendance({ absent });
  const present = exp.filter((e) => !absent.has(e.rollNumber)).map((e) => e.rollNumber);
  const hub = await hubRun({ seed: opts.seed, onlyRolls: present, unreadable: opts.unreadable ?? 0, corrupt: opts.corrupt ?? 0 });
  await waitIngested();
  if (opts.unreadable) expectOk(await internal('exam', '/internal/review/auto-resolve', { method: 'POST', body: {} }), 'auto resolve');
  if (hub.corruptSerials.length) expectOk(await internal('simulators', '/hub/rescan', { body: { seed: opts.seed, serials: hub.corruptSerials } }), 'rescan');
  await waitIngested();
  const fin = await finaliseKeys(opts.keyChanges ?? {});
  await closeAllShifts();
  // Keys were final before closure in this path; a final run needs the closure, so run once more.
  const { runId } = await createFinalRun('final scoring after scanning closed');
  const run = await waitRun(runId);
  const draft = await waitDraftForRun(runId);
  return { world: w, hub, run, draft, finalise: fin, absent };
}
