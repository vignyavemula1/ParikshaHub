import { createHash } from 'node:crypto';

// Deterministic seat allocation (pure function: same input -> same output).
//
// Rules derived from the brief:
//  1. Applicants are processed in application-time order (ties by candidate ID).
//  2. Each applicant gets their first preferred district that has a free seat,
//     then the second, then the third.
//  3. Accessibility needs must always be met: candidates who need a ground-floor
//     seat (and a scribe slot, if needed) are placed first, only on ground-floor
//     seats. They are never placed on an upper floor; if nothing fits they stay
//     unallocated and are reported (an operator must add capacity).
//  4. Inside a district, the centre-shift with the most free seats is chosen
//     (ties by ID) so load is spread evenly instead of filling one centre at a time.
//  5. If all three preferred districts are full, the applicant is placed in the
//     emptiest centre-shift anywhere and flagged outsidePreference (so nobody is
//     left without a seat while seats exist).
//  6. Seat numbers are the lowest free number in the allowed range. Seats
//     1..groundFloor are ground-floor seats.

export interface Slot { id: string; centreCode: string; district: string; shift: number; capacity: number; groundFloor: number; scribeSlots: number; cancelled: boolean }
export interface Applicant { candidateId: string; appliedAt: number; prefs: string[]; needsGroundFloor: boolean; needsScribe: boolean }
export interface Assignment { candidateId: string; slotId: string; seatNo: number; groundFloor: boolean; scribe: boolean; outsidePreference: boolean }
export interface AllocationResult { assignments: Assignment[]; unallocated: { candidateId: string; reason: string }[]; inputHash: string; outputHash: string }

class SlotState {
  freeGround: number[]; freeUpper: number[]; scribeUsed = 0;
  constructor(public slot: Slot, occupied: Set<number>) {
    this.freeGround = []; this.freeUpper = [];
    for (let s = slot.capacity; s >= 1; s--) {
      if (occupied.has(s)) continue;
      (s <= slot.groundFloor ? this.freeGround : this.freeUpper).push(s); // stored descending: pop() gives the lowest
    }
  }
  get free() { return this.freeGround.length + this.freeUpper.length; }
  canTake(a: Applicant) {
    if (this.slot.cancelled) return false;
    if (a.needsGroundFloor || a.needsScribe) return this.freeGround.length > 0 && (!a.needsScribe || this.scribeUsed < this.slot.scribeSlots);
    return this.free > 0;
  }
  score(a: Applicant) { return a.needsGroundFloor || a.needsScribe ? this.freeGround.length : this.free; }
  take(a: Applicant): { seatNo: number; groundFloor: boolean } {
    if (a.needsGroundFloor || a.needsScribe) { if (a.needsScribe) this.scribeUsed++; return { seatNo: this.freeGround.pop()!, groundFloor: true }; }
    // General candidates use upper-floor seats first, keeping ground-floor seats for later accessibility needs.
    if (this.freeUpper.length) return { seatNo: this.freeUpper.pop()!, groundFloor: false };
    return { seatNo: this.freeGround.pop()!, groundFloor: true };
  }
}

const byTime = (a: Applicant, b: Applicant) => a.appliedAt - b.appliedAt || (a.candidateId < b.candidateId ? -1 : a.candidateId > b.candidateId ? 1 : 0);

function place(order: Applicant[], states: Map<string, SlotState>, byDistrict: Map<string, SlotState[]>, all: SlotState[]) {
  const assignments: Assignment[] = []; const unallocated: { candidateId: string; reason: string }[] = [];
  const pick = (cands: SlotState[] | undefined, a: Applicant) => {
    let best: SlotState | undefined;
    for (const s of cands ?? []) {
      if (!s.canTake(a)) continue;
      if (!best || s.score(a) > best.score(a) || (s.score(a) === best.score(a) && s.slot.id < best.slot.id)) best = s;
    }
    return best;
  };
  for (const a of order) {
    let chosen: SlotState | undefined; let outside = false;
    for (const d of a.prefs) { chosen = pick(byDistrict.get(d), a); if (chosen) break; }
    if (!chosen) { chosen = pick(all, a); outside = !!chosen; }
    if (!chosen) {
      unallocated.push({ candidateId: a.candidateId, reason: a.needsGroundFloor || a.needsScribe ? 'no ground-floor/scribe seat left anywhere' : 'no seat left anywhere' });
      continue;
    }
    const seat = chosen.take(a);
    assignments.push({ candidateId: a.candidateId, slotId: chosen.slot.id, seatNo: seat.seatNo, groundFloor: seat.groundFloor, scribe: a.needsScribe, outsidePreference: outside });
  }
  void states;
  return { assignments, unallocated };
}

function index(slots: Slot[], occupied: Map<string, Set<number>>, scribeUsed: Map<string, number> = new Map()) {
  const sorted = [...slots].sort((x, y) => (x.id < y.id ? -1 : 1));
  const states = new Map<string, SlotState>(); const byDistrict = new Map<string, SlotState[]>();
  for (const s of sorted) {
    const st = new SlotState(s, occupied.get(s.id) ?? new Set());
    st.scribeUsed = scribeUsed.get(s.id) ?? 0;
    states.set(s.id, st);
    const list = byDistrict.get(s.district) ?? []; list.push(st); byDistrict.set(s.district, list);
  }
  return { states, byDistrict, all: [...states.values()] };
}

export function hashInput(applicants: Applicant[], slots: Slot[]) {
  const h = createHash('sha256');
  for (const a of [...applicants].sort(byTime)) h.update(`${a.candidateId}|${a.appliedAt}|${a.prefs.join(',')}|${+a.needsGroundFloor}|${+a.needsScribe}\n`);
  for (const s of [...slots].sort((x, y) => (x.id < y.id ? -1 : 1))) h.update(`${s.id}|${s.district}|${s.capacity}|${s.groundFloor}|${s.scribeSlots}|${+s.cancelled}\n`);
  return h.digest('hex');
}

export function hashAssignments(assignments: Assignment[]) {
  const h = createHash('sha256');
  for (const a of [...assignments].sort((x, y) => (x.candidateId < y.candidateId ? -1 : 1))) h.update(`${a.candidateId}|${a.slotId}|${a.seatNo}\n`);
  return h.digest('hex');
}

/** Full allocation from scratch. */
export function allocate(applicants: Applicant[], slots: Slot[]): AllocationResult {
  const { states, byDistrict, all } = index(slots, new Map());
  const access = applicants.filter((a) => a.needsGroundFloor || a.needsScribe).sort(byTime);
  const general = applicants.filter((a) => !(a.needsGroundFloor || a.needsScribe)).sort(byTime);
  const r1 = place(access, states, byDistrict, all);
  const r2 = place(general, states, byDistrict, all);
  const assignments = [...r1.assignments, ...r2.assignments];
  return { assignments, unallocated: [...r1.unallocated, ...r2.unallocated], inputHash: hashInput(applicants, slots), outputHash: hashAssignments(assignments) };
}

/**
 * Place only `toPlace` applicants into the seats left free by `current`, leaving
 * every other existing assignment untouched. Used for centre cancellation and for
 * late (incremental) applicants after admit cards have been issued.
 */
export function placeIncrementally(current: Assignment[], toPlace: Applicant[], slots: Slot[]): { assignments: Assignment[]; unallocated: { candidateId: string; reason: string }[] } {
  const moving = new Set(toPlace.map((a) => a.candidateId));
  const occupied = new Map<string, Set<number>>(); const scribe = new Map<string, number>();
  for (const a of current) {
    if (moving.has(a.candidateId)) continue;
    const set = occupied.get(a.slotId) ?? new Set(); set.add(a.seatNo); occupied.set(a.slotId, set);
    if (a.scribe) scribe.set(a.slotId, (scribe.get(a.slotId) ?? 0) + 1);
  }
  const { states, byDistrict, all } = index(slots, occupied, scribe);
  const access = toPlace.filter((a) => a.needsGroundFloor || a.needsScribe).sort(byTime);
  const general = toPlace.filter((a) => !(a.needsGroundFloor || a.needsScribe)).sort(byTime);
  const r1 = place(access, states, byDistrict, all);
  const r2 = place(general, states, byDistrict, all);
  return { assignments: [...r1.assignments, ...r2.assignments], unallocated: [...r1.unallocated, ...r2.unallocated] };
}

/** Independent checker used by tests and the runner: returns a list of violations. */
export function checkAllocation(assignments: Assignment[], slots: Slot[], applicants: Applicant[]): string[] {
  const v: string[] = [];
  const slotById = new Map(slots.map((s) => [s.id, s]));
  const appById = new Map(applicants.map((a) => [a.candidateId, a]));
  const seen = new Set<string>(); const seats = new Set<string>(); const count = new Map<string, number>(); const scribes = new Map<string, number>();
  for (const a of assignments) {
    const s = slotById.get(a.slotId);
    if (!s) { v.push(`${a.candidateId}: unknown slot ${a.slotId}`); continue; }
    if (s.cancelled) v.push(`${a.candidateId}: seated in cancelled ${a.slotId}`);
    if (seen.has(a.candidateId)) v.push(`${a.candidateId}: more than one seat`); seen.add(a.candidateId);
    const k = `${a.slotId}#${a.seatNo}`; if (seats.has(k)) v.push(`seat ${k} given twice`); seats.add(k);
    if (a.seatNo < 1 || a.seatNo > s.capacity) v.push(`${a.candidateId}: seat ${a.seatNo} beyond capacity ${s.capacity}`);
    count.set(a.slotId, (count.get(a.slotId) ?? 0) + 1);
    const app = appById.get(a.candidateId);
    if (app && (app.needsGroundFloor || app.needsScribe) && a.seatNo > s.groundFloor) v.push(`${a.candidateId}: accessibility need not met (seat ${a.seatNo} > ground ${s.groundFloor})`);
    if (app?.needsScribe) scribes.set(a.slotId, (scribes.get(a.slotId) ?? 0) + 1);
  }
  for (const [id, n] of count) if (n > slotById.get(id)!.capacity) v.push(`${id}: ${n} candidates > capacity ${slotById.get(id)!.capacity}`);
  for (const [id, n] of scribes) if (n > slotById.get(id)!.scribeSlots) v.push(`${id}: ${n} scribe candidates > ${slotById.get(id)!.scribeSlots} scribe slots`);
  return v;
}
