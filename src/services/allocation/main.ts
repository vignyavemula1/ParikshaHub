import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { bootstrap, addHealth, listen } from '../../common/service.ts';
import { createApp, ah, requireRole, requireInternal, HttpError } from '../../common/http.ts';
import { withInbox, withTx } from '../../common/tx.ts';
import { enqueueJob } from '../../common/outbox.ts';
import { consume, purgeQueues } from '../../common/rabbit.ts';
import { QUEUES } from '../../common/topology.ts';
import { generateCentres, DISTRICTS, EXAM } from '../../common/domain.ts';
import { checkAllocation, hashAssignments } from './allocator.ts';
import { loadSlots, loadApplicants, loadCurrent } from './store.ts';

const { sdb } = await bootstrap({ db: 'allocation' });
const pool = sdb!.pool;
const app = createApp();
addHealth(app, sdb);
const staff = requireRole('exam_controller', 'board_admin', 'ops');

async function requestRun(kind: string, params: Record<string, unknown> = {}) {
  const id = randomUUID();
  await withTx(pool, async (c) => {
    await c.query("insert into allocation_runs (id, kind, status, params) values ($1,$2,'queued',$3)", [id, kind, params]);
    await enqueueJob(c, QUEUES.allocationRun.name, { runId: id, kind }, { key: id });
  });
  return id;
}

app.post('/runs', staff, ah(async (req, res) => {
  const b = z.object({ mode: z.enum(['full', 'incremental']).default('full'), force: z.boolean().default(false) }).parse(req.body ?? {});
  if (b.mode === 'full' && !b.force) {
    // Once seats are published (admit cards), a full re-run must not move anyone. Use incremental, or force deliberately.
    const n = await pool.query('select count(*)::int n from allocations');
    const done = await pool.query("select count(*)::int n from allocation_runs where kind = 'cancel_centre' and status = 'completed'");
    if (done.rows[0].n > 0 && n.rows[0].n > 0) throw new HttpError(409, 'A centre was cancelled after allocation. Use mode=incremental, or force=true to recompute everyone.');
  }
  res.status(202).json({ runId: await requestRun(b.mode), status: 'queued' });
}));

app.get('/runs', staff, ah(async (_req, res) => {
  res.json((await pool.query('select * from allocation_runs order by requested_at desc limit 50')).rows);
}));
app.get('/runs/:id', staff, ah(async (req, res) => {
  const r = await pool.query('select * from allocation_runs where id = $1', [req.params.id]);
  if (!r.rowCount) throw new HttpError(404, 'run not found');
  res.json(r.rows[0]);
}));

app.get('/centres', staff, ah(async (req, res) => {
  const district = req.query.district ? String(req.query.district) : null;
  const r = await pool.query(`select cs.*, c.name, c.cancelled_at, c.cancel_reason,
       (select count(*) from allocations a where a.centre_shift_id = cs.id)::int allocated,
       (select count(*) from allocations a where a.centre_shift_id = cs.id and a.ground_floor)::int ground_used,
       (select count(*) from allocations a where a.centre_shift_id = cs.id and a.scribe)::int scribe_used
     from centre_shifts cs join centres c on c.code = cs.centre_code where ($1::text is null or cs.district = $1) order by cs.id`, [district]);
  res.json(r.rows);
}));

app.post('/centres/:code/cancel', requireRole('exam_controller', 'board_admin'), ah(async (req, res) => {
  const b = z.object({ reason: z.string().min(3).max(300) }).parse(req.body ?? {});
  const c = await pool.query('select * from centres where code = $1', [req.params.code]);
  if (!c.rowCount) throw new HttpError(404, 'centre not found');
  if (c.rows[0].cancelled_at) throw new HttpError(409, 'centre already cancelled');
  res.status(202).json({ runId: await requestRun('cancel_centre', { centreCode: req.params.code, reason: b.reason }), status: 'queued' });
}));

app.get('/allocations/me', requireRole('candidate'), ah(async (req, res) => {
  const r = await pool.query(`select a.*, cs.shift, cs.centre_code, c.name centre_name, c.district from allocations a
     join centre_shifts cs on cs.id = a.centre_shift_id join centres c on c.code = cs.centre_code where a.candidate_id = $1`, [req.user!.candidateId]);
  if (!r.rowCount) return res.json({ allocated: false });
  const a = r.rows[0];
  res.json({ allocated: true, centreCode: a.centre_code, centreName: a.centre_name, district: a.district, shift: a.shift, seatNo: a.seat_no,
    groundFloor: a.ground_floor, scribe: a.scribe, outsidePreference: a.outside_preference, version: a.version, reason: a.reason, examAt: EXAM.shiftDates[a.shift] });
}));

app.get('/stats', staff, ah(async (_req, res) => {
  const s = await pool.query(`select (select count(*) from applicants where registered and fee_settled)::int eligible,
      (select count(*) from allocations)::int allocated, (select coalesce(sum(capacity),0) from centre_shifts where not cancelled)::int seats,
      (select count(*) from centres)::int centres, (select count(*) from centres where cancelled_at is not null)::int cancelled_centres,
      (select count(*) from allocations where outside_preference)::int outside_preference,
      (select count(*) from allocations where ground_floor)::int ground_floor_seats_used`);
  res.json({ ...s.rows[0], districts: DISTRICTS.length });
}));

// ---- internal ---------------------------------------------------------------------
app.post('/internal/seed-centres', requireInternal, ah(async (req, res) => {
  const b = z.object({ seed: z.number().int(), centresPerDistrict: z.number().int().min(1).max(30).default(2), candidates: z.number().int().min(1), headroom: z.number().min(1).default(1.15),
    accessibilityRate: z.number().default(0.03) }).parse(req.body);
  const raw = generateCentres(b.seed, b.centresPerDistrict, 1);
  const total = raw.reduce((s, c) => s + c.capacity, 0) * EXAM.shifts.length;
  const scale = Math.min(1, (b.candidates * b.headroom) / total);
  const centres = generateCentres(b.seed, b.centresPerDistrict, scale);
  await withTx(pool, async (c) => {
    for (const ce of centres) {
      // Keep enough ground-floor seats for the expected accessibility share, with headroom.
      const ground = Math.max(ce.groundFloor, Math.ceil(ce.capacity * Math.max(0.06, b.accessibilityRate * 2.5)));
      await c.query('insert into centres (code, district, name) values ($1,$2,$3) on conflict do nothing', [ce.code, ce.district, ce.name]);
      for (const s of EXAM.shifts) {
        await c.query(`insert into centre_shifts (id, centre_code, district, shift, capacity, ground_floor, scribe_slots) values ($1,$2,$3,$4,$5,$6,$7) on conflict do nothing`,
          [`${ce.code}:${s}`, ce.code, ce.district, s, ce.capacity, Math.min(ce.capacity, ground), Math.max(1, Math.ceil(ground / 3))]);
      }
    }
  });
  res.json({ centres: centres.length, seatsPerShiftTotal: centres.reduce((s, c) => s + c.capacity, 0), scale });
}));

app.post('/internal/runs', requireInternal, ah(async (req, res) => {
  const b = z.object({ kind: z.enum(['full', 'incremental', 'cancel_centre']), params: z.record(z.string(), z.any()).default({}) }).parse(req.body);
  res.status(202).json({ runId: await requestRun(b.kind, b.params) });
}));
app.get('/internal/runs/:id', requireInternal, ah(async (req, res) => res.json((await pool.query('select * from allocation_runs where id = $1', [req.params.id])).rows[0] ?? null)));

app.get('/internal/invariants', requireInternal, ah(async (_req, res) => {
  const slots = await loadSlots(pool); const apps = await loadApplicants(pool); const current = await loadCurrent(pool);
  const violations = checkAllocation(current, slots, apps);
  const seated = new Set(current.map((a) => a.candidateId));
  const withoutSeat = apps.filter((a) => !seated.has(a.candidateId)).map((a) => a.candidateId);
  res.json({ violations, eligible: apps.length, allocated: current.length, withoutSeat: withoutSeat.length, withoutSeatSample: withoutSeat.slice(0, 10), outputHash: hashAssignments(current) });
}));

app.get('/internal/allocations', requireInternal, ah(async (_req, res) => {
  res.json((await pool.query('select candidate_id, centre_shift_id, seat_no, version, reason from allocations order by candidate_id')).rows);
}));

app.post('/internal/reset', requireInternal, ah(async (_req, res) => {
  await pool.query('truncate centres, centre_shifts, applicants, allocations, allocation_runs, outbox, processed_messages');
  await purgeQueues([QUEUES.allocationEvents.name, QUEUES.allocationRun.name]);
  res.json({ ok: true });
}));

// ---- events consumed: this service deliberately stays on candidate.registered v1 (scenario 17) ----
await consume(QUEUES.allocationEvents, async (msg) => {
  await withInbox(pool, 'allocation', msg.id, async (c) => {
    const d = msg.data;
    if (msg.type === 'candidate.registered') {
      if (msg.version !== 1) return; // tolerant: ignore shapes we do not understand
      await c.query(`insert into applicants (candidate_id, roll_number, applied_at, prefs, needs_ground_floor, needs_scribe, registered)
         values ($1,$2,$3,$4,$5,$6,true)
         on conflict (candidate_id) do update set roll_number = excluded.roll_number, applied_at = excluded.applied_at, prefs = excluded.prefs,
           needs_ground_floor = excluded.needs_ground_floor, needs_scribe = excluded.needs_scribe, registered = true`,
        [d.candidateId, d.rollNumber, d.appliedAt, d.districtPrefs, d.needsGroundFloor, d.needsScribe]);
    } else if (msg.type === 'payment.fee_settled') {
      // May arrive before candidate.registered (out of order): upsert a partial row.
      await c.query(`insert into applicants (candidate_id, fee_settled) values ($1, true) on conflict (candidate_id) do update set fee_settled = true`, [d.candidateId]);
    }
  });
}, { prefetch: 50 });

listen(app);
