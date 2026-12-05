// Invariant 4 under random sequences of actions against the LIVE scanning API:
// random batches, partial uploads, repeated uploads, early "complete" calls, resumes,
// whole batches uploaded twice. Afterwards: every sheet stored exactly once, ingested
// once, and (after closing) scored exactly once.
import { describe, it, expect, beforeAll } from 'vitest';
import fc from 'fast-check';
import { api, internal, expectOk, tokenFor, req, env } from '../../src/runner/client.ts';
import { setupWorld, runAllocation, waitAllocationPropagated, sendAttendance, expectedSheets, seedKeysAndDepartments, waitIngested, closeAllShifts, finaliseKeys, createFinalRun, waitRun } from '../../src/runner/world.ts';
import { drawSheet, simulateResponses } from '../../src/common/omr.ts';
import { generateKey } from '../../src/common/domain.ts';
import { sha256 } from '../../src/common/png.ts';

const SEED = 99;
let rolls: { rollNumber: string; shift: number }[] = [];
const images = new Map<string, Buffer>();
let batchCounter = 0;
const uploaded = new Set<string>();

async function put(hub: string, batch: string, serial: string) {
  const png = images.get(serial)!;
  return req(`${env.gateway}/api/exam/scan/batches/${hub}/${batch}/sheets/${serial}`, { method: 'PUT', raw: png, contentType: 'image/png', token: await tokenFor('scanning_agency') });
}

describe('property: no sheet lost or scored twice under random upload sequences', () => {
  beforeAll(async () => {
    process.env.RUNNER_QUIET = '1';
    await setupWorld({ seed: SEED, candidates: 150, withPhotos: false });
    await seedKeysAndDepartments(SEED, 150);
    await runAllocation('full'); await waitAllocationPropagated(); await sendAttendance();
    rolls = await expectedSheets();
    for (const r of rolls) images.set(`SH${r.rollNumber}`, drawSheet({ rollNumber: r.rollNumber, shift: r.shift, responses: simulateResponses(SEED, r.rollNumber, generateKey(SEED, r.shift)) }));
  });

  it('random batches / partial uploads / duplicates / resumes', async () => {
    const token = await tokenFor('scanning_agency');
    await fc.assert(fc.asyncProperty(fc.uniqueArray(fc.nat({ max: 149 }), { minLength: 1, maxLength: 25 }), fc.double({ min: 0, max: 1, noNaN: true }), fc.boolean(), fc.boolean(), async (idx, cut, dupBatch, earlyComplete) => {
      const serials = idx.map((i) => `SH${rolls[i].rollNumber}`);
      const batch = `PROP-${batchCounter++}`;
      const manifest = serials.map((s) => ({ serial: s, sha256: sha256(images.get(s)!) }));
      expectOk(await api('/exam/scan/batches', { body: { hubId: 'HUBP', batchId: batch, sheets: manifest }, token }), 'create');
      const first = serials.slice(0, Math.floor(serials.length * cut));
      for (const s of first) expect((await put('HUBP', batch, s)).status).toBeLessThan(300);
      if (earlyComplete && first.length < serials.length) expect((await api(`/exam/scan/batches/HUBP/${batch}/complete`, { method: 'POST', token })).status).toBe(409);
      const st = expectOk(await api(`/exam/scan/batches/HUBP/${batch}`, { token }), 'status');
      for (const s of st.missing) await put('HUBP', batch, s);                 // resume
      expectOk(await api(`/exam/scan/batches/HUBP/${batch}/complete`, { method: 'POST', token }), 'complete');
      if (dupBatch) { for (const s of serials) await put('HUBP', batch, s); expectOk(await api(`/exam/scan/batches/HUBP/${batch}/complete`, { method: 'POST', token }), 'complete again'); }
      serials.forEach((s) => uploaded.add(s));
      const sheets = expectOk(await internal('exam', '/internal/sheets'), 'sheets') as any[];
      expect(new Set(sheets.map((x) => x.serial)).size).toBe(sheets.length);  // never a second copy
      expect(sheets.length).toBe(uploaded.size);                               // nothing lost
    }), { numRuns: Number(process.env.PROPERTY_RUNS ?? 25), seed: 777 });

    // Upload whatever was never touched, then close and score: every sheet exactly once.
    const rest = rolls.map((r) => `SH${r.rollNumber}`).filter((s) => !uploaded.has(s));
    if (rest.length) {
      const b = `PROP-REST`;
      expectOk(await api('/exam/scan/batches', { body: { hubId: 'HUBP', batchId: b, sheets: rest.map((s) => ({ serial: s, sha256: sha256(images.get(s)!) })) }, token }), 'create rest');
      for (const s of rest) await put('HUBP', b, s);
      expectOk(await api(`/exam/scan/batches/HUBP/${b}/complete`, { method: 'POST', token }), 'complete rest');
    }
    await waitIngested();
    await finaliseKeys(); await closeAllShifts();
    const { runId } = await createFinalRun('property test');
    await waitRun(runId);
    const ev = expectOk(await internal('evaluation', `/internal/invariants?runId=${runId}`), 'ev');
    expect(ev.scores).toBe(rolls.length);
    expect(ev.duplicateScores).toBe(0);
  });
});
