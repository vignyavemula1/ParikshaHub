import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import { makeEnvelope, routingKeyOf } from '../../common/events.ts';
import { emitEvent, enqueueJob, stageMany } from '../../common/outbox.ts';
import { QUEUES } from '../../common/topology.ts';
import { clock } from '../../common/clock.ts';

export const PRIORITY = { bulk: 1, newSeat: 5, reissue: 9 } as const;

type Exec = pg.PoolClient;

/** Snapshot of everything printed on the card, frozen at queue time. */
async function snapshotFor(c: Exec, candidateId: string) {
  const r = await c.query(`select p.*, s.centre_code, s.centre_name, s.district, s.shift, s.seat_no, s.ground_floor, s.scribe, s.exam_at, s.alloc_version
     from candidate_proj p join seat_proj s using (candidate_id) where p.candidate_id = $1`, [candidateId]);
  if (!r.rowCount) return null;
  const x = r.rows[0];
  return { rollNumber: x.roll_number, fullName: x.full_name, dob: x.dob, photoKey: x.photo_key, photoVersion: x.photo_version, centreCode: x.centre_code,
    centreName: x.centre_name, district: x.district, shift: x.shift, seatNo: x.seat_no, groundFloor: x.ground_floor, scribe: x.scribe, examAt: x.exam_at, allocVersion: x.alloc_version };
}

/**
 * Revoke the candidate's live card (if any) and queue a new version with the given
 * priority, all in the caller's transaction. Old card -> 'revoked' (its QR now fails).
 */
export async function reissue(c: Exec, candidateId: string, reason: string, priority: number) {
  const snap = await snapshotFor(c, candidateId);
  if (!snap) return null; // no seat yet: nothing to print
  const live = await c.query(`select * from admit_cards where candidate_id = $1 and status in ('pending','generated') for update`, [candidateId]);
  const maxV = await c.query('select coalesce(max(version),0)::int v from admit_cards where candidate_id = $1', [candidateId]);
  for (const old of live.rows) {
    await c.query(`update admit_cards set status = 'revoked', revoked_at = $3, revoke_reason = $4 where candidate_id = $1 and version = $2`, [candidateId, old.version, clock.now(), reason]);
    await emitEvent(c, 'admitcard.revoked', 1, { candidateId, version: old.version, token: old.token, reason }, { key: candidateId });
  }
  const version = maxV.rows[0].v + 1; const token = randomUUID();
  const ins = await c.query(`insert into admit_cards (candidate_id, version, status, priority, token, snapshot, reason, queued_at)
     values ($1,$2,'pending',$3,$4,$5,$6,$7) returning seq`, [candidateId, version, priority, token, snap, reason, clock.now()]);
  await enqueueJob(c, QUEUES.admitcardGenerate.name, { candidateId, version }, { priority, key: candidateId });
  await emitEvent(c, 'admitcard.queued', 1, { candidateId, version, priority, seq: Number(ins.rows[0].seq), reason }, { key: candidateId });
  return { version, token };
}

/** Bulk release: one pending card per seated candidate without a live card. Uses set-based SQL for 9-lakh scale. */
export async function bulkQueue(c: Exec): Promise<number> {
  const r = await c.query(`
    insert into admit_cards (candidate_id, version, status, priority, token, snapshot, reason, queued_at)
    select p.candidate_id, coalesce((select max(version) from admit_cards a where a.candidate_id = p.candidate_id), 0) + 1, 'pending', $1, gen_random_uuid(),
      jsonb_build_object('rollNumber', p.roll_number, 'fullName', p.full_name, 'dob', p.dob, 'photoKey', p.photo_key, 'photoVersion', p.photo_version,
        'centreCode', s.centre_code, 'centreName', s.centre_name, 'district', s.district, 'shift', s.shift, 'seatNo', s.seat_no,
        'groundFloor', s.ground_floor, 'scribe', s.scribe, 'examAt', s.exam_at, 'allocVersion', s.alloc_version), 'bulk_release', $2
    from candidate_proj p join seat_proj s using (candidate_id)
    where not exists (select 1 from admit_cards a where a.candidate_id = p.candidate_id and a.status in ('pending','generated'))
    order by p.roll_number
    returning candidate_id, version, seq`, [PRIORITY.bulk, clock.now()]);
  const rows = r.rows.flatMap((x: any) => [
    { exchange: 'jobs' as const, routingKey: QUEUES.admitcardGenerate.name, env: makeEnvelope(`job.${QUEUES.admitcardGenerate.name}`, 1, { candidateId: x.candidate_id, version: x.version }, { key: x.candidate_id }), priority: PRIORITY.bulk },
    { exchange: 'events' as const, routingKey: routingKeyOf('admitcard.queued', 1), env: makeEnvelope('admitcard.queued', 1, { candidateId: x.candidate_id, version: x.version, priority: PRIORITY.bulk, seq: Number(x.seq), reason: 'bulk_release' }, { key: x.candidate_id }) },
  ]);
  await stageMany(c, rows);
  return r.rowCount ?? 0;
}

const SHIFT_LABEL: Record<number, string> = { 1: 'Shift 1 - 13 Feb 2027, 09:30 to 12:00', 2: 'Shift 2 - 13 Feb 2027, 14:30 to 17:00', 3: 'Shift 3 - 14 Feb 2027, 09:30 to 12:00' };

export async function renderPdf(card: { version: number; token: string; snapshot: any }, photo: Buffer | null, verifyBase: string): Promise<Buffer> {
  const s = card.snapshot;
  const qr = await QRCode.toBuffer(`${verifyBase}/verify/${card.token}`, { margin: 1, width: 220 });
  const doc = new PDFDocument({ size: 'A4', margin: 40, info: { Title: `Admit card ${s.rollNumber} v${card.version}`, Author: 'Saptagiri State Recruitment Board' } });
  const chunks: Buffer[] = [];
  doc.on('data', (b: Buffer) => chunks.push(b));
  const done = new Promise<Buffer>((res) => doc.on('end', () => res(Buffer.concat(chunks))));
  doc.rect(40, 40, 515, 60).fill('#14213D');
  doc.fillColor('#ffffff').fontSize(16).font('Helvetica-Bold').text('Saptagiri State Recruitment Board', 55, 52);
  doc.fontSize(10).font('Helvetica').text('Combined Recruitment Examination 2027 - ADMIT CARD', 55, 74);
  doc.fillColor('#14213D').fontSize(9).text(`Card version ${card.version}  |  Valid only if the QR check says VALID`, 55, 115);
  const rows: [string, string][] = [
    ['Name', s.fullName], ['Roll number', s.rollNumber], ['Date of birth', s.dob], ['Examination', SHIFT_LABEL[s.shift] ?? `Shift ${s.shift}`],
    ['Centre', `${s.centreName} (${s.centreCode})`], ['District', s.district], ['Seat number', String(s.seatNo)],
    ['Seating', s.groundFloor ? 'Ground floor' + (s.scribe ? ' - scribe provided' : '') : 'As per seating plan'],
  ];
  let y = 140;
  for (const [k, v] of rows) { doc.font('Helvetica-Bold').fontSize(10).fillColor('#475569').text(k, 55, y); doc.font('Helvetica').fillColor('#0f172a').text(v, 170, y, { width: 240 }); y += 24; }
  if (photo) { try { doc.image(photo, 440, 135, { width: 100, height: 125 }); } catch { /* unreadable photo: leave box */ } }
  doc.rect(440, 135, 100, 125).stroke('#94a3b8');
  doc.fontSize(7).fillColor('#64748b').text(`Photo v${s.photoVersion}`, 440, 263, { width: 100, align: 'center' });
  doc.image(qr, 440, 290, { width: 100 });
  doc.fontSize(7).text('Scan to verify', 440, 392, { width: 100, align: 'center' });
  doc.moveTo(55, 420).lineTo(540, 420).stroke('#e2e8f0');
  doc.font('Helvetica-Bold').fontSize(10).fillColor('#14213D').text('Instructions', 55, 432);
  doc.font('Helvetica').fontSize(9).fillColor('#334155').list([
    'Report 60 minutes before the shift. Gates close 30 minutes before the start.',
    'Bring this card and an original photo ID. Only the latest card version is valid.',
    'Use a black ballpoint pen. Fill one bubble per question. Do not fold the answer sheet.',
    'Electronic devices are not allowed in the examination hall.',
  ], 60, 450, { bulletRadius: 1.5 });
  doc.end();
  return done;
}
