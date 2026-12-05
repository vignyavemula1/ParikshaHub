import type pg from 'pg';
import type { Applicant, Assignment, Slot } from './allocator.ts';
import { makeEnvelope, routingKeyOf } from '../../common/events.ts';
import { stageMany } from '../../common/outbox.ts';
import { EXAM } from '../../common/domain.ts';

type Exec = pg.PoolClient | pg.Pool;

export async function loadSlots(c: Exec): Promise<Slot[]> {
  const r = await c.query('select * from centre_shifts order by id');
  return r.rows.map((x) => ({ id: x.id, centreCode: x.centre_code, district: x.district, shift: x.shift, capacity: x.capacity, groundFloor: x.ground_floor, scribeSlots: x.scribe_slots, cancelled: x.cancelled }));
}

export async function loadApplicants(c: Exec): Promise<(Applicant & { rollNumber: string })[]> {
  const r = await c.query('select * from applicants where registered and fee_settled order by applied_at, candidate_id');
  return r.rows.map((x) => ({ candidateId: x.candidate_id, rollNumber: x.roll_number, appliedAt: new Date(x.applied_at).getTime(), prefs: x.prefs, needsGroundFloor: x.needs_ground_floor, needsScribe: x.needs_scribe }));
}

export async function loadCurrent(c: Exec): Promise<(Assignment & { version: number })[]> {
  const r = await c.query('select * from allocations');
  return r.rows.map((x) => ({ candidateId: x.candidate_id, slotId: x.centre_shift_id, seatNo: x.seat_no, groundFloor: x.ground_floor, scribe: x.scribe, outsidePreference: x.outside_preference, version: x.version }));
}

/**
 * Write the changed assignments and stage one seat_assigned event per changed
 * candidate, in the caller's transaction. Rows that did not change are not touched
 * (so a re-run on the same data emits nothing).
 */
export async function applyChanges(c: pg.PoolClient, runId: string, reason: string, changed: Assignment[], prevVersion: Map<string, number>, rolls: Map<string, string>) {
  if (!changed.length) return;
  const ids = changed.map((a) => a.candidateId);
  // Delete first so seat swaps between changed candidates never trip the unique (slot, seat) constraint.
  await c.query('delete from allocations where candidate_id = any($1::uuid[])', [ids]);
  const centres = new Map((await c.query('select code, name, district from centres')).rows.map((r: any) => [r.code, r]));
  const chunk = 5000;
  for (let i = 0; i < changed.length; i += chunk) {
    const part = changed.slice(i, i + chunk);
    await c.query(
      `insert into allocations (candidate_id, centre_shift_id, seat_no, ground_floor, scribe, outside_preference, version, run_id, reason)
       select * from unnest($1::uuid[], $2::text[], $3::int[], $4::bool[], $5::bool[], $6::bool[], $7::int[], $8::uuid[], $9::text[])`,
      [part.map((a) => a.candidateId), part.map((a) => a.slotId), part.map((a) => a.seatNo), part.map((a) => a.groundFloor), part.map((a) => a.scribe),
        part.map((a) => a.outsidePreference), part.map((a) => (prevVersion.get(a.candidateId) ?? 0) + 1), part.map(() => runId), part.map(() => reason)]);
  }
  const rows = changed.map((a) => {
    const [centreCode, shiftStr] = a.slotId.split(':');
    const shift = Number(shiftStr); const centre = centres.get(centreCode) as any;
    const env = makeEnvelope('allocation.seat_assigned', 1, {
      candidateId: a.candidateId, rollNumber: rolls.get(a.candidateId), centreCode, centreName: centre?.name, district: centre?.district,
      shift, seatNo: a.seatNo, groundFloor: a.groundFloor, scribe: a.scribe, outsidePreference: a.outsidePreference,
      examAt: EXAM.shiftDates[shift], version: (prevVersion.get(a.candidateId) ?? 0) + 1, reason, runId,
    }, { key: a.candidateId });
    return { exchange: 'events' as const, routingKey: routingKeyOf('allocation.seat_assigned', 1), env };
  });
  await stageMany(c, rows);
}
