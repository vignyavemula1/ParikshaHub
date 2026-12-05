import express from 'express';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { bootstrap, addHealth, listen } from '../../common/service.ts';
import { createApp, ah, requireRole, requireInternal, HttpError } from '../../common/http.ts';
import { withInbox, withTx } from '../../common/tx.ts';
import { emitEvent, enqueueJob } from '../../common/outbox.ts';
import { consume, purgeQueues } from '../../common/rabbit.ts';
import { QUEUES } from '../../common/topology.ts';
import { clock } from '../../common/clock.ts';
import { BUCKETS, ensureBucket, putObject, getObject } from '../../common/s3.ts';
import { sha256, imageKind } from '../../common/png.ts';
import { readSheet } from '../../common/omr.ts';
import { EXAM } from '../../common/domain.ts';
import { classify } from './sheets.ts';

const { sdb } = await bootstrap({ db: 'exam' });
const pool = sdb!.pool;
await ensureBucket(BUCKETS.sheets);
const app = createApp();
addHealth(app, sdb);
const hub = requireRole('scanning_agency', 'ops');
const staff = requireRole('board_admin', 'exam_controller', 'scanning_agency', 'ops');
const reviewer = requireRole('exam_controller', 'scanning_agency', 'board_admin');

// ---- scanning: resumable, idempotent batch upload (scenario 7) -----------------------
// 1. POST  /scan/batches                     create (or re-open) a batch with its manifest of serial -> sha256
// 2. PUT   /scan/batches/:hub/:batch/sheets/:serial   upload each image; safe to repeat
// 3. GET   /scan/batches/:hub/:batch         which serials the platform already has (resume point)
// 4. POST  /scan/batches/:hub/:batch/complete queue every new sheet for ingestion; safe to repeat
const Manifest = z.object({
  hubId: z.string().regex(/^[A-Z0-9-]{2,20}$/), batchId: z.string().regex(/^[A-Za-z0-9-]{2,40}$/),
  sheets: z.array(z.object({ serial: z.string().regex(/^SH\d{8}$/), sha256: z.string().regex(/^[a-f0-9]{64}$/) })).min(1).max(5000),
});

app.post('/scan/batches', hub, ah(async (req, res) => {
  const b = Manifest.parse(req.body);
  const manifest = Object.fromEntries(b.sheets.map((s) => [s.serial, s.sha256]));
  const manifestHash = sha256(JSON.stringify(Object.entries(manifest).sort()));
  const out = await withTx(pool, async (c) => {
    const ins = await c.query(`insert into batches (hub_id, batch_id, manifest, manifest_hash, sheet_count, status) values ($1,$2,$3,$4,$5,'uploading')
       on conflict (hub_id, batch_id) do update set create_attempts = batches.create_attempts + 1 returning *, (xmax = 0) as inserted`,
      [b.hubId, b.batchId, manifest, manifestHash, b.sheets.length]);
    const row = ins.rows[0];
    if (!row.inserted && row.manifest_hash !== manifestHash) throw new HttpError(409, 'A batch with this ID exists with a different manifest');
    const have = await c.query('select serial from sheets where serial = any($1::text[]) and sha256 = any($2::text[])', [Object.keys(manifest), Object.values(manifest)]);
    return { status: row.status, duplicateUpload: !row.inserted, received: have.rows.map((r) => r.serial) };
  });
  res.status(out.duplicateUpload ? 200 : 201).json({ hubId: b.hubId, batchId: b.batchId, ...out });
}));

app.get('/scan/batches/:hubId/:batchId', hub, ah(async (req, res) => {
  const b = (await pool.query('select * from batches where hub_id = $1 and batch_id = $2', [req.params.hubId, req.params.batchId])).rows[0];
  if (!b) throw new HttpError(404, 'batch not found');
  const have = await pool.query('select serial from sheets where serial = any($1::text[])', [Object.keys(b.manifest)]);
  const got = new Set(have.rows.map((r) => r.serial));
  res.json({ hubId: b.hub_id, batchId: b.batch_id, status: b.status, expected: b.sheet_count, received: [...got], missing: Object.keys(b.manifest).filter((s) => !got.has(s)) });
}));

app.put('/scan/batches/:hubId/:batchId/sheets/:serial', hub, express.raw({ type: ['image/png', 'application/octet-stream'], limit: '2mb' }), ah(async (req, res) => {
  const { hubId, batchId, serial } = req.params as Record<string, string>;
  const body = req.body as Buffer;
  if (!Buffer.isBuffer(body) || !body.length) throw new HttpError(400, 'empty body');
  const b = (await pool.query('select manifest from batches where hub_id = $1 and batch_id = $2', [hubId, batchId])).rows[0];
  if (!b) throw new HttpError(404, 'create the batch first');
  const expectedSha = b.manifest[serial];
  if (!expectedSha) throw new HttpError(400, `serial ${serial} is not in this batch's manifest`);
  const actual = sha256(body);
  // Bytes damaged in transit are rejected (the hub retries); bytes that match the manifest but are a broken image are accepted and isolated later.
  if (actual !== expectedSha) throw new HttpError(422, 'sha256 does not match the manifest (damaged in transit)');
  if (imageKind(body) === null && body.length > 4 && body.subarray(0, 4).toString('hex') !== '89504e47') { /* not a PNG at all: still stored, ingestion marks it corrupt */ }
  const key = `sheets/${serial}/${actual}.png`;
  const existing = (await pool.query('select sha256, status from sheets where serial = $1', [serial])).rows[0];
  if (existing) {
    // Same physical sheet uploaded again: never a second sheet, never scored twice (invariant 4).
    if (existing.sha256 === actual) { await pool.query('update sheets set upload_count = upload_count + 1 where serial = $1', [serial]); return res.json({ serial, duplicate: true, status: existing.status }); }
    if (existing.status !== 'corrupt') throw new HttpError(409, `sheet ${serial} was already received with different image bytes; flagged for review`);
    // A rescan of a sheet whose first image was corrupt replaces it (the corrupt image stays in storage for audit).
    await putObject(BUCKETS.sheets, key, body, 'image/png');
    await pool.query(`update sheets set sha256 = $2, object_key = $3, status = 'received', batch_id = $4, issues = null, upload_count = upload_count + 1 where serial = $1 and status = 'corrupt'`, [serial, actual, key, batchId]);
    await pool.query(`update reviews set status = 'resolved', resolved_by = 'rescan', resolved_at = now() where serial = $1`, [serial]);
    return res.status(201).json({ serial, replacedCorrupt: true });
  }
  await putObject(BUCKETS.sheets, key, body, 'image/png');
  await pool.query(`insert into sheets (serial, hub_id, batch_id, sha256, object_key, status) values ($1,$2,$3,$4,$5,'received')
     on conflict (serial) do update set upload_count = sheets.upload_count + 1`, [serial, hubId, batchId, actual, key]);
  res.status(201).json({ serial, stored: true });
}));

app.post('/scan/batches/:hubId/:batchId/complete', hub, ah(async (req, res) => {
  const { hubId, batchId } = req.params as Record<string, string>;
  const out = await withTx(pool, async (c) => {
    const b = (await c.query('select * from batches where hub_id = $1 and batch_id = $2 for update', [hubId, batchId])).rows[0];
    if (!b) throw new HttpError(404, 'batch not found');
    const have = await c.query('select serial from sheets where serial = any($1::text[])', [Object.keys(b.manifest)]);
    const missing = Object.keys(b.manifest).filter((s) => !have.rows.some((r) => r.serial === s));
    if (missing.length) throw new HttpError(409, `${missing.length} sheet(s) still missing; resume the upload`, { missing: missing.slice(0, 100) });
    const toQueue = await c.query(`update sheets set status = 'queued' where serial = any($1::text[]) and status = 'received' returning serial`, [Object.keys(b.manifest)]);
    for (const r of toQueue.rows) await enqueueJob(c, QUEUES.sheetIngest.name, { serial: r.serial }, { key: r.serial });
    const wasComplete = b.status === 'complete';
    await c.query("update batches set status = 'complete', completed_at = coalesce(completed_at, $3) where hub_id = $1 and batch_id = $2", [hubId, batchId, clock.now()]);
    if (!wasComplete) await emitEvent(c, 'scan.batch_completed', 1, { hubId, batchId, sheets: b.sheet_count }, { key: `${hubId}/${batchId}` });
    return { queued: toQueue.rowCount, alreadyComplete: wasComplete };
  });
  res.json(out);
}));

app.get('/scan/stats', staff, ah(async (_req, res) => {
  const bySt = await pool.query('select status, count(*)::int n from sheets group by status order by status');
  const byShift = await pool.query('select shift, status, count(*)::int n from sheets where shift is not null group by 1,2 order by 1,2');
  const b = await pool.query(`select count(*)::int batches, count(*) filter (where status = 'complete')::int complete, coalesce(sum(create_attempts - 1),0)::int duplicate_batch_uploads from batches`);
  const dupSheets = await pool.query('select coalesce(sum(upload_count - 1),0)::int n from sheets');
  const closures = await pool.query('select * from shift_closures order by shift');
  const exp = await pool.query('select shift, count(*)::int n from expected group by shift order by shift');
  const att = await pool.query("select status, count(*)::int n from attendance group by status");
  res.json({ byStatus: bySt.rows, byShift: byShift.rows, batches: b.rows[0], duplicateSheetUploads: dupSheets.rows[0].n, closures: closures.rows, expected: exp.rows, attendance: att.rows });
}));

app.get('/scan/batches', staff, ah(async (_req, res) => {
  res.json((await pool.query('select hub_id, batch_id, sheet_count, status, create_attempts, created_at, completed_at from batches order by created_at desc limit 200')).rows);
}));

app.get('/scan/sheets', staff, ah(async (req, res) => {
  const status = req.query.status ? String(req.query.status) : null;
  res.json((await pool.query('select serial, hub_id, batch_id, status, roll_number, shift, issues, flag_reason, upload_count, received_at from sheets where ($1::text is null or status = $1) order by received_at desc limit 200', [status])).rows);
}));

// ---- human review queue (scenario 8) ------------------------------------------------------
app.get('/review/queue', reviewer, ah(async (req, res) => {
  const status = String(req.query.status ?? 'open');
  const r = await pool.query(`select r.*, s.roll_number, s.shift, s.issues, s.status sheet_status from reviews r join sheets s using (serial) where r.status = $1 order by r.created_at limit 200`, [status]);
  const counts = await pool.query('select status, count(*)::int n from reviews group by status');
  res.json({ items: r.rows, counts: counts.rows });
}));

app.get('/review/:serial/image', reviewer, ah(async (req, res) => {
  const s = (await pool.query('select object_key from sheets where serial = $1', [req.params.serial])).rows[0];
  if (!s) throw new HttpError(404, 'sheet not found');
  res.type('image/png').send(await getObject(BUCKETS.sheets, s.object_key));
}));

app.get('/review/:serial/read', reviewer, ah(async (req, res) => {
  const s = (await pool.query('select object_key, responses, roll_number, shift from sheets where serial = $1', [req.params.serial])).rows[0];
  if (!s) throw new HttpError(404, 'sheet not found');
  try { res.json(readSheet(await getObject(BUCKETS.sheets, s.object_key))); } catch (e: any) { res.json({ error: e.message, corrupt: true }); }
}));

const Resolve = z.object({ rollNumber: z.string().regex(/^\d{8}$/), shift: z.number().int().min(1).max(3), responses: z.array(z.string().regex(/^[ABCD]{0,4}$/)).length(EXAM.questionsPerShift) });
async function resolveReview(serial: string, b: z.infer<typeof Resolve>, by: string) {
  return withTx(pool, async (c) => {
    const s = (await c.query('select * from sheets where serial = $1 for update', [serial])).rows[0];
    if (!s) throw new HttpError(404, 'sheet not found');
    if (!['needs_review', 'mismatch_flagged', 'duplicate_conflict'].includes(s.status)) throw new HttpError(409, `sheet is ${s.status}, not awaiting review`);
    await c.query(`update sheets set status = 'read', roll_number = $2, shift = $3, responses = $4, source = 'manual_review', read_at = $5 where serial = $1`, [serial, b.rollNumber, b.shift, b.responses, clock.now()]);
    await c.query(`update reviews set status = 'resolved', resolved_by = $2, resolved_at = $3 where serial = $1`, [serial, by, clock.now()]);
    await classify(c, serial);
    return (await c.query('select status, flag_reason from sheets where serial = $1', [serial])).rows[0];
  });
}
app.post('/review/:serial/resolve', reviewer, ah(async (req, res) => res.json(await resolveReview(String(req.params.serial), Resolve.parse(req.body), req.user!.name))));
app.post('/review/:serial/reject', reviewer, ah(async (req, res) => {
  const b = z.object({ reason: z.string().min(3) }).parse(req.body);
  await withTx(pool, async (c) => {
    await c.query("update sheets set status = 'rejected', flag_reason = $2 where serial = $1", [req.params.serial, b.reason]);
    await c.query("update reviews set status = 'rejected', resolved_by = $2, resolved_at = $3 where serial = $1", [req.params.serial, req.user!.name, clock.now()]);
  });
  res.json({ ok: true });
}));

// ---- attendance (scenario 15) ----------------------------------------------------------
const Attendance = z.object({
  centreCode: z.string(),
  records: z.array(z.object({ rollNumber: z.string().regex(/^\d{8}$/), status: z.enum(['present', 'absent']), recordedAt: z.string().datetime({ offset: true }), deviceSeq: z.number().int().min(0) })).min(1).max(5000),
});
async function ingestAttendance(b: z.infer<typeof Attendance>) {
  let applied = 0, stale = 0;
  for (const r of b.records) {
    await withTx(pool, async (c) => {
      // Last-writer-wins by the centre device's own time and sequence number, NOT by arrival time.
      const u = await c.query(`insert into attendance (roll_number, status, recorded_at, device_seq, centre_code) values ($1,$2,$3,$4,$5)
         on conflict (roll_number) do update set status = excluded.status, recorded_at = excluded.recorded_at, device_seq = excluded.device_seq, centre_code = excluded.centre_code, received_at = now()
         where (attendance.recorded_at, attendance.device_seq) < (excluded.recorded_at, excluded.device_seq) returning roll_number`,
        [r.rollNumber, r.status, r.recordedAt, r.deviceSeq, b.centreCode]);
      await c.query('insert into attendance_log (roll_number, status, recorded_at, device_seq, centre_code, applied) values ($1,$2,$3,$4,$5,$6)', [r.rollNumber, r.status, r.recordedAt, r.deviceSeq, b.centreCode, !!u.rowCount]);
      if (!u.rowCount) { stale++; return; }
      applied++;
      const s = await c.query(`select serial from sheets where roll_number = $1 and status in ('awaiting_attendance','released','absent_flagged')`, [r.rollNumber]);
      for (const x of s.rows) await classify(c, x.serial);
    });
  }
  return { applied, staleIgnored: stale };
}
app.post('/attendance', requireRole('exam_controller', 'ops'), ah(async (req, res) => res.json(await ingestAttendance(Attendance.parse(req.body)))));
app.post('/internal/attendance', requireInternal, ah(async (req, res) => res.json(await ingestAttendance(Attendance.parse(req.body)))));

// ---- closing a shift's scanning: the gate before final scoring ----------------------------
async function closeShift(shift: number) {
  return withTx(pool, async (c) => {
    const blocking = await c.query(`select status, count(*)::int n from sheets where shift = $1 and status in ('received','queued','needs_review','awaiting_attendance','mismatch_flagged','duplicate_conflict','read') group by status`, [shift]);
    // A corrupt sheet has no readable shift: it blocks every shift until it is rescanned or rejected by a person (no sheet is ever silently lost).
    const unknownShift = await c.query(`select count(*)::int n from sheets where shift is null and status in ('received','queued','needs_review','corrupt')`);
    if (blocking.rowCount || unknownShift.rows[0].n) throw new HttpError(409, `shift ${shift} still has sheets in progress`, { blocking: blocking.rows, unassignedShiftSheets: unknownShift.rows[0].n });
    const ready = await c.query(`select serial, sha256 from sheets where shift = $1 and status = 'released' order by serial`, [shift]);
    const checksum = createHash('sha256').update(ready.rows.map((r) => `${r.serial}:${r.sha256}`).join('\n')).digest('hex');
    await c.query(`insert into shift_closures (shift, closed_at, ready_count, checksum, open) values ($1,$2,$3,$4,false)
       on conflict (shift) do update set closed_at = excluded.closed_at, ready_count = excluded.ready_count, checksum = excluded.checksum, open = false`, [shift, clock.now(), ready.rowCount, checksum]);
    await emitEvent(c, 'scan.shift_closed', 1, { shift, readyCount: ready.rowCount, checksum, serials: ready.rows.map((r) => r.serial) }, { key: `shift-${shift}` });
    return { shift, readyCount: ready.rowCount, checksum };
  });
}
app.post('/admin/close-shift/:shift', requireRole('board_admin', 'exam_controller'), ah(async (req, res) => res.json(await closeShift(Number(req.params.shift)))));
app.post('/internal/close-shift/:shift', requireInternal, ah(async (req, res) => res.json(await closeShift(Number(req.params.shift)))));

// Candidates may see only their own answer sheet (invariant 10).
app.get('/sheets/me', requireRole('candidate'), ah(async (req, res) => {
  const s = (await pool.query(`select s.object_key from sheets s join expected e on e.roll_number = s.roll_number where e.candidate_id = $1 and s.status = 'released'`, [req.user!.candidateId])).rows[0];
  if (!s) throw new HttpError(404, 'No scored answer sheet yet');
  res.type('image/png').send(await getObject(BUCKETS.sheets, s.object_key));
}));

// ---- internal -----------------------------------------------------------------------
app.get('/internal/expected-sheets', requireInternal, ah(async (req, res) => {
  const d = String(req.query.district ?? 'ALL');
  const r = await pool.query(`select roll_number "rollNumber", shift, district from expected where ($1 = 'ALL' or district = $1) order by district, roll_number`, [d]);
  res.json(r.rows);
}));
app.get('/internal/sheets', requireInternal, ah(async (_req, res) => {
  res.json((await pool.query('select serial, status, roll_number, shift, upload_count, flag_reason, source from sheets order by serial')).rows);
}));
/** Simulates the human reviewer: re-reads the image counting faint marks as intended. */
app.post('/internal/review/auto-resolve', requireInternal, ah(async (req, res) => {
  const limit = Number(req.body?.limit ?? 100000);
  const open = await pool.query(`select r.serial, s.object_key from reviews r join sheets s using (serial) where r.status = 'open' and s.status = 'needs_review' limit $1`, [limit]);
  let resolved = 0;
  for (const r of open.rows) {
    const read = readSheet(await getObject(BUCKETS.sheets, r.object_key), { ambiguousAsFilled: true });
    if (!read.rollNumber || !read.shift) continue;
    await resolveReview(r.serial, { rollNumber: read.rollNumber, shift: read.shift, responses: read.responses }, 'reviewer-simulator');
    resolved++;
  }
  res.json({ resolved });
}));
app.get('/internal/invariants', requireInternal, ah(async (_req, res) => {
  const multiReleased = await pool.query(`select roll_number, count(*)::int n from sheets where status = 'released' group by 1 having count(*) > 1`);
  const absentReleased = await pool.query(`select s.serial from sheets s join attendance a using (roll_number) where s.status = 'released' and a.status = 'absent'`);
  const stuck = await pool.query(`select status, count(*)::int n from sheets where status in ('received','queued') group by status`);
  // Distinct serials across all completed manifests (a rescan batch repeats serials on purpose), and any not stored.
  const manifestTotal = await pool.query(`select count(distinct k)::int n from batches b, jsonb_object_keys(b.manifest) k where b.status = 'complete'`);
  const missingFromManifests = await pool.query(`select count(*)::int n from (select distinct k from batches b, jsonb_object_keys(b.manifest) k where b.status = 'complete') m where not exists (select 1 from sheets s where s.serial = m.k)`);
  const sheetsTotal = await pool.query(`select count(*)::int n from sheets`);
  const released = await pool.query(`select count(*)::int n from sheets where status = 'released'`);
  res.json({ released: released.rows[0].n, rollsWithMultipleReleasedSheets: multiReleased.rows, absentButReleased: absentReleased.rows, inFlight: stuck.rows, completedManifestSheets: manifestTotal.rows[0].n, manifestSerialsNotStored: missingFromManifests.rows[0].n, storedSheets: sheetsTotal.rows[0].n });
}));
app.post('/internal/reset', requireInternal, ah(async (_req, res) => {
  await pool.query('truncate expected, batches, sheets, attendance, attendance_log, reviews, shift_closures, outbox, processed_messages');
  await purgeQueues([QUEUES.examEvents.name, QUEUES.sheetIngest.name]);
  res.json({ ok: true });
}));

// ---- events consumed --------------------------------------------------------------------
await consume(QUEUES.examEvents, async (msg) => {
  await withInbox(pool, 'exam', msg.id, async (c) => {
    const d = msg.data;
    if (msg.type === 'allocation.seat_assigned') {
      await c.query(`insert into expected (candidate_id, roll_number, centre_code, district, shift, alloc_version) values ($1,$2,$3,$4,$5,$6)
         on conflict (candidate_id) do update set centre_code = excluded.centre_code, district = excluded.district, shift = excluded.shift, alloc_version = excluded.alloc_version
         where expected.alloc_version < excluded.alloc_version`, [d.candidateId, d.rollNumber, d.centreCode, d.district, d.shift, d.version]);
    }
  });
}, { prefetch: 50 });

listen(app);
