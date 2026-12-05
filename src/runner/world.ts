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

export async function waitAllocationPropagated() {
  await sleep(500);
  await settle([QUEUES.admitcardEvents.name, QUEUES.examEvents.name, QUEUES.registrationEvents.name, QUEUES.queryEvents.name]);
}
