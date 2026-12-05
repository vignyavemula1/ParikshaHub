import type pg from 'pg';
import { emitEvent } from '../../common/outbox.ts';
import { clock } from '../../common/clock.ts';

type Exec = pg.PoolClient;

/**
 * Decide what happens to a sheet whose roll number, shift and answers are known.
 * Called after OMR reading, after a human review, and whenever attendance for the
 * roll changes (attendance may arrive hours late and out of order: scenario 15).
 *
 *  - unknown roll / wrong shift for that roll      -> mismatch_flagged (human review)
 *  - another sheet already counts for this roll    -> duplicate_conflict (human review)
 *  - attendance unknown                            -> awaiting_attendance (held, not scored)
 *  - attendance says absent                        -> absent_flagged (flagged, never scored)
 *  - attendance says present                       -> released to evaluation (scan.sheet_ready)
 *  - a released sheet whose candidate is later marked absent -> withdrawn (scan.sheet_withdrawn)
 */
export async function classify(c: Exec, serial: string) {
  const s = (await c.query('select * from sheets where serial = $1 for update', [serial])).rows[0];
  if (!s || !s.roll_number) return;
  const exp = (await c.query('select * from expected where roll_number = $1', [s.roll_number])).rows[0];
  if (!['read', 'awaiting_attendance', 'absent_flagged', 'released'].includes(s.status)) return;
  if (!exp) return flag(c, s, 'mismatch_flagged', 'roll number not expected at any centre');
  if (exp.shift !== s.shift) return flag(c, s, 'mismatch_flagged', `sheet marked shift ${s.shift}, candidate allocated to shift ${exp.shift}`);
  const other = await c.query(`select serial from sheets where roll_number = $1 and serial <> $2 and status in ('released','awaiting_attendance','absent_flagged')`, [s.roll_number, serial]);
  if (other.rowCount && s.status === 'read') return flag(c, s, 'duplicate_conflict', `another sheet (${other.rows[0].serial}) already exists for this roll`);
  const att = (await c.query('select status from attendance where roll_number = $1', [s.roll_number])).rows[0];
  const now = clock.now();
  if (!att) {
    if (s.status !== 'awaiting_attendance') await c.query("update sheets set status = 'awaiting_attendance' where serial = $1", [serial]);
    return;
  }
  if (att.status === 'absent') {
    if (s.status === 'released') {
      await c.query("update sheets set status = 'absent_flagged', flag_reason = $2 where serial = $1", [serial, 'candidate marked absent after the sheet was released; withdrawn from scoring']);
      await emitEvent(c, 'scan.sheet_withdrawn', 1, { serial, candidateId: exp.candidate_id, rollNumber: s.roll_number, shift: s.shift, reason: 'marked_absent' }, { key: serial });
    } else if (s.status !== 'absent_flagged') {
      await c.query("update sheets set status = 'absent_flagged', flag_reason = $2 where serial = $1", [serial, 'sheet uploaded for a candidate marked absent']);
      await emitEvent(c, 'scan.sheet_flagged', 1, { serial, rollNumber: s.roll_number, reason: 'absent_with_sheet' }, { key: serial });
    }
    return;
  }
  if (s.status === 'released') return;
  await c.query("update sheets set status = 'released', released_at = $2, flag_reason = null where serial = $1", [serial, now]);
  await emitEvent(c, 'scan.sheet_ready', 1, {
    serial, candidateId: exp.candidate_id, rollNumber: s.roll_number, shift: s.shift, responses: s.responses, imageKey: s.object_key, imageSha256: s.sha256, source: s.source,
  }, { key: serial });
  // A sheet released into an already-closed shift reopens it: results must wait for it.
  const closed = await c.query('update shift_closures set open = true where shift = $1 and not open returning shift', [s.shift]);
  if (closed.rowCount) await emitEvent(c, 'scan.scanning_reopened', 1, { shift: s.shift, serial }, { key: `shift-${s.shift}` });
}

async function flag(c: Exec, s: any, status: string, reason: string) {
  await c.query('update sheets set status = $2, flag_reason = $3 where serial = $1', [s.serial, status, reason]);
  await c.query(`insert into reviews (serial, reason, status) values ($1,$2,'open') on conflict (serial) do update set reason = excluded.reason, status = 'open'`, [s.serial, reason]);
}
