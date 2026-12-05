import { z } from 'zod';
import { bootstrap, addHealth, listen } from '../../common/service.ts';
import { createApp, ah, requireRole, requireInternal } from '../../common/http.ts';
import { withInbox, withTx } from '../../common/tx.ts';
import { consume, purgeQueues } from '../../common/rabbit.ts';
import { QUEUES } from '../../common/topology.ts';
import { upcast } from '../../common/events.ts';
import { clock } from '../../common/clock.ts';
import { BUCKETS, ensureBucket, objectExists } from '../../common/s3.ts';
import { enqueueJob } from '../../common/outbox.ts';
import { reissue, bulkQueue, PRIORITY } from './cards.ts';

const { sdb } = await bootstrap({ db: 'admitcard' });
const pool = sdb!.pool;
await ensureBucket(BUCKETS.admitCards);
const app = createApp();
addHealth(app, sdb);
const staff = requireRole('board_admin', 'exam_controller', 'ops');

const isReleased = async (c: { query: any }) => (await c.query("select value from settings where key = 'released'")).rows[0]?.value === true;

app.post('/admin/release', requireRole('board_admin', 'exam_controller'), ah(async (_req, res) => {
  const queued = await withTx(pool, async (c) => {
    await c.query('select pg_advisory_xact_lock(515151)');
    await c.query("insert into settings (key, value) values ('released', 'true') on conflict (key) do update set value = 'true'");
    return bulkQueue(c);
  });
  res.status(202).json({ queued });
}));

app.get('/admin/stats', staff, ah(async (_req, res) => {
  const r = await pool.query(`select status, priority, count(*)::int n from admit_cards group by status, priority order by status, priority`);
  const totals = await pool.query(`select (select count(*) from seat_proj)::int seated,
      (select count(*) from admit_cards where status = 'generated')::int generated,
      (select count(*) from admit_cards where status = 'pending')::int pending,
      (select count(*) from admit_cards where status = 'revoked')::int revoked,
      (select min(queued_at) from admit_cards where status = 'pending') oldest_pending`);
  res.json({ released: await isReleased(pool), ...totals.rows[0], breakdown: r.rows });
}));

app.get('/admin/cards', staff, ah(async (req, res) => {
  const status = req.query.status ? String(req.query.status) : null;
  const roll = req.query.roll ? String(req.query.roll) : null;
  const r = await pool.query(`select candidate_id, version, status, priority, reason, queued_at, generated_at, revoked_at, revoke_reason, snapshot->>'rollNumber' roll_number,
      snapshot->>'centreCode' centre_code, (snapshot->>'shift')::int shift, (snapshot->>'photoVersion')::int photo_version
     from admit_cards where ($1::text is null or status = $1) and ($2::text is null or snapshot->>'rollNumber' = $2) order by seq desc limit 100`, [status, roll]);
  res.json(r.rows);
}));

/** Operator action: re-enqueue pending cards (jobs are idempotent, so duplicates are harmless). */
app.post('/admin/requeue-pending', requireRole('board_admin', 'ops'), ah(async (_req, res) => {
  const n = await withTx(pool, async (c) => {
    const r = await c.query(`select candidate_id, version, priority from admit_cards where status = 'pending'`);
    for (const x of r.rows) await enqueueJob(c, QUEUES.admitcardGenerate.name, { candidateId: x.candidate_id, version: x.version }, { priority: x.priority });
    return r.rowCount;
  });
  res.json({ requeued: n });
}));

// ---- internal -------------------------------------------------------------------------
app.get('/internal/invariants', requireInternal, ah(async (req, res) => {
  const released = await isReleased(pool);
  const multiLive = await pool.query(`select candidate_id from admit_cards where status in ('pending','generated') group by 1 having count(*) > 1`);
  const missing = released ? await pool.query(`select s.candidate_id from seat_proj s where not exists
      (select 1 from admit_cards a where a.candidate_id = s.candidate_id and a.status = 'generated')`) : { rows: [] as any[] };
  // A live card printed from an older seat or photo than the current one = last year's "old photo" bug.
  const stale = await pool.query(`select a.candidate_id from admit_cards a join seat_proj s using (candidate_id) join candidate_proj p using (candidate_id)
      where a.status = 'generated' and ((a.snapshot->>'allocVersion')::int <> s.alloc_version or (a.snapshot->>'photoVersion')::int <> p.photo_version)`);
  const versions = await pool.query(`select count(*)::int total, count(distinct (candidate_id, version))::int distinct_versions from admit_cards`);
  let missingObjects = 0;
  if (req.query.checkObjects) {
    const sample = await pool.query(`select object_key from admit_cards where status = 'generated' order by random() limit 50`);
    for (const r of sample.rows) if (!(await objectExists(BUCKETS.admitCards, r.object_key))) missingObjects++;
  }
  const seated = (await pool.query('select count(*)::int n from seat_proj')).rows[0].n;
  res.json({ released, seated, multipleLiveCards: multiLive.rows.length, seatedWithoutGeneratedCard: missing.rows.length, staleLiveCards: stale.rows.length,
    pending: (await pool.query(`select count(*)::int n from admit_cards where status = 'pending'`)).rows[0].n, ...versions.rows[0], missingObjects });
}));

app.get('/internal/cards', requireInternal, ah(async (req, res) => {
  const r = await pool.query('select candidate_id, version, status, priority, token, object_key, reason, seq, queued_at, generated_at, attempts from admit_cards where ($1::uuid is null or candidate_id = $1) order by seq',
    [req.query.candidateId ?? null]);
  res.json(r.rows);
}));

app.get('/internal/candidate/:id', requireInternal, ah(async (req, res) => res.json((await pool.query('select * from candidate_proj where candidate_id = $1', [req.params.id])).rows[0] ?? null)));
app.post('/internal/reset', requireInternal, ah(async (_req, res) => {
  await pool.query('truncate candidate_proj, seat_proj, admit_cards, settings, outbox, processed_messages');
  await purgeQueues([QUEUES.admitcardEvents.name, QUEUES.admitcardGenerate.name]);
  res.json({ ok: true });
}));

void z;

// ---- events consumed --------------------------------------------------------------------
await consume(QUEUES.admitcardEvents, async (msg) => {
  await withInbox(pool, 'admitcard', msg.id, async (c) => {
    const d = msg.data;
    if (msg.type === 'candidate.registered') {
      // On v2; v1 messages (dual-published, or from a producer still on v1) are upcast. Inserts are idempotent.
      Object.assign(d, upcast(msg.type, msg.version, msg.data, 2));
      await c.query(`insert into candidate_proj (candidate_id, roll_number, full_name, dob, photo_key, photo_version) values ($1,$2,$3,$4,$5,$6)
         on conflict (candidate_id) do nothing`, [d.candidateId, d.rollNumber, d.fullName, d.dob, d.photoKey, d.photoVersion ?? 0]);
    } else if (msg.type === 'candidate.photo_updated') {
      const u = await c.query(`update candidate_proj set photo_key = $2, photo_version = $3 where candidate_id = $1 and photo_version < $3 returning candidate_id`,
        [d.candidateId, d.photoKey, d.photoVersion]);
      if (!u.rowCount) return; // older or duplicate photo event
      // Scenario 5: only this candidate's card is regenerated, at top priority (jumps the bulk run).
      if (await isReleased(c)) await reissue(c, d.candidateId, 'photo_updated', PRIORITY.reissue);
    } else if (msg.type === 'allocation.seat_assigned') {
      const prev = await c.query('select alloc_version from seat_proj where candidate_id = $1', [d.candidateId]);
      if (prev.rowCount && prev.rows[0].alloc_version >= d.version) return; // out-of-order / duplicate
      await c.query(`insert into seat_proj (candidate_id, centre_code, centre_name, district, shift, seat_no, ground_floor, scribe, exam_at, alloc_version)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         on conflict (candidate_id) do update set centre_code = excluded.centre_code, centre_name = excluded.centre_name, district = excluded.district,
           shift = excluded.shift, seat_no = excluded.seat_no, ground_floor = excluded.ground_floor, scribe = excluded.scribe, exam_at = excluded.exam_at, alloc_version = excluded.alloc_version`,
        [d.candidateId, d.centreCode, d.centreName, d.district, d.shift, d.seatNo, d.groundFloor, d.scribe, d.examAt, d.version]);
      if (await isReleased(c)) await reissue(c, d.candidateId, d.reason === 'centre_cancelled' ? 'centre_cancelled' : 'seat_changed', prev.rowCount ? PRIORITY.reissue : PRIORITY.newSeat);
    }
  });
}, { prefetch: 20 });

void clock;
listen(app);
