// Invariants 2 and 3 under RANDOM SEQUENCES OF ACTIONS (not hand-picked cases):
// fast-check generates sequences of {full allocation, late applicants, centre
// cancellation, re-run} over random worlds; after every action we check capacity,
// accessibility, one-seat-per-candidate and determinism.
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { allocate, placeIncrementally, checkAllocation, type Slot, type Applicant, type Assignment } from '../../src/services/allocation/allocator.ts';

const districts = ['D01', 'D02', 'D03', 'D04', 'D05'];
const slotArb = fc.record({ capacity: fc.integer({ min: 1, max: 12 }), groundFrac: fc.double({ min: 0, max: 1, noNaN: true }), scribe: fc.integer({ min: 0, max: 2 }), district: fc.constantFrom(...districts) });
const appArb = fc.record({ prefs: fc.shuffledSubarray(districts, { minLength: 3, maxLength: 3 }), ground: fc.boolean(), scribe: fc.boolean(), t: fc.integer({ min: 0, max: 1000 }) });
type Action = { kind: 'full' } | { kind: 'late'; count: number } | { kind: 'cancel'; pick: number } | { kind: 'rerun' };
const actionArb: fc.Arbitrary<Action> = fc.oneof(
  fc.constant({ kind: 'full' as const }), fc.record({ kind: fc.constant('late' as const), count: fc.integer({ min: 1, max: 15 }) }),
  fc.record({ kind: fc.constant('cancel' as const), pick: fc.nat() }), fc.constant({ kind: 'rerun' as const }));

describe('property: allocation invariants hold under random action sequences', () => {
  it('capacity, accessibility, one seat each, determinism', () => {
    fc.assert(fc.property(fc.array(slotArb, { minLength: 3, maxLength: 12 }), fc.array(appArb, { minLength: 1, maxLength: 80 }), fc.array(actionArb, { minLength: 1, maxLength: 8 }), (rawSlots, rawApps, actions) => {
      let slots: Slot[] = rawSlots.map((s, i) => ({ id: `C${i}:1`, centreCode: `C${i}`, district: s.district, shift: 1, capacity: s.capacity, groundFloor: Math.round(s.capacity * s.groundFrac), scribeSlots: s.scribe, cancelled: false }));
      const all: Applicant[] = rawApps.map((a, i) => ({ candidateId: `a${String(i).padStart(3, '0')}`, appliedAt: a.t, prefs: a.prefs, needsGroundFloor: a.ground || a.scribe, needsScribe: a.scribe }));
      let known = all.slice(0, Math.ceil(all.length / 2));
      let current: Assignment[] = [];
      for (const act of actions) {
        if (act.kind === 'full' || act.kind === 'rerun') {
          const r = allocate(known, slots);
          if (act.kind === 'rerun') expect(allocate([...known].reverse(), slots).outputHash).toBe(r.outputHash);
          current = r.assignments;
        } else if (act.kind === 'late') {
          const newcomers = all.slice(known.length, known.length + act.count);
          known = [...known, ...newcomers];
          const r = placeIncrementally(current, newcomers.filter((a) => !current.some((c) => c.candidateId === a.candidateId)), slots);
          current = [...current, ...r.assignments];
        } else {
          const open = slots.filter((s) => !s.cancelled); if (!open.length) continue;
          const victim = open[act.pick % open.length].id;
          slots = slots.map((s) => (s.id === victim ? { ...s, cancelled: true } : s));
          const moving = current.filter((a) => a.slotId === victim).map((a) => a.candidateId);
          const keep = current.filter((a) => a.slotId !== victim);
          const r = placeIncrementally(current, known.filter((a) => moving.includes(a.candidateId)), slots);
          const before = new Map(keep.map((a) => [a.candidateId, a]));
          current = [...keep, ...r.assignments];
          for (const a of current) if (before.has(a.candidateId)) expect(before.get(a.candidateId)).toEqual(a); // nobody else moved
        }
        expect(checkAllocation(current, slots, known)).toEqual([]);
      }
    }), { numRuns: 400, seed: 42 });
  });
});
