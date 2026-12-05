import { describe, it, expect } from 'vitest';
import { allocate, placeIncrementally, checkAllocation, type Slot, type Applicant } from '../../src/services/allocation/allocator.ts';
import { generateCandidates, generateCentres } from '../../src/common/domain.ts';

function world(seed: number, n: number, perDistrict: number, scale: number) {
  const centres = generateCentres(seed, perDistrict, scale);
  const slots: Slot[] = centres.flatMap((c) => [1, 2, 3].map((s) => ({ id: `${c.code}:${s}`, centreCode: c.code, district: c.district, shift: s, capacity: c.capacity, groundFloor: c.groundFloor, scribeSlots: c.scribeSlots, cancelled: false })));
  const apps: Applicant[] = generateCandidates(seed, n, { accessibilityRate: 0.03 }).map((g) => ({ candidateId: `c${String(g.index).padStart(7, '0')}`, appliedAt: g.appliedAtOffsetSec * 1000, prefs: g.districtPrefs, needsGroundFloor: g.needsGroundFloor, needsScribe: g.needsScribe }));
  return { slots, apps };
}

describe('allocation', () => {
  it('9 lakh applicants, 450 centres: nobody over capacity, all accessibility needs met, everyone seated, identical on re-run', () => {
    const { slots, apps } = world(7, 900_000, 15, 1);
    const t0 = Date.now();
    const r = allocate(apps, slots);
    const ms = Date.now() - t0;
    expect(r.unallocated).toHaveLength(0);
    expect(r.assignments).toHaveLength(900_000);
    expect(checkAllocation(r.assignments, slots, apps)).toEqual([]);
    expect(allocate([...apps].reverse(), slots).outputHash).toBe(r.outputHash); // input order does not matter
    console.log(`allocated 900000 in ${ms} ms; ${r.assignments.filter((a) => a.outsidePreference).length} outside preferences`);
  }, 120_000);

  it('earlier applicants get their first preference before later ones', () => {
    const slots: Slot[] = [{ id: 'X:1', centreCode: 'X', district: 'D01', shift: 1, capacity: 1, groundFloor: 1, scribeSlots: 1, cancelled: false }, { id: 'Y:1', centreCode: 'Y', district: 'D02', shift: 1, capacity: 1, groundFloor: 1, scribeSlots: 1, cancelled: false }];
    const apps: Applicant[] = [{ candidateId: 'late', appliedAt: 2, prefs: ['D01', 'D02', 'D03'], needsGroundFloor: false, needsScribe: false }, { candidateId: 'early', appliedAt: 1, prefs: ['D01', 'D02', 'D03'], needsGroundFloor: false, needsScribe: false }];
    const r = allocate(apps, slots);
    expect(r.assignments.find((a) => a.candidateId === 'early')!.slotId).toBe('X:1');
    expect(r.assignments.find((a) => a.candidateId === 'late')!.slotId).toBe('Y:1');
  });

  it('never seats an accessibility candidate above the ground floor, even if that leaves them unallocated', () => {
    const slots: Slot[] = [{ id: 'X:1', centreCode: 'X', district: 'D01', shift: 1, capacity: 5, groundFloor: 1, scribeSlots: 0, cancelled: false }];
    const apps: Applicant[] = ['a', 'b'].map((id, i) => ({ candidateId: id, appliedAt: i, prefs: ['D01', 'D02', 'D03'], needsGroundFloor: true, needsScribe: false }));
    const r = allocate(apps, slots);
    expect(r.assignments).toHaveLength(1);
    expect(r.unallocated[0].candidateId).toBe('b');
    expect(checkAllocation(r.assignments, slots, apps)).toEqual([]);
  });

  it('centre cancellation moves only that centre\'s candidates', () => {
    const { slots, apps } = world(3, 3000, 2, 0.05);
    const r = allocate(apps, slots);
    const centre = r.assignments[0].slotId.split(':')[0];
    const cancelled = slots.map((s) => (s.centreCode === centre ? { ...s, cancelled: true } : s));
    const moving = new Set(r.assignments.filter((a) => a.slotId.startsWith(centre + ':')).map((a) => a.candidateId));
    const inc = placeIncrementally(r.assignments, apps.filter((a) => moving.has(a.candidateId)), cancelled);
    const next = [...r.assignments.filter((a) => !moving.has(a.candidateId)), ...inc.assignments];
    expect(inc.unallocated).toHaveLength(0);
    expect(checkAllocation(next, cancelled, apps)).toEqual([]);
  });
});
