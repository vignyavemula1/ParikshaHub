import { randomUUID, createHash } from 'node:crypto';
import express from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { bootstrap, addHealth, listen } from '../../common/service.ts';
import { createApp, ah, requireRole, requireInternal, HttpError, signToken, type AuthUser } from '../../common/http.ts';
import { withTx, withInbox, type Client } from '../../common/tx.ts';
import { emitEvent } from '../../common/outbox.ts';
import { consume, purgeQueues } from '../../common/rabbit.ts';
import { QUEUES } from '../../common/topology.ts';
import { downcastCandidateRegistered } from '../../common/events.ts';
import { BUCKETS, ensureBucket, putObject, getObject } from '../../common/s3.ts';
import { placeholderPhoto, imageKind } from '../../common/png.ts';
import { generateCandidates, DISTRICTS, DEPARTMENTS, maskPhone } from '../../common/domain.ts';
import { clock } from '../../common/clock.ts';
import { log } from '../../common/logger.ts';

const { sdb } = await bootstrap({ db: 'registration' });
const pool = sdb!.pool;
await ensureBucket(BUCKETS.photos);

export const DEMO_STAFF: { email: string; password: string; role: AuthUser['role']; name: string; deptCode?: string; hubId?: string }[] = [
  { email: 'admin@parikshahub.demo', password: 'Admin@123', role: 'board_admin', name: 'Board Administrator' },
  { email: 'controller@parikshahub.demo', password: 'Controller@123', role: 'exam_controller', name: 'Controller of Examinations' },
  { email: 'finance@parikshahub.demo', password: 'Finance@123', role: 'finance', name: 'Finance Officer' },
  { email: 'scanning@parikshahub.demo', password: 'Scanning@123', role: 'scanning_agency', name: 'Scanning Agency (all hubs)', hubId: 'ALL' },
  { email: 'expert@parikshahub.demo', password: 'Expert@123', role: 'subject_expert', name: 'Subject Expert Panel' },
  { email: 'dept01@parikshahub.demo', password: 'Department@123', role: 'department', name: DEPARTMENTS[0].name, deptCode: DEPARTMENTS[0].code },
  { email: 'ops@parikshahub.demo', password: 'Ops@123', role: 'ops', name: 'IT Cell / Operations' },
];
export const DEMO_CANDIDATE = { email: 'candidate@parikshahub.demo', password: 'Candidate@123' };

async function ensureStaff() {
  for (const s of DEMO_STAFF) {
    const hash = await bcrypt.hash(s.password, 8);
    await pool.query(
      `insert into users (id, email, password_hash, role, name, dept_code, hub_id) values ($1,$2,$3,$4,$5,$6,$7)
       on conflict (email) do nothing`, [randomUUID(), s.email, hash, s.role, s.name, s.deptCode ?? null, s.hubId ?? null]);
  }
}
await ensureStaff();

// ---- candidate registration -------------------------------------------------
const RegisterBody = z.object({
  email: z.string().email().max(120),
  password: z.string().min(8).max(100),
  fullName: z.string().trim().min(2).max(100),
  dob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  phone: z.string().regex(/^[6-9]\d{9}$/, 'Indian mobile number, 10 digits'),
  whatsappOptIn: z.boolean().default(true),
  districtPrefs: z.array(z.string().regex(/^D\d{2}$/)).length(3).refine((a) => new Set(a).size === 3, 'three different districts'),
  needsGroundFloor: z.boolean().default(false),
  needsScribe: z.boolean().default(false),
  feeWaiver: z.boolean().default(false),
  deptCode: z.string().regex(/^DEP\d{2}$/),
});

interface NewCandidate {
  id: string; fullName: string; dob: string; phone: string; whatsappOptIn: boolean; districtPrefs: string[];
  needsGroundFloor: boolean; needsScribe: boolean; feeWaiver: boolean; deptCode: string; appliedAt: Date; photoKey: string | null; seedPrepaid?: boolean;
}

async function insertCandidate(c: Client, n: NewCandidate): Promise<string> {
  const r = await c.query(
    `insert into candidates (id, roll_number, full_name, dob, phone, whatsapp_opt_in, district_prefs, needs_ground_floor, needs_scribe,
       fee_waiver, dept_code, photo_key, photo_version, applied_at)
     values ($1, '26' || lpad(nextval('roll_seq')::text, 6, '0'), $2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) returning roll_number`,
    [n.id, n.fullName, n.dob, n.phone, n.whatsappOptIn, n.districtPrefs, n.needsGroundFloor || n.needsScribe, n.needsScribe,
      n.feeWaiver, n.deptCode, n.photoKey, n.photoKey ? 1 : 0, n.appliedAt]);
  const rollNumber = r.rows[0].roll_number as string;
  const v2 = {
    candidateId: n.id, rollNumber, fullName: n.fullName, dob: n.dob,
    contact: { phone: n.phone, whatsapp: n.whatsappOptIn ? n.phone : null, preferredChannel: 'sms' },
    districtPrefs: n.districtPrefs, needsGroundFloor: n.needsGroundFloor || n.needsScribe, needsScribe: n.needsScribe,
    feeWaiver: n.feeWaiver, deptCode: n.deptCode, appliedAt: n.appliedAt.toISOString(),
    photoKey: n.photoKey, photoVersion: n.photoKey ? 1 : 0, seedPrepaid: !!n.seedPrepaid,
  };
  // Scenario 17: during the migration to v2 we publish both shapes. Consumers still on
  // v1 (payment, allocation) keep working; consumers on v2 bind to v2 only.
  await emitEvent(c, 'candidate.registered', 2, v2, { key: n.id });
  await emitEvent(c, 'candidate.registered', 1, downcastCandidateRegistered(v2), { key: n.id });
  return rollNumber;
}

const app = createApp();
addHealth(app, sdb);

app.post('/auth/register', ah(async (req, res) => {
  const b = RegisterBody.parse(req.body);
  const id = randomUUID();
  const hash = await bcrypt.hash(b.password, 10);
  const photoKey = `candidates/${id}/v1.png`;
  await putObject(BUCKETS.photos, photoKey, placeholderPhoto(id), 'image/png');
  try {
    const out = await withTx(pool, async (c) => {
      const rollNumber = await insertCandidate(c, { id, ...b, appliedAt: clock.now(), photoKey });
      const userId = randomUUID();
      await c.query('insert into users (id, email, password_hash, role, name, candidate_id) values ($1,$2,$3,$4,$5,$6)',
        [userId, b.email.toLowerCase(), hash, 'candidate', b.fullName, id]);
      return { userId, rollNumber };
    });
    const token = signToken({ sub: out.userId, role: 'candidate', name: b.fullName, candidateId: id });
    res.status(201).json({ candidateId: id, rollNumber: out.rollNumber, token });
  } catch (e: any) {
    if (e.code === '23505') throw new HttpError(409, 'An account with this email already exists');
    throw e;
  }
}));

app.post('/auth/login', ah(async (req, res) => {
  const b = z.object({ email: z.string().email(), password: z.string().min(1) }).parse(req.body);
  const r = await pool.query('select * from users where email = $1', [b.email.toLowerCase()]);
  const u = r.rows[0];
  if (!u || !(await bcrypt.compare(b.password, u.password_hash))) throw new HttpError(401, 'Invalid email or password');
  const user: AuthUser = { sub: u.id, role: u.role, name: u.name, candidateId: u.candidate_id ?? undefined, deptCode: u.dept_code ?? undefined, hubId: u.hub_id ?? undefined };
  res.json({ token: signToken(user), user });
}));

app.get('/auth/me', requireRole('candidate', 'board_admin', 'exam_controller', 'finance', 'scanning_agency', 'subject_expert', 'department', 'ops'),
  ah(async (req, res) => res.json({ user: req.user })));

app.get('/meta', (_req, res) => res.json({ districts: DISTRICTS, departments: DEPARTMENTS }));

app.get('/me', requireRole('candidate'), ah(async (req, res) => {
  const r = await pool.query('select * from candidates where id = $1', [req.user!.candidateId]);
  if (!r.rowCount) throw new HttpError(404, 'Application not found');
  const c = r.rows[0];
  res.json({
    candidateId: c.id, rollNumber: c.roll_number, fullName: c.full_name, dob: c.dob, phone: maskPhone(c.phone),
    whatsappOptIn: c.whatsapp_opt_in, districtPrefs: c.district_prefs, needsGroundFloor: c.needs_ground_floor, needsScribe: c.needs_scribe,
    feeWaiver: c.fee_waiver, deptCode: c.dept_code, appliedAt: c.applied_at, feeStatus: c.fee_status, photoVersion: c.photo_version,
    centreCode: c.centre_code, shift: c.shift, admitCardVersion: c.admit_card_version,
  });
}));

// Candidates can only ever read their own photo (invariant 10).
app.get('/me/photo', requireRole('candidate'), ah(async (req, res) => {
  const r = await pool.query('select photo_key from candidates where id = $1', [req.user!.candidateId]);
  if (!r.rows[0]?.photo_key) throw new HttpError(404, 'No photo');
  res.type('image/png').send(await getObject(BUCKETS.photos, r.rows[0].photo_key));
}));

async function updatePhoto(candidateId: string, image: Buffer) {
  const kind = imageKind(image);
  if (!kind) throw new HttpError(415, 'Photo must be a PNG or JPEG image');
  if (image.length > 1_000_000) throw new HttpError(413, 'Photo must be under 1 MB');
  return withTx(pool, async (c) => {
    const r = await c.query('update candidates set photo_version = photo_version + 1 where id = $1 returning photo_version', [candidateId]);
    if (!r.rowCount) throw new HttpError(404, 'Candidate not found');
    const version = r.rows[0].photo_version as number;
    const key = `candidates/${candidateId}/v${version}.${kind === 'png' ? 'png' : 'jpg'}`;
    await putObject(BUCKETS.photos, key, image, kind === 'png' ? 'image/png' : 'image/jpeg');
    await c.query('update candidates set photo_key = $2 where id = $1', [candidateId, key]);
    await emitEvent(c, 'candidate.photo_updated', 1, { candidateId, photoKey: key, photoVersion: version }, { key: candidateId });
    return { photoVersion: version };
  });
}

app.put('/me/photo', requireRole('candidate'), express.raw({ type: ['image/png', 'image/jpeg', 'application/octet-stream'], limit: '2mb' }),
  ah(async (req, res) => res.json(await updatePhoto(req.user!.candidateId!, req.body as Buffer))));

// ---- staff views --------------------------------------------------------------
app.get('/admin/candidates', requireRole('board_admin', 'exam_controller', 'finance', 'ops'), ah(async (req, res) => {
  const page = Math.max(1, Number(req.query.page ?? 1)); const size = Math.min(100, Number(req.query.size ?? 25));
  const search = String(req.query.search ?? '').trim();
  const where = search ? `where roll_number like $3 or lower(full_name) like lower($3)` : '';
  const params: any[] = [size, (page - 1) * size]; if (search) params.push(`%${search}%`);
  const rows = await pool.query(`select id, roll_number, full_name, district_prefs, needs_ground_floor, needs_scribe, fee_waiver, fee_status,
      dept_code, centre_code, shift, admit_card_version, applied_at, phone from candidates ${where} order by applied_at limit $1 offset $2`, params);
  const total = await pool.query(`select count(*)::int as n from candidates ${where.replace('$3', '$1').replace('$3', '$1')}`, search ? [`%${search}%`] : []);
  res.json({ total: total.rows[0].n, page, size, items: rows.rows.map((c) => ({ ...c, phone: maskPhone(c.phone) })) });
}));

app.get('/admin/stats', requireRole('board_admin', 'exam_controller', 'finance', 'ops'), ah(async (_req, res) => {
  const r = await pool.query(`select count(*)::int total,
      count(*) filter (where fee_status = 'paid')::int paid, count(*) filter (where fee_status = 'waived')::int waived,
      count(*) filter (where fee_status = 'unpaid')::int unpaid, count(*) filter (where centre_code is not null)::int allocated,
      count(*) filter (where admit_card_version is not null)::int admit_cards, count(*) filter (where needs_ground_floor)::int accessibility
    from candidates`);
  res.json(r.rows[0]);
}));

// ---- internal: seeding, impersonation, reset (scenario runner) ----------------
app.post('/internal/seed', requireInternal, ah(async (req, res) => {
  const b = z.object({ seed: z.number().int(), count: z.number().int().min(1).max(1_000_000), prepaidRate: z.number().min(0).max(1).default(1),
    waiverRate: z.number().min(0).max(1).default(0.1), accessibilityRate: z.number().min(0).max(1).default(0.03), withPhotos: z.boolean().default(true) }).parse(req.body);
  const gen = generateCandidates(b.seed, b.count, b);
  const base = clock.nowMs() - b.count * 7_000 - 86_400_000;
  const ids: string[] = gen.map((_g, i) => uuidFromSeed(b.seed, i));
  if (b.withPhotos) {
    const conc = 24; let next = 0;
    await Promise.all(Array.from({ length: conc }, async () => {
      while (next < gen.length) { const i = next++; await putObject(BUCKETS.photos, `candidates/${ids[i]}/v1.png`, placeholderPhoto(ids[i]), 'image/png'); }
    }));
  }
  const chunk = 500;
  for (let i = 0; i < gen.length; i += chunk) {
    await withTx(pool, async (c) => {
      for (const g of gen.slice(i, i + chunk)) {
        await insertCandidate(c, { id: ids[g.index], fullName: g.fullName, dob: g.dob, phone: g.phone, whatsappOptIn: g.whatsappOptIn,
          districtPrefs: g.districtPrefs, needsGroundFloor: g.needsGroundFloor, needsScribe: g.needsScribe, feeWaiver: g.feeWaiver,
          deptCode: g.deptCode, appliedAt: new Date(base + g.appliedAtOffsetSec * 1000), photoKey: b.withPhotos ? `candidates/${ids[g.index]}/v1.png` : null,
          seedPrepaid: g.prepaid && !g.feeWaiver });
      }
    });
  }
  // The first seeded candidate gets the demo candidate login.
  const hash = await bcrypt.hash(DEMO_CANDIDATE.password, 8);
  await pool.query(`insert into users (id, email, password_hash, role, name, candidate_id) values ($1,$2,$3,'candidate',$4,$5)
     on conflict (email) do update set candidate_id = excluded.candidate_id, name = excluded.name`,
    [randomUUID(), DEMO_CANDIDATE.email, hash, gen[0].fullName, ids[0]]);
  log.info('seeded candidates', { count: gen.length });
  res.json({ seeded: gen.length, firstCandidateId: ids[0] });
}));

/** Deterministic UUID from (seed, index), so runs from the same seed have the same IDs. */
function uuidFromSeed(seed: number, i: number) {
  const h = createHash('sha256').update(`candidate:${seed}:${i}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

app.post('/internal/token', requireInternal, ah(async (req, res) => {
  const b = z.object({ candidateId: z.string().uuid().optional(), role: z.string().optional(), deptCode: z.string().optional() }).parse(req.body);
  if (b.candidateId) {
    const r = await pool.query('select full_name from candidates where id = $1', [b.candidateId]);
    if (!r.rowCount) throw new HttpError(404, 'no such candidate');
    return res.json({ token: signToken({ sub: b.candidateId, role: 'candidate', name: r.rows[0].full_name, candidateId: b.candidateId }) });
  }
  res.json({ token: signToken({ sub: `runner-${b.role}`, role: (b.role ?? 'ops') as any, name: `runner (${b.role})`, deptCode: b.deptCode, hubId: 'ALL' }) });
}));

/** Scenario 17: behave like an old registration build that only knows candidate.registered v1. */
app.post('/internal/register-legacy-v1', requireInternal, ah(async (req, res) => {
  const b = RegisterBody.omit({ email: true, password: true }).parse(req.body);
  const id = randomUUID();
  const out = await withTx(pool, async (c) => {
    const r = await c.query(`insert into candidates (id, roll_number, full_name, dob, phone, whatsapp_opt_in, district_prefs, needs_ground_floor, needs_scribe, fee_waiver, dept_code, applied_at)
       values ($1, '26' || lpad(nextval('roll_seq')::text, 6, '0'), $2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning roll_number`,
      [id, b.fullName, b.dob, b.phone, b.whatsappOptIn, b.districtPrefs, b.needsGroundFloor, b.needsScribe, b.feeWaiver, b.deptCode, clock.now()]);
    const v1 = { candidateId: id, rollNumber: r.rows[0].roll_number, name: b.fullName, phone: b.phone, dob: b.dob, districtPrefs: b.districtPrefs,
      needsGroundFloor: b.needsGroundFloor, needsScribe: b.needsScribe, feeWaiver: b.feeWaiver, deptCode: b.deptCode, appliedAt: clock.now().toISOString(), photoKey: null, photoVersion: 0, seedPrepaid: true };
    await emitEvent(c, 'candidate.registered', 1, v1, { key: id });
    return { candidateId: id, rollNumber: r.rows[0].roll_number };
  });
  res.json(out);
}));

app.get('/internal/candidates', requireInternal, ah(async (req, res) => {
  const limit = Math.min(1_000_000, Number(req.query.limit ?? 1_000_000));
  const r = await pool.query(`select id, roll_number, full_name, dob, phone, whatsapp_opt_in, fee_waiver, fee_status, needs_ground_floor, needs_scribe, dept_code,
     photo_version, centre_code, shift from candidates order by applied_at limit $1`, [limit]);
  res.json(r.rows);
}));

app.put('/internal/candidates/:id/photo', requireInternal, ah(async (req, res) => {
  res.json(await updatePhoto(req.params.id as string, placeholderPhoto(req.params.id as string, Date.now())));
}));

app.post('/internal/reset', requireInternal, ah(async (_req, res) => {
  if (!(await import('../../common/config.ts')).config.allowReset) throw new HttpError(403, 'reset disabled');
  await pool.query("truncate candidates, outbox, processed_messages; delete from users where role = 'candidate'; alter sequence roll_seq restart with 1");
  await purgeQueues([QUEUES.registrationEvents.name]);
  res.json({ ok: true });
}));

// ---- events consumed ------------------------------------------------------------
await consume(QUEUES.registrationEvents, async (msg) => {
  await withInbox(pool, 'registration', msg.id, async (c) => {
    const d = msg.data;
    if (msg.type === 'payment.fee_settled') {
      await c.query('update candidates set fee_status = $2 where id = $1', [d.candidateId, d.waived ? 'waived' : 'paid']);
    } else if (msg.type === 'allocation.seat_assigned') {
      // Out-of-order safe: only apply a newer allocation version.
      await c.query(`update candidates set centre_code = $2, shift = $3, alloc_version = $4
         where id = $1 and coalesce(alloc_version, 0) < $4`, [d.candidateId, d.centreCode, d.shift, d.version]);
    } else if (msg.type === 'admitcard.generated') {
      await c.query('update candidates set admit_card_version = greatest(coalesce(admit_card_version, 0), $2) where id = $1', [d.candidateId, d.version]);
    }
  });
});

listen(app);
