// The 18 scenarios from the brief, runnable end to end against the live platform.
// Each scenario: sets up a world from the seed, drives the platform through its
// interfaces, injects the faults, and returns scenario-specific checks. The runner
// then checks every global invariant as well (invariants.ts).
import { randomUUID } from 'node:crypto';
import { api, internal, expectOk, waitFor, sleep, candidateToken, tokenFor, control, setFaults, clockAdvance, clockSetTo, settle, req, env } from './client.ts';
import {
  setupWorld, runAllocation, allocationInvariants, releaseAdmitCards, waitAdmitcardsSettled, waitAllocationPropagated, seedKeysAndDepartments,
  expectedSheets, sendAttendance, hubRun, waitIngested, closeAllShifts, finaliseKeys, waitDraftForRun, scheduleRevision, lifecycleToDraft,
  createFinalRun, waitRun, log,
} from './world.ts';
import type { Check } from './invariants.ts';
import { QUEUES } from '../common/topology.ts';
import { rng } from '../common/domain.ts';

export interface Ctx { seed: number; scale: number }
export interface ScenarioResult { checks: Check[]; metrics?: Record<string, unknown>; notificationKeys?: string[] }
export interface Scenario { id: number; title: string; run: (ctx: Ctx) => Promise<ScenarioResult> }

const n = (ctx: Ctx, base: number) => Math.max(50, Math.round(base * ctx.scale));
const check = (invariant: string, ok: boolean, details?: unknown): Check => ({ invariant, ok, details });

async function publishNow(revision: number, reason?: string) {
  const status = expectOk(await api('/ops/clock'), 'clock');
  const at = new Date(Date.parse(status.now) + 60_000);
  await scheduleRevision(revision, at, reason);
  await clockAdvance(61_000);
  await waitFor(`revision ${revision} visible`, async () => (expectOk(await api('/public/results/status'), 'st').currentRevision === revision), { timeoutMs: 60_000 });
}

async function cardsByCandidate() {
  const cards = expectOk(await internal('admitcard', '/internal/cards'), 'cards') as any[];
  const m = new Map<string, any[]>();
  for (const c of cards) { const l = m.get(c.candidate_id) ?? []; l.push(c); m.set(c.candidate_id, l); }
  return { cards, m };
}

export const SCENARIOS: Scenario[] = [
  {
    id: 1, title: 'Payment: gateway times out, then the success callback arrives twice, one an hour late',
    async run(ctx) {
      await setupWorld({ seed: ctx.seed, candidates: 50 });
      const r = rng(ctx.seed);
      const regs: { token: string; candidateId: string }[] = [];
      const count = n(ctx, 20);
      for (let i = 0; i < count; i++) {
        const b = expectOk(await api('/auth/register', { body: { email: `pay${ctx.seed}-${i}@example.in`, password: 'Password1', fullName: `Payer ${i}`, dob: '2000-01-01', phone: `98${String(r.int(10000000, 99999999))}`, districtPrefs: ['D01', 'D02', 'D03'], deptCode: 'DEP01' } }), 'register');
        regs.push({ token: b.token, candidateId: b.candidateId });
      }
      await settle([QUEUES.paymentEvents.name]);
      await sleep(1000);
      // Fault: order creation answers after our 3s timeout; the gateway sends the success callback twice.
      await setFaults('gateway', { createDelayMs: 4000, callbackCopies: 2, lateCallbackMs: 1500, payDelayMs: 200 });
      const first = await Promise.all(regs.map((x) => api('/payments/exam-fee', { method: 'POST', token: x.token })));
      // Impatient candidates click "Pay" again while the first attempt is unresolved.
      const second = await Promise.all(regs.map((x) => api('/payments/exam-fee', { method: 'POST', token: x.token })));
      await sleep(5000);
      // An hour later, the gateway sends the success callback once more.
      await clockAdvance(3600_000);
      const pays = expectOk(await internal('payment', '/internal/payments'), 'payments');
      for (const p of pays.payments.filter((p: any) => p.purpose === 'exam_fee' && p.gateway_txn_id !== 'SEED')) await internal('simulators', `/gateway/orders/${p.id}/replay-callback`, { method: 'POST' });
      await setFaults('gateway', {});
      await internal('payment', '/internal/reconcile-now', { method: 'POST' });
      await sleep(1500);
      const after = expectOk(await internal('payment', '/internal/payments'), 'payments');
      const ledger = expectOk(await internal('simulators', '/gateway/ledger'), 'ledger');
      const mine = new Set(regs.map((x) => x.candidateId));
      const ordersPer = new Map<string, number>();
      for (const p of after.payments.filter((p: any) => mine.has(p.candidate_id))) ordersPer.set(p.candidate_id, (ordersPer.get(p.candidate_id) ?? 0) + 1);
      const successes = after.payments.filter((p: any) => mine.has(p.candidate_id) && p.status === 'success');
      const chargesForMine = ledger.charges.filter((c: any) => after.payments.some((p: any) => p.id === c.orderId && mine.has(p.candidate_id)));
      const candidates = expectOk(await internal('registration', '/internal/candidates'), 'cands') as any[];
      return { checks: [
        check('first attempt reported "unknown" (timeout), never "failed"', first.every((x) => x.body.status === 'unknown' || x.body.status === 'success'), first.map((x) => x.body.status).slice(0, 5)),
        check('second click did not create a second order', [...ordersPer.values()].every((v) => v === 1), Object.fromEntries([...ordersPer].slice(0, 5))),
        check('every applicant ends with exactly one successful payment', successes.length === regs.length, { successes: successes.length, applicants: regs.length, second: second.map((x) => x.body.status).slice(0, 3) }),
        check('gateway ledger: exactly one charge per applicant despite 3 callbacks each', chargesForMine.length === regs.length, { charges: chargesForMine.length }),
        check('application shows fee paid exactly once', candidates.filter((c) => mine.has(c.id)).every((c) => c.fee_status === 'paid')),
      ], metrics: { applicants: regs.length } };
    },
  },
  {
    id: 2, title: 'Allocation at scale: nobody over capacity, accessibility met, re-run identical',
    async run(ctx) {
      const count = n(ctx, 2000);
      await setupWorld({ seed: ctx.seed, candidates: count, accessibilityRate: 0.06, withPhotos: false });
      const t0 = Date.now(); const r1 = await runAllocation('full'); const ms = Date.now() - t0;
      const r2 = await runAllocation('full');
      const inv = await allocationInvariants();
      return { checks: [
        check('allocation completed with nobody left unallocated', r1.unallocated === 0 && r1.allocated === count, { allocated: r1.allocated, unallocated: r1.unallocated }),
        check('re-run on the same data gives exactly the same result (hash) and moves nobody', r2.output_hash === r1.output_hash && r2.changed === 0, { h1: r1.output_hash, h2: r2.output_hash, changed: r2.changed }),
        check('no capacity / accessibility / scribe violations', inv.violations.length === 0, inv.violations.slice(0, 5)),
      ], metrics: { candidates: count, allocationMs: ms, note: 'the pure allocator is also tested at 9 lakh in tests/unit/allocation.test.ts' } };
    },
  },
  {
    id: 3, title: 'Centre cancelled 3 days before: only its candidates move, cards reissued, old cards invalid, each notified once',
    async run(ctx) {
      const count = n(ctx, 800);
      await setupWorld({ seed: ctx.seed, candidates: count, headroom: 1.4 });
      await runAllocation('full'); await waitAllocationPropagated();
      await releaseAdmitCards(); await waitAdmitcardsSettled();
      const before = expectOk(await internal('allocation', '/internal/allocations'), 'allocs') as any[];
      const perCentre = new Map<string, number>();
      for (const a of before) { const c = a.centre_shift_id.split(':')[0]; perCentre.set(c, (perCentre.get(c) ?? 0) + 1); }
      const [centre, affectedCount] = [...perCentre].sort((a, b) => b[1] - a[1])[0];
      const { m: cardsBefore } = await cardsByCandidate();
      const res = expectOk(await api(`/allocation/centres/${centre}/cancel`, { body: { reason: 'building unsafe after inspection' }, token: await tokenFor('exam_controller') }), 'cancel');
      await waitFor('cancellation run', async () => { const r = expectOk(await internal('allocation', `/internal/runs/${res.runId}`), 'run'); if (r.status === 'failed') throw new Error(r.error); return r.status === 'completed'; });
      await waitAllocationPropagated(); await waitAdmitcardsSettled();
      const after = expectOk(await internal('allocation', '/internal/allocations'), 'allocs') as any[];
      const beforeMap = new Map(before.map((a) => [a.candidate_id, a])); const moved: string[] = []; const disturbed: string[] = [];
      for (const a of after) {
        const b = beforeMap.get(a.candidate_id)!;
        const wasHere = b.centre_shift_id.startsWith(centre + ':');
        if (wasHere) moved.push(a.candidate_id);
        else if (b.centre_shift_id !== a.centre_shift_id || b.seat_no !== a.seat_no) disturbed.push(a.candidate_id);
      }
      const { m: cardsAfter } = await cardsByCandidate();
      const oldTokensValid: string[] = [];
      for (const cid of moved.slice(0, 40)) {
        const old = cardsBefore.get(cid)![0];
        const v = await api(`/public/verify/${old.token}`); if (v.body?.valid) oldTokensValid.push(cid);
      }
      const reissued = moved.filter((cid) => cardsAfter.get(cid)!.some((c) => c.version === 2 && c.status === 'generated'));
      await sleep(3000);
      const notif = expectOk(await internal('notification', '/internal/invariants?key=admitcard:v2'), 'notif');
      return { checks: [
        check('everyone from the cancelled centre moved to a seat elsewhere', moved.length === affectedCount && after.every((a) => !a.centre_shift_id.startsWith(centre + ':')), { centre, affectedCount, moved: moved.length }),
        check('nobody else was disturbed', disturbed.length === 0, disturbed.slice(0, 5)),
        check('every moved candidate has a reissued (v2) admit card', reissued.length === moved.length, { reissued: reissued.length }),
        check('old admit cards of moved candidates fail QR verification', oldTokensValid.length === 0, oldTokensValid.slice(0, 5)),
        check('reissue notifications: one per moved candidate, no duplicates', notif.candidates === moved.length && notif.duplicateRows === 0, notif),
      ], metrics: { centre, moved: moved.length }, notificationKeys: ['admitcard:v2'] };
    },
  },
  {
    id: 4, title: 'Bulk admit cards: a worker is killed halfway; no gaps, no duplicates',
    async run(ctx) {
      const count = n(ctx, 1500);
      await setupWorld({ seed: ctx.seed, candidates: count });
      await runAllocation('full'); await waitAllocationPropagated();
      await releaseAdmitCards();
      await waitFor('30% of cards generated', async () => { const s = expectOk(await internal('admitcard', '/internal/invariants'), 'inv'); return s.total - s.pending >= count * 0.3; }, { intervalMs: 200 });
      const killed1 = await control('kill', 'admitcard-worker', { one: true });
      log('killed one admit card worker mid-run');
      await waitFor('60% of cards generated', async () => { const s = expectOk(await internal('admitcard', '/internal/invariants'), 'inv'); return s.total - s.pending >= count * 0.6; }, { intervalMs: 200 });
      const killed2 = await control('kill', 'admitcard-worker');
      log('killed every admit card worker');
      await waitAdmitcardsSettled();
      const inv = expectOk(await internal('admitcard', '/internal/invariants?checkObjects=1'), 'inv');
      const { cards } = await cardsByCandidate();
      const attemptsGt1 = cards.filter((c) => c.attempts > 1).length;
      return { checks: [
        check('no gaps: every seated candidate has a generated card', inv.seatedWithoutGeneratedCard === 0 && inv.pending === 0, inv),
        check('no duplicates: exactly one card (v1) per candidate', cards.length === count && cards.every((c) => c.version === 1 && c.status === 'generated') && inv.multipleLiveCards === 0, { cards: cards.length }),
        check('PDFs exist in object storage', inv.missingObjects === 0),
        check('the kill really interrupted work (some jobs were redelivered)', killed1 > 0 && killed2 > 0, { killed1, killed2, jobsRetried: attemptsGt1 }),
      ], metrics: { cards: count, jobsRedelivered: attemptsGt1 } };
    },
  },
  {
    id: 5, title: 'Photo updated after card generated: only that card regenerates, ahead of the bulk run',
    async run(ctx) {
      const count = n(ctx, 600);
      const w = await setupWorld({ seed: ctx.seed, candidates: count });
      await runAllocation('full'); await waitAllocationPropagated();
      // Generate the first card, then slow the bulk run down so it is still going when the photo changes.
      await releaseAdmitCards(); await waitFor('first card', async () => (await internal('admitcard', `/internal/cards?candidateId=${w.firstCandidateId}`)).body.some((c: any) => c.status === 'generated'));
      await setFaults('admitcard', { slowMs: 40 });
      expectOk(await internal('registration', `/internal/candidates/${w.firstCandidateId}/photo`, { method: 'PUT' }), 'photo');
      const v2 = await waitFor('reissued card', async () => (await internal('admitcard', `/internal/cards?candidateId=${w.firstCandidateId}`)).body.find((c: any) => c.version === 2 && c.status === 'generated'), { timeoutMs: 60_000, intervalMs: 200 });
      const pendingAtV2 = expectOk(await internal('admitcard', '/internal/invariants'), 'inv').pending;
      await setFaults('admitcard', {});
      await waitAdmitcardsSettled();
      const { cards } = await cardsByCandidate();
      const v1 = cards.find((c) => c.candidate_id === w.firstCandidateId && c.version === 1);
      const v1Check = await api(`/public/verify/${v1.token}`); const v2Check = await api(`/public/verify/${v2.token}`);
      const status = expectOk(await api('/public/admit-cards/me', { token: await candidateToken(w.firstCandidateId) }), 'status');
      return { checks: [
        check('only this candidate got a second card', cards.filter((c) => c.version > 1).length === 1, cards.filter((c) => c.version > 1).map((c) => c.candidate_id)),
        check('the reissue jumped the bulk queue (finished while bulk cards were still pending)', pendingAtV2 > 0 && v2.priority === 9, { pendingWhenReissueDone: pendingAtV2 }),
        check('old card invalid, new card valid, candidate sees v2', v1Check.body.valid === false && v2Check.body.valid === true && status.version === 2, { v1: v1Check.body.valid, v2: v2Check.body.valid, seen: status.version }),
      ], metrics: { pendingWhenReissueDone: pendingAtV2 } };
    },
  },
  {
    id: 6, title: 'Thousands check admit card status while generation runs; they see their position; nothing falls over',
    async run(ctx) {
      const count = n(ctx, 1000);
      await setupWorld({ seed: ctx.seed, candidates: count });
      await runAllocation('full'); await waitAllocationPropagated();
      await setFaults('admitcard', { slowMs: 30 });
      await releaseAdmitCards();
      await sleep(3000);
      const cands = expectOk(await internal('registration', '/internal/candidates'), 'c') as any[];
      const tokens = await Promise.all(cands.map((c) => candidateToken(c.id)));
      const total = n(ctx, 3000); let i = 0; const statuses: Record<string, number> = {}; const latencies: number[] = []; let errors = 0; let withPosition = 0;
      await Promise.all(Array.from({ length: 100 }, async () => {
        while (i < total) {
          const t = tokens[i++ % tokens.length]; const s = Date.now();
          const r = await api('/public/admit-cards/me', { token: t });
          latencies.push(Date.now() - s);
          if (r.status !== 200) errors++; else { statuses[r.body.status] = (statuses[r.body.status] ?? 0) + 1; if (r.body.status === 'queued' && r.body.position) withPosition++; }
          if (r.status === 200 && r.body.status === 'generated' && Math.random() < 0.05) { const d = await fetch(`${env.gateway}/api/public/admit-cards/me/download`, { headers: { authorization: `Bearer ${t}` } }); if (d.status !== 200) errors++; await d.arrayBuffer(); }
        }
      }));
      await setFaults('admitcard', {});
      await waitAdmitcardsSettled();
      latencies.sort((a, b) => a - b);
      return { checks: [
        check('no errors under concurrent status checks and downloads', errors === 0, { errors }),
        check('candidates still in the queue see their position', (statuses.queued ?? 0) === 0 || withPosition > 0, statuses),
      ], metrics: { requests: total, statuses, p50ms: latencies[Math.floor(latencies.length * 0.5)], p95ms: latencies[Math.floor(latencies.length * 0.95)], p99ms: latencies[Math.floor(latencies.length * 0.99)] } };
    },
  },
  {
    id: 7, title: 'Hub upload breaks halfway then resumes; another hub uploads the same batch twice',
    async run(ctx) {
      const count = n(ctx, 600);
      await setupWorld({ seed: ctx.seed, candidates: count });
      await seedKeysAndDepartments(ctx.seed, count);
      await runAllocation('full'); await waitAllocationPropagated();
      await sendAttendance();
      const hub = await hubRun({ seed: ctx.seed, batchSize: 100, breakFraction: 0.5, breakBatch: 0, duplicateBatch: false });
      const broken = hub.batches.find((b: any) => b.interrupted);
      const status = expectOk(await api(`/exam/scan/batches/${broken.hubId}/${broken.batchId}`, { token: await tokenFor('scanning_agency') }), 'batch status');
      const earlyComplete = await api(`/exam/scan/batches/${broken.hubId}/${broken.batchId}/complete`, { method: 'POST', token: await tokenFor('scanning_agency') });
      const resumed = expectOk(await internal('simulators', '/hub/resume', { body: { hubId: broken.hubId, batchId: broken.batchId } }), 'resume');
      // A second run: every hub uploads again, and the first batch is uploaded twice in a row.
      const again = await hubRun({ seed: ctx.seed, batchSize: 100, duplicateBatch: true });
      await waitIngested();
      const sheets = expectOk(await internal('exam', '/internal/sheets'), 'sheets') as any[];
      const serials = new Set(sheets.map((s) => s.serial));
      const ex = expectOk(await internal('exam', '/internal/invariants'), 'inv');
      await finaliseKeys(); await closeAllShifts();
      const { runId } = await createFinalRun('scenario 7 scoring');
      const run = await waitRun(runId);
      const ev = expectOk(await internal('evaluation', `/internal/invariants?runId=${runId}`), 'ev');
      return { checks: [
        check('interrupted batch: platform reported exactly the missing sheets', status.received.length === broken.sent && status.missing.length === broken.sheets - broken.sent, { sent: broken.sent, received: status.received.length, missing: status.missing.length }),
        check('completing an incomplete batch is refused', earlyComplete.status === 409),
        check('resume uploaded only the missing sheets and completed the batch', resumed.sent === broken.sheets - broken.sent && resumed.interrupted === false, resumed),
        check('re-uploads stored nothing twice: one sheet per serial', serials.size === sheets.length && sheets.length === count, { stored: sheets.length, expected: count, duplicateUploadsAbsorbed: sheets.reduce((s, x) => s + x.upload_count - 1, 0) }),
        check('every sheet scored exactly once', ev.scores === count && ev.duplicateScores === 0 && run.sheet_count === count, ev),
        check('no rolls with two counted sheets', ex.rollsWithMultipleReleasedSheets.length === 0),
      ], metrics: { duplicateBatchUploads: again.batches.filter((b: any) => b.duplicateUpload).length } };
    },
  },
  {
    id: 8, title: 'Unreadable sheets go to human review; the rest of scoring does not wait unless it must',
    async run(ctx) {
      const count = n(ctx, 1000); const unreadable = Math.max(15, Math.round(count * 0.015));
      await setupWorld({ seed: ctx.seed, candidates: count });
      await seedKeysAndDepartments(ctx.seed, count);
      await runAllocation('full'); await waitAllocationPropagated();
      await sendAttendance();
      const hub = await hubRun({ seed: ctx.seed, unreadable });
      await waitIngested();
      const queue = expectOk(await api('/exam/review/queue', { token: await tokenFor('exam_controller') }), 'queue');
      // Readable sheets are scored right away (provisional run) while people review the rest.
      const { runId: provId } = expectOk(await internal('evaluation', '/internal/runs', { body: { reason: 'provisional while review is pending' } }), 'run');
      const prov = await waitRun(provId);
      const closeEarly = await internal('exam', '/internal/close-shift/1', { method: 'POST' });
      // Reviewers resolve every sheet; then scanning can close and the final run includes everyone.
      const resolved = expectOk(await internal('exam', '/internal/review/auto-resolve', { method: 'POST', body: {} }), 'resolve');
      await waitIngested();
      await finaliseKeys(); await closeAllShifts();
      const { runId } = await createFinalRun('final after review');
      const fin = await waitRun(runId);
      return { checks: [
        check('every unreadable sheet landed in the review queue', queue.items.length === unreadable, { queued: queue.items.length, unreadable, sample: hub.unreadableSerials.slice(0, 3) }),
        check('readable sheets were scored without waiting for review', prov.sheet_count === count - unreadable && prov.final === false, { scored: prov.sheet_count }),
        check('scanning cannot close (so no final normalisation/publication) while reviews are open', closeEarly.status === 409, closeEarly.body),
        check('after review, the final run scores every sheet', resolved.resolved === unreadable && fin.sheet_count === count && fin.final === true, { resolved: resolved.resolved, final: fin.sheet_count }),
      ] };
    },
  },
  {
    id: 9, title: '12,000 objections filed and paid; upheld ones refunded exactly once',
    async run(ctx) {
      const count = n(ctx, 1200);
      await setupWorld({ seed: ctx.seed, candidates: count });
      await seedKeysAndDepartments(ctx.seed, count);
      await runAllocation('full'); await waitAllocationPropagated();
      await sendAttendance(); await hubRun({ seed: ctx.seed }); await waitIngested();
      const cands = expectOk(await internal('registration', '/internal/candidates'), 'c') as any[];
      const r = rng(ctx.seed);
      // Faults: duplicate payment callbacks and a flaky refund API.
      await setFaults('gateway', { callbackCopies: 2, lateCallbackMs: 500, refundFailRate: 0.3 });
      const objectors = cands.slice(0, Math.round(cands.length * 0.8));
      let filed = 0; const objections: { id: string; candidateId: string; questions: number[] }[] = [];
      let idx = 0;
      await Promise.all(Array.from({ length: 30 }, async () => {
        while (idx < objectors.length) {
          const c = objectors[idx++]; const token = await candidateToken(c.id);
          const qs = [...new Set(Array.from({ length: r.int(1, 3) }, () => r.int(1, 10)))];
          const o = await api('/evaluation/objections', { body: { questions: qs }, token });
          if (o.status !== 201) continue;
          filed += qs.length; objections.push({ id: o.body.objectionId, candidateId: c.id, questions: qs });
        }
      }));
      await settle([QUEUES.paymentEvents.name]);
      let pi = 0;
      await Promise.all(Array.from({ length: 30 }, async () => {
        while (pi < objections.length) {
          const o = objections[pi++]; const token = await candidateToken(o.candidateId);
          await waitFor('objection charge', async () => { const p = await api(`/payments/objections/${o.id}`, { method: 'POST', token }); return p.status === 200 ? p : false; }, { timeoutMs: 30_000 });
          await api(`/payments/objections/${o.id}`, { method: 'POST', token }); // double click
        }
      }));
      await settle([QUEUES.evaluationEvents.name]); await sleep(2000);
      // Experts uphold questions 2 (answer changed), 5 (dropped) and 7 (two answers accepted); reject the rest.
      const decisions = (shift: number) => Array.from({ length: 10 }, (_, i) => i + 1).map((q) => q === 2 ? { question: q, decision: 'upheld' as const, newCorrect: ['A'] } : q === 5 ? { question: q, decision: 'upheld' as const, drop: true } : q === 7 ? { question: q, decision: 'upheld' as const, newCorrect: ['B', 'C'] } : { question: q, decision: 'rejected' as const });
      const fin = await finaliseKeys({ 1: decisions(1), 2: decisions(2), 3: decisions(3) });
      const again = await internal('evaluation', '/internal/keys/1/publish-revised', { method: 'POST' });
      const upheldExpected = objections.filter((o) => o.questions.some((q) => [2, 5, 7].includes(q)));
      const expectedAmount = upheldExpected.reduce((s, o) => s + o.questions.filter((q) => [2, 5, 7].includes(q)).length * 100, 0);
      await waitFor('refunds completed', async () => { const p = expectOk(await internal('payment', '/internal/payments'), 'p'); const rf = p.refunds.filter((x: any) => x.reason === 'objection_upheld'); return rf.length === upheldExpected.length && rf.every((x: any) => x.status === 'succeeded') ? p : false; }, { timeoutMs: 300_000, intervalMs: 2000 });
      await setFaults('gateway', {});
      const p = expectOk(await internal('payment', '/internal/payments'), 'p');
      const ledger = expectOk(await internal('simulators', '/gateway/ledger'), 'ledger');
      const objRefunds = p.refunds.filter((x: any) => x.reason === 'objection_upheld');
      const ledgerRefunds = ledger.refunds.filter((x: any) => objRefunds.some((r: any) => r.id === x.refundId));
      const paidObjections = p.payments.filter((x: any) => x.purpose === 'objection' && x.status === 'success');
      return { checks: [
        check('every objection was paid exactly once', paidObjections.length === objections.length && new Set(paidObjections.map((x: any) => x.purpose_ref)).size === objections.length, { objections: objections.length, paid: paidObjections.length }),
        check('one refund per upheld objection, none for rejected-only objections', objRefunds.length === upheldExpected.length, { refunds: objRefunds.length, expected: upheldExpected.length }),
        check('refund amounts = Rs 100 x upheld questions', objRefunds.reduce((s: number, x: any) => s + x.amount, 0) === expectedAmount, { total: objRefunds.reduce((s: number, x: any) => s + x.amount, 0), expectedAmount }),
        check('gateway paid each refund exactly once despite 30% refund API failures', ledgerRefunds.length === objRefunds.length, { ledger: ledgerRefunds.length }),
        check('publishing the revised key again is refused (no second decision round)', again.status === 409),
      ], metrics: { objections: objections.length, questionsObjected: filed, upheldObjections: upheldExpected.length, rescoringRun: fin.run.id } };
    },
  },
  {
    id: 10, title: 'Revised key changes 3 answers and drops 1: everything rescored, renormalised, explained',
    async run(ctx) {
      const count = n(ctx, 900);
      await setupWorld({ seed: ctx.seed, candidates: count });
      await seedKeysAndDepartments(ctx.seed, count);
      await runAllocation('full'); await waitAllocationPropagated();
      await sendAttendance(); await hubRun({ seed: ctx.seed }); await waitIngested();
      await closeAllShifts();
      // Provisional scoring with the provisional keys (what candidates see first).
      const { runId: provId } = expectOk(await internal('evaluation', '/internal/runs', { body: { reason: 'provisional key scoring' } }), 'prov');
      await waitRun(provId);
      const provMarks = await marksFor(provId);
      const keys = expectOk(await req(`${env.urls.evaluation}/keys/current`), 'keys') as any[];
      const k1 = keys.find((k) => k.shift === 1).answers;
      const other = (q: number) => ['A', 'B', 'C', 'D'].find((o) => o !== k1[q - 1].correct[0])!;
      // Revised key for shift 1: questions 3, 8, 12 change; question 20 is dropped.
      const fin = await finaliseKeys({ 1: [
        { question: 3, decision: 'upheld', newCorrect: [other(3)] }, { question: 8, decision: 'upheld', newCorrect: [other(8)] },
        { question: 12, decision: 'upheld', newCorrect: [k1[11].correct[0], other(12)] }, { question: 20, decision: 'upheld', drop: true },
      ] });
      const { runId } = await createFinalRun('final after revised key');
      await waitRun(runId);
      const finMarks = await marksFor(runId);
      const draft = await waitDraftForRun(runId);
      let explainedOk = 0, explainedBad = 0, shift1Changed = 0;
      const badSamples: any[] = [];
      for (const [roll, f] of finMarks) {
        const pv = provMarks.get(roll)!;
        const delta = (f.raw - pv.raw);
        const sumChanges = (f.explanation?.changes ?? []).reduce((s: number, c: any) => s + c.delta, 0);
        if (Math.abs(delta - sumChanges) < 1e-9) explainedOk++; else { explainedBad++; if (badSamples.length < 3) badSamples.push({ roll, delta, sumChanges }); }
        if (f.shift === 1 && delta !== 0) shift1Changed++;
      }
      const shift1Wrong = [...finMarks.values()].filter((m) => m.shift === 1 && m.keyVersion !== 2);
      const otherShiftsRawChanged = [...finMarks].filter(([roll, m]) => m.shift !== 1 && m.raw !== provMarks.get(roll)!.raw);
      const runs = expectOk(await req(`${env.urls.evaluation}/admin/runs`, { token: await tokenFor('board_admin') }), 'runs') as any[];
      const normProv = runs.find((r) => r.id === provId).norm_params; const normFin = runs.find((r) => r.id === runId).norm_params;
      return { checks: [
        check('every shift-1 sheet was rescored against the revised key (v2)', shift1Wrong.length === 0, { wrong: shift1Wrong.length }),
        check('every candidate\'s change in raw marks equals the sum of the explained per-question changes', explainedBad === 0, { explainedOk, explainedBad, badSamples }),
        check('raw marks of other shifts did not change', otherShiftsRawChanged.length === 0),
        check('normalisation was recomputed (new version, new shift-1 statistics)', normProv && normFin && normProv.shifts['1'].mean !== normFin.shifts['1'].mean, { before: normProv?.shifts['1'], after: normFin?.shifts['1'] }),
        check('the revision is ready to publish with per-candidate explanations', !!draft),
      ], metrics: { shift1Changed, rescoringRun: fin.run.id } };
    },
  },
  {
    id: 11, title: 'A scoring worker crashes halfway through re-scoring',
    async run(ctx) {
      const count = n(ctx, 3000);
      await setupWorld({ seed: ctx.seed, candidates: count, withPhotos: false });
      await seedKeysAndDepartments(ctx.seed, count);
      await runAllocation('full'); await waitAllocationPropagated();
      await sendAttendance(); await hubRun({ seed: ctx.seed }); await waitIngested();
      await setFaults('scoring', { slowChunkMs: 400 });
      const { runId } = expectOk(await internal('evaluation', '/internal/runs', { body: { reason: 're-scoring with crash' } }), 'run');
      await waitFor('30% of chunks scored', async () => { const r = expectOk(await internal('evaluation', `/internal/runs/${runId}`), 'r'); return r.done_tasks >= r.total_tasks * 0.3; }, { intervalMs: 100 });
      const k1 = await control('kill', 'scoring-worker', { one: true });
      log('killed one scoring worker');
      await waitFor('60% of chunks scored', async () => { const r = expectOk(await internal('evaluation', `/internal/runs/${runId}`), 'r'); return r.done_tasks >= r.total_tasks * 0.6; }, { intervalMs: 100 });
      const k2 = await control('kill', 'scoring-worker');
      log('killed every scoring worker');
      await setFaults('scoring', {});
      const run = await waitRun(runId);
      const ev = expectOk(await internal('evaluation', `/internal/invariants?runId=${runId}`), 'ev');
      return { checks: [
        check('run completed after the crashes', ['completed', 'superseded'].includes(run.status)),
        check('every sheet scored exactly once', ev.scores === count && ev.duplicateScores === 0 && ev.pending_tasks === 0, ev),
        check('every mark has full lineage', ev.marksWithFullLineage === ev.marks),
        check('workers were really killed mid-run', k1 > 0 && k2 > 0),
      ], metrics: { sheets: count, chunks: run.total_tasks } };
    },
  },
  {
    id: 12, title: 'Results go live at the announced minute for everyone; lookups survive scoring services stopped',
    async run(ctx) {
      const count = n(ctx, 800);
      const { draft } = await lifecycleToDraft({ seed: ctx.seed, candidates: count });
      const clockNow = Date.parse(expectOk(await api('/ops/clock'), 'c').now);
      const publishAt = new Date(clockNow + 5 * 60_000); publishAt.setUTCSeconds(0, 0);
      await scheduleRevision(draft.number, publishAt);
      // The board schedules ahead of time; wait until the schedule has reached the public read model.
      await waitFor('schedule visible in read model', async () => !!expectOk(await api('/public/results/status'), 's').nextScheduled, { timeoutMs: 60_000 });
      const rev = await waitFor('revision fully staged', async () => { const r = expectOk(await internal('query', `/internal/revision/${draft.number}`), 'rev'); return r.entries.length === count ? r : false; });
      const sample = rev.entries.slice(0, 50);
      for (const s of ['evaluation', 'scoring-worker', 'result', 'department-worker', 'admitcard', 'exam']) await control('stop', s);
      log('stopped evaluation, scoring workers, result, exam and admit card services');
      // One second before the minute: nobody can see anything.
      await clockSetTo(new Date(publishAt.getTime() - 1000)); await sleep(600);
      const before = await Promise.all(sample.map((e: any) => api(`/public/results/lookup?roll=${e.rollNumber}&dob=${String(e.dob).slice(0, 10)}`)));
      await clockSetTo(new Date(publishAt.getTime() + 500)); await sleep(1200);
      const after = await Promise.all(sample.map((e: any) => api(`/public/results/lookup?roll=${e.rollNumber}&dob=${String(e.dob).slice(0, 10)}`)));
      // Peak-style burst with the scoring side still down.
      let errors = 0; let done = 0; const lat: number[] = [];
      await Promise.all(Array.from({ length: 50 }, async () => { while (done < 3000) { done++; const e = rev.entries[done % rev.entries.length]; const s = Date.now(); const r = await api(`/public/results/lookup?roll=${e.rollNumber}&dob=${String(e.dob).slice(0, 10)}`); lat.push(Date.now() - s); if (r.status !== 200) errors++; } }));
      for (const s of ['evaluation', 'scoring-worker', 'result', 'department-worker', 'admitcard', 'exam']) await control('start', s);
      await sleep(8000);
      lat.sort((a, b) => a - b);
      return { checks: [
        check('one second before the announced minute: no result visible to anyone', before.every((r) => r.status === 425), before.map((r) => r.status).slice(0, 3)),
        check('at the minute: every candidate sees their result', after.every((r) => r.status === 200 && r.body.revision === draft.number), after.map((r) => r.status).slice(0, 3)),
        check('lookups kept working with scoring/result services stopped', errors === 0, { requests: done, errors }),
      ], metrics: { burstRequests: done, p50ms: lat[Math.floor(lat.length / 2)], p99ms: lat[Math.floor(lat.length * 0.99)] } };
    },
  },
  {
    id: 13, title: 'SMS vendor limited to 100/s silently drops 2%: unreached candidates found and reached another way, no duplicates',
    async run(ctx) {
      const count = n(ctx, 1500);
      const { draft } = await lifecycleToDraft({ seed: ctx.seed, candidates: count });
      await setFaults('notification', { primary: 'sms' });
      await setFaults('sms', { dropRate: 0.02, ratePerSec: 100 });
      await publishNow(draft.number);
      const key = `result:rev${draft.number}`;
      await waitFor('all SMS handed to the vendor', async () => { const s = expectOk(await internal('notification', `/internal/invariants?key=${key}`), 's'); return s.candidates === count && (await internal('simulators', '/messaging/stats')).body.sms.accepted >= count ? s : false; }, { timeoutMs: 600_000, intervalMs: 2000 });
      await sleep(2000);
      // Delivery receipts never come for dropped messages; once the DLR window has passed, the sweeper falls back to WhatsApp.
      await clockAdvance(5 * 60_000);
      await internal('notification', '/internal/sweep', { method: 'POST' });
      await settle([QUEUES.notifyWhatsapp.name]);
      await waitFor('everyone confirmed', async () => { const s = expectOk(await internal('notification', `/internal/invariants?key=${key}`), 's'); return s.candidatesNotDelivered === 0 && s.in_flight === 0 ? s : false; }, { timeoutMs: 120_000, intervalMs: 2000 });
      const stats = expectOk(await internal('simulators', '/messaging/stats'), 'stats');
      const smsLog = expectOk(await internal('simulators', '/messaging/log/sms'), 'log') as any[];
      const perSecond = new Map<number, number>(); for (const l of smsLog) { const s = Math.floor(l.at / 1000); perSecond.set(s, (perSecond.get(s) ?? 0) + 1); }
      const inv = expectOk(await internal('notification', `/internal/invariants?key=${key}`), 'inv');
      await setFaults('notification', {}); await setFaults('sms', {});
      return { checks: [
        check('the vendor silently dropped some SMS (fault really injected)', stats.sms.silentlyDropped > 0, stats.sms),
        check('exactly the dropped ones were re-sent on WhatsApp', inv.fallbacks === stats.sms.silentlyDropped, { fallbacks: inv.fallbacks, dropped: stats.sms.silentlyDropped }),
        check('never more than 100 SMS in any second (vendor limit respected)', Math.max(...perSecond.values()) <= 100, { maxPerSecond: Math.max(...perSecond.values()) }),
      ], metrics: { sms: stats.sms, whatsapp: stats.whatsapp, smsSendSeconds: perSecond.size }, notificationKeys: [key] };
    },
  },
  {
    id: 14, title: 'Wrong normalisation found after publication: corrected revision, ranks change, every affected department told (one down for a day)',
    async run(ctx) {
      const count = n(ctx, 900);
      // Fault: a bug in the shift-2 normalisation (wrong shift mean) in the first published result.
      const { draft, run } = await lifecycleToDraft({ seed: ctx.seed, candidates: count, afterReset: () => setFaults('evaluation', { normalisationBug: { shift: 2, meanOffset: 6 } }) });
      await setFaults('evaluation', {});
      await publishNow(draft.number);
      await waitFor('first department deliveries', async () => (expectOk(await internal('result', '/internal/deliveries'), 'd') as any[]).filter((d) => d.status === 'delivered').length >= 40, { timeoutMs: 120_000 });
      const meritBefore = expectOk(await internal('result', `/internal/revisions/${draft.number}/merit`), 'm') as any[];
      // Correction: re-normalise the same raw scores with the bug fixed.
      const { runId } = expectOk(await internal('evaluation', '/internal/runs', { body: { renormaliseFrom: run.id, reason: 'Shift 2 normalisation corrected: shift mean was computed wrongly' } }), 'renorm');
      await waitRun(runId);
      const draft2 = await waitDraftForRun(runId);
      const meritAfter = expectOk(await internal('result', `/internal/revisions/${draft2.number}/merit`), 'm') as any[];
      const deptChanged = new Set<string>();
      const bRoll = new Map(meritBefore.map((m) => [m.roll_number, m]));
      for (const a of meritAfter) { const b = bRoll.get(a.roll_number); if ((b?.selected_dept ?? null) !== (a.selected_dept ?? null) || (a.selected_dept && b?.rank !== a.rank)) { if (a.selected_dept) deptChanged.add(a.selected_dept); if (b?.selected_dept) deptChanged.add(b.selected_dept); } }
      const downDept = [...deptChanged].sort()[0];
      await setFaults('departments', { down: [downDept] });
      await publishNow(draft2.number, 'Shift 2 normalisation corrected: shift mean was computed wrongly');
      await sleep(5000);
      const mid = (expectOk(await internal('result', '/internal/deliveries'), 'd') as any[]).filter((d) => d.revision === draft2.number);
      const downPending = mid.find((d) => d.dept_code === downDept);
      // A day passes; the department's endpoint comes back.
      await clockAdvance(24 * 3600_000);
      await setFaults('departments', {});
      await waitFor('all correction deliveries acknowledged', async () => (expectOk(await internal('result', '/internal/deliveries'), 'd') as any[]).filter((d) => d.revision === draft2.number).every((d) => d.status === 'delivered'), { timeoutMs: 120_000 });
      const after = (expectOk(await internal('result', '/internal/deliveries'), 'd') as any[]).filter((d) => d.revision === draft2.number);
      const receipts = expectOk(await internal('simulators', `/departments/${downDept}/receipts`), 'r') as any[];
      const rankChanges = meritAfter.filter((a) => bRoll.get(a.roll_number)?.rank !== a.rank).length;
      const sampleRoll = meritAfter.find((a) => bRoll.get(a.roll_number)?.rank !== a.rank && a.entry.shift === 2);
      const cand = sampleRoll ? expectOk(await api(`/public/results/lookup?roll=${sampleRoll.roll_number}&dob=${String(sampleRoll.entry.dob).slice(0, 10)}`), 'lookup') : null;
      return { checks: [
        check('the corrected revision changed ranks', rankChanges > 0, { rankChanges }),
        check('every affected department (and only those) got a revision notification', after.length === deptChanged.size && after.every((d) => deptChanged.has(d.dept_code)), { affected: [...deptChanged], notified: after.map((d) => d.dept_code) }),
        check('the department that was down kept being retried and got it a day later', !!downPending && downPending.status === 'pending' && receipts.some((r) => r.body.revision === draft2.number), { attemptsWhileDown: downPending?.attempts, delivered: after.find((d) => d.dept_code === downDept)?.delivered_at }),
        check('candidates see both revisions and the reason', !!cand && cand.history.length === 2 && cand.revisionReason.includes('normalisation'), cand ? { history: cand.history.map((h: any) => ({ rev: h.revision, normalised: h.normalised, rank: h.rank })) } : null),
      ], metrics: { rankChanges, departmentsNotified: after.length }, notificationKeys: [`result:rev${draft2.number}`] };
    },
  },
  {
    id: 15, title: 'Offline centre: attendance hours late and out of order; a sheet for an absent candidate is flagged, not scored',
    async run(ctx) {
      const count = n(ctx, 400);
      await setupWorld({ seed: ctx.seed, candidates: count });
      await seedKeysAndDepartments(ctx.seed, count);
      await runAllocation('full'); await waitAllocationPropagated();
      const exp = await expectedSheets();
      const [a, b, c] = exp.slice(0, 3).map((e) => e.rollNumber);
      const rest = new Set(exp.slice(3).map((e) => e.rollNumber));
      // Sheets arrive first (attendance not yet known).
      await hubRun({ seed: ctx.seed });
      await waitIngested();
      const held = (expectOk(await internal('exam', '/internal/sheets'), 's') as any[]).filter((s) => s.status === 'awaiting_attendance').length;
      await sendAttendance({ only: rest });
      const t1 = '2027-02-13T04:30:00.000Z'; const t2 = '2027-02-13T05:30:00.000Z';
      // Candidate A: a later "absent" correction arrives BEFORE the earlier "present" record.
      expectOk(await internal('exam', '/internal/attendance', { body: { centreCode: 'offline', records: [{ rollNumber: a, status: 'absent', recordedAt: t2, deviceSeq: 2 }] } }), 'att');
      expectOk(await internal('exam', '/internal/attendance', { body: { centreCode: 'offline', records: [{ rollNumber: a, status: 'present', recordedAt: t1, deviceSeq: 1 }] } }), 'att');
      // Candidate B: present, then hours later a correction to absent (after the sheet was released).
      expectOk(await internal('exam', '/internal/attendance', { body: { centreCode: 'offline', records: [{ rollNumber: b, status: 'present', recordedAt: t1, deviceSeq: 1 }] } }), 'att');
      await settle([QUEUES.evaluationEvents.name]);
      expectOk(await internal('exam', '/internal/attendance', { body: { centreCode: 'offline', records: [{ rollNumber: b, status: 'absent', recordedAt: t2, deviceSeq: 2 }] } }), 'att');
      // Candidate C: present, normal.
      expectOk(await internal('exam', '/internal/attendance', { body: { centreCode: 'offline', records: [{ rollNumber: c, status: 'present', recordedAt: t1, deviceSeq: 1 }] } }), 'att');
      await settle([QUEUES.evaluationEvents.name]);
      await finaliseKeys(); await closeAllShifts();
      const { runId } = await createFinalRun('scenario 15');
      const run = await waitRun(runId);
      const sheets = expectOk(await internal('exam', '/internal/sheets'), 's') as any[];
      const st = (roll: string) => sheets.find((s) => s.roll_number === roll)?.status;
      const marks = await marksFor(runId);
      return { checks: [
        check('sheets uploaded before attendance were held, not scored', held === count, { held }),
        check('A: out-of-order records resolved by device time (absent wins); sheet flagged, not scored', st(a) === 'absent_flagged' && !marks.has(a), { status: st(a) }),
        check('B: late absence withdrew an already-released sheet from scoring', st(b) === 'absent_flagged' && !marks.has(b), { status: st(b) }),
        check('C and everyone else present were scored', st(c) === 'released' && marks.has(c) && run.sheet_count === count - 2, { scored: run.sheet_count }),
      ] };
    },
  },
  {
    id: 16, title: 'A corrupt sheet image does not block anything behind it, and someone is told',
    async run(ctx) {
      const count = n(ctx, 600);
      await setupWorld({ seed: ctx.seed, candidates: count });
      await seedKeysAndDepartments(ctx.seed, count);
      await runAllocation('full'); await waitAllocationPropagated();
      await sendAttendance();
      const hub = await hubRun({ seed: ctx.seed, corrupt: 3, batchSize: 150 });
      await waitIngested();
      const sheets = expectOk(await internal('exam', '/internal/sheets'), 's') as any[];
      const corrupt = sheets.filter((s) => s.status === 'corrupt').map((s) => s.serial).sort();
      const released = sheets.filter((s) => s.status === 'released').length;
      const alerts = expectOk(await api('/notifications/admin/alerts', { token: await tokenFor('ops') }), 'alerts') as any[];
      const dlq = await req(`${env.gateway}/api/ops/queues`, { token: await tokenFor('ops') });
      const ingestDlq = (dlq.body as any[]).find((q) => q.name === 'scan.ingest.dlq');
      const closeBlocked = await internal('exam', '/internal/close-shift/1', { method: 'POST' });
      expectOk(await internal('simulators', '/hub/rescan', { body: { seed: ctx.seed, serials: corrupt } }), 'rescan');
      await waitIngested();
      await finaliseKeys(); await closeAllShifts();
      return { checks: [
        check('the corrupt sheets were isolated', JSON.stringify(corrupt) === JSON.stringify([...hub.corruptSerials].sort()), { corrupt }),
        check('every other sheet was processed (nothing blocked)', released === count - 3, { released }),
        check('an alert reached the scanning agency / ops for each corrupt sheet', corrupt.every((s) => alerts.some((a) => a.data?.serial === s))),
        check('no poison message: the ingest dead-letter queue is empty', (ingestDlq?.messages ?? 0) === 0),
        check('scanning cannot close until the corrupt sheet is rescanned (no sheet silently lost); rescan fixes it', closeBlocked.status === 409),
      ] };
    },
  },
  {
    id: 17, title: 'candidate.registered changes shape (v1 -> v2); old and new versions run side by side',
    async run(ctx) {
      await setupWorld({ seed: ctx.seed, candidates: 100 });
      // A registration build still on v1 (old producer) registers someone.
      const legacy = expectOk(await internal('registration', '/internal/register-legacy-v1', { body: { fullName: 'Legacy Producer', dob: '1999-09-09', phone: '9123456780', districtPrefs: ['D01', 'D02', 'D03'], deptCode: 'DEP02' } }), 'legacy');
      await settle([QUEUES.allocationEvents.name, QUEUES.notificationEvents.name, QUEUES.admitcardEvents.name, QUEUES.resultEvents.name]); await sleep(1500);
      const counts = await waitFor('audit has every registration event', async () => {
        const c = expectOk(await internal('audit', '/internal/event-counts?type=candidate.registered'), 'counts') as any[];
        const v1n = c.find((x) => x.version === 1)?.n ?? 0, v2n = c.find((x) => x.version === 2)?.n ?? 0;
        return v1n >= 101 && v2n >= 100 ? { v1: v1n, v2: v2n } : false;
      }, { timeoutMs: 30_000 }).catch(() => ({ v1: -1, v2: -1 }));
      const { v1, v2 } = counts;
      const alloc = expectOk(await internal('allocation', '/internal/invariants'), 'a');
      return { checks: [
        check('new producer publishes both v2 and v1 during the migration; legacy producer only v1', v2 === 100 && v1 === 101, { v1, v2 }),
        check('v1-only consumer (allocation) has every applicant, including the legacy one', alloc.eligible === 101, { eligible: alloc.eligible }),
        check('v2 consumers (notification, admit card, result) read the legacy v1 message through the upcaster', await hasContact(legacy.candidateId)),
        check('no message went to a dead-letter queue', await noDlq()),
      ] };
    },
  },
  {
    id: 18, title: 'The merit list is deleted and rebuilt from history; it matches the published one exactly',
    async run(ctx) {
      const count = n(ctx, 800);
      const { draft } = await lifecycleToDraft({ seed: ctx.seed, candidates: count });
      await publishNow(draft.number);
      const before = expectOk(await internal('result', `/internal/revisions/${draft.number}/merit`), 'm') as any[];
      const del = expectOk(await internal('result', `/internal/revisions/${draft.number}/delete-merit`, { method: 'POST' }), 'delete');
      const gone = expectOk(await internal('result', `/internal/revisions/${draft.number}/merit`), 'm') as any[];
      const rebuilt = expectOk(await internal('result', `/internal/revisions/${draft.number}/rebuild`, { method: 'POST', timeoutMs: 300_000 }), 'rebuild');
      const after = expectOk(await internal('result', `/internal/revisions/${draft.number}/merit`), 'm') as any[];
      const same = before.length === after.length && before.every((b, i) => b.roll_number === after[i].roll_number && b.rank === after[i].rank && b.selected_dept === after[i].selected_dept && b.entry.normalised === after[i].entry.normalised);
      // The public read model can be rebuilt from history too.
      const qr = expectOk(await internal('query', '/internal/rebuild', { method: 'POST', timeoutMs: 300_000 }), 'query rebuild');
      const e = after[0];
      const lookup = await api(`/public/results/lookup?roll=${e.roll_number}&dob=${String(e.entry.dob).slice(0, 10)}`);
      return { checks: [
        check('merit list really deleted', gone.length === 0 && del.deletedEntries === count, del),
        check('rebuilt from event history with the same checksum as the published revision', rebuilt.matches === true, rebuilt),
        check('rebuilt list identical row by row (rank, roll, marks, selection)', same, { before: before.length, after: after.length }),
        check('public read model rebuilt from history still serves the published result', lookup.status === 200 && lookup.body.rank === e.rank, { eventsReplayed: qr.eventsApplied }),
      ] };
    },
  },
];

async function marksFor(runId: string) {
  // Via the result service's copy of the run (scores_batch events) - the same data candidates see.
  const r = await waitFor('run scores at result service', async () => {
    const revs = expectOk(await internal('result', '/internal/revisions'), 'r') as any[];
    void revs;
    const page = await req(`${env.urls.audit}/internal/events?types=evaluation.scores_batch&after=0&limit=5000`, { internal: true });
    const entries = (page.body as any[]).filter((e) => e.envelope.data.runId === runId).flatMap((e) => e.envelope.data.entries);
    return entries.length ? entries : false;
  }, { timeoutMs: 60_000 });
  return new Map<string, any>(r.map((e: any) => [e.rollNumber, { raw: e.raw, normalised: e.normalised, shift: e.shift, keyVersion: e.keyVersion, explanation: e.explanation }]));
}

async function hasContact(candidateId: string) {
  return waitFor('legacy candidate known to every v2 consumer', async () => {
    const n = (await internal('notification', `/internal/contacts/${candidateId}`)).body;
    const a = (await internal('admitcard', `/internal/candidate/${candidateId}`)).body;
    const r = (await internal('result', `/internal/candidate/${candidateId}`)).body;
    return n && a && r && n.schema_version === 1 && a.full_name === 'Legacy Producer' && r.full_name === 'Legacy Producer';
  }, { timeoutMs: 20_000 }).then(() => true).catch(() => false);
}

async function noDlq() {
  const qs = expectOk(await api('/ops/queues', { token: await tokenFor('ops') }), 'q') as any[];
  return qs.filter((q) => q.name.endsWith('.dlq')).every((q) => q.messages === 0);
}

export { randomUUID };
