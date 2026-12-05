import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { bootstrap, addHealth, listen } from '../../common/service.ts';
import { createApp, ah, requireRole, requireInternal, HttpError } from '../../common/http.ts';
import { withInbox, withTx } from '../../common/tx.ts';
import { emitEvent } from '../../common/outbox.ts';
import { consume, purgeQueues } from '../../common/rabbit.ts';
import { QUEUES } from '../../common/topology.ts';
import { clock } from '../../common/clock.ts';
import { EXAM, generateKey } from '../../common/domain.ts';
import { log } from '../../common/logger.ts';
import { createScoreRun, createRenormaliseRun, finalReadiness, currentKeys } from './runs.ts';
import type { KeyEntry } from './scoring.ts';

const { sdb } = await bootstrap({ db: 'evaluation' });
const pool = sdb!.pool;
const app = createApp();
addHealth(app, sdb);
const expert = requireRole('subject_expert', 'board_admin');
const staff = requireRole('subject_expert', 'board_admin', 'ops', 'exam_controller');

for (const s of EXAM.shifts) await pool.query('insert into shift_status (shift) values ($1) on conflict do nothing', [s]);

// ---- answer keys (versioned data, never code) --------------------------------------------
app.get('/keys', ah(async (_req, res) => {
  const r = await pool.query('select shift, version, status, answers, note, published_at from answer_keys order by shift, version');
  res.json(r.rows);
}));
app.get('/keys/current', ah(async (_req, res) => {
  const k = await currentKeys(pool);
  res.json([...k].map(([shift, v]) => ({ shift, ...v })));
}));

const KeyBody = z.object({ answers: z.array(z.object({ correct: z.array(z.enum(['A', 'B', 'C', 'D'])).min(1), dropped: z.boolean().default(false) })).length(EXAM.questionsPerShift), note: z.string().optional() });
app.post('/keys/:shift/provisional', expert, ah(async (req, res) => {
  const shift = z.coerce.number().int().min(1).max(3).parse(req.params.shift);
  const b = KeyBody.parse(req.body);
  res.status(201).json(await publishKey(shift, b.answers.map((a, i) => ({ q: i + 1, ...a })), 'provisional', b.note ?? 'provisional key', req.user!.name));
}));

async function publishKey(shift: number, answers: KeyEntry[], status: 'provisional' | 'final', note: string, by: string) {
  return withTx(pool, async (c) => {
    const v = (await c.query('select coalesce(max(version),0)::int v from answer_keys where shift = $1', [shift])).rows[0].v + 1;
    await c.query('insert into answer_keys (shift, version, status, answers, note, published_by, published_at) values ($1,$2,$3,$4,$5,$6,$7)', [shift, v, status, JSON.stringify(answers), note, by, clock.now()]);
    await emitEvent(c, 'evaluation.key_published', 1, { shift, version: v, status, note }, { key: `shift-${shift}` });
    return { shift, version: v, status };
  });
}

// ---- objections (scenario 9) -----------------------------------------------------------
app.post('/objections', requireRole('candidate'), ah(async (req, res) => {
  const b = z.object({ questions: z.array(z.number().int().min(1).max(EXAM.questionsPerShift)).min(1).max(EXAM.questionsPerShift), comment: z.string().max(1000).optional() }).parse(req.body);
  const cid = req.user!.candidateId!;
  const qs = [...new Set(b.questions)].sort((x, y) => x - y);
  const out = await withTx(pool, async (c) => {
    const sheet = (await c.query(`select shift from eval_sheets where candidate_id = $1 and status = 'active'`, [cid])).rows[0];
    if (!sheet) throw new HttpError(409, 'Your answer sheet has not been processed yet');
    const key = (await currentKeys(c)).get(sheet.shift);
    if (!key || key.status !== 'provisional') throw new HttpError(409, 'Objections are only accepted against a provisional key');
    const id = randomUUID();
    try {
      for (const q of qs) await c.query('insert into objection_questions (objection_id, candidate_id, shift, question) values ($1,$2,$3,$4)', [id, cid, sheet.shift, q]);
    } catch (e: any) { if (e.code === '23505') throw new HttpError(409, 'You have already objected to one of these questions'); throw e; }
    await c.query(`insert into objections (id, candidate_id, shift, key_version, questions, comment, status, filed_at) values ($1,$2,$3,$4,$5,$6,'awaiting_payment',$7)`,
      [id, cid, sheet.shift, key.version, qs, b.comment ?? null, clock.now()]);
    await emitEvent(c, 'objection.filed', 1, { objectionId: id, candidateId: cid, shift: sheet.shift, questions: qs, keyVersion: key.version }, { key: id });
    return { objectionId: id, shift: sheet.shift, questions: qs, fee: qs.length * EXAM.objectionFeePerQuestion };
  });
  res.status(201).json(out);
}));

app.get('/objections/me', requireRole('candidate'), ah(async (req, res) => {
  res.json((await pool.query('select * from objections where candidate_id = $1 order by filed_at desc', [req.user!.candidateId])).rows);
}));

app.get('/objections/summary', staff, ah(async (req, res) => {
  const shift = z.coerce.number().int().min(1).max(3).parse(req.query.shift ?? 1);
  const key = (await currentKeys(pool)).get(shift);
  const r = await pool.query(`select oq.question, count(*)::int objections, count(*) filter (where o.status in ('paid','decided'))::int paid
      from objection_questions oq join objections o on o.id = oq.objection_id where oq.shift = $1 and o.key_version = $2 group by oq.question order by oq.question`, [shift, key?.version ?? 0]);
  const d = await pool.query('select * from question_decisions where shift = $1 and base_version = $2', [shift, key?.version ?? 0]);
  const totals = await pool.query(`select status, count(*)::int n from objections where shift = $1 group by status`, [shift]);
  res.json({ shift, key, questions: r.rows.map((q) => ({ ...q, currentAnswer: key?.answers[q.question - 1], decision: d.rows.find((x) => x.question === q.question) ?? null })), totals: totals.rows });
}));

app.post('/keys/:shift/decisions', expert, ah(async (req, res) => {
  const shift = z.coerce.number().int().min(1).max(3).parse(req.params.shift);
  const b = z.object({ question: z.number().int().min(1).max(EXAM.questionsPerShift), decision: z.enum(['upheld', 'rejected']),
    newCorrect: z.array(z.enum(['A', 'B', 'C', 'D'])).min(1).optional(), drop: z.boolean().default(false), note: z.string().max(500).optional() }).parse(req.body);
  if (b.decision === 'upheld' && !b.drop && !b.newCorrect) throw new HttpError(400, 'An upheld objection must change the answer (newCorrect) or drop the question');
  const key = (await currentKeys(pool)).get(shift);
  if (!key || key.status !== 'provisional') throw new HttpError(409, 'No provisional key for this shift');
  await pool.query(`insert into question_decisions (shift, question, base_version, decision, new_correct, dropped, note, decided_by, decided_at) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     on conflict (shift, question, base_version) do update set decision = excluded.decision, new_correct = excluded.new_correct, dropped = excluded.dropped, note = excluded.note, decided_by = excluded.decided_by, decided_at = excluded.decided_at`,
    [shift, b.question, key.version, b.decision, b.newCorrect ?? null, b.decision === 'upheld' && b.drop, b.note ?? null, req.user!.name, clock.now()]);
  res.json({ ok: true });
}));

/**
 * Publish the revised (final) key for a shift. Every paid objection must have been
 * decided. Each objection gets exactly one decision event; refunds = Rs 100 x upheld
 * questions (the payment service makes the refund exactly once). Then a new scoring
 * run over ALL shifts starts automatically, so a revised key can never be applied to
 * some shifts and not others (last year's failure).
 */
async function publishRevised(shift: number, by: string) {
  const result = await withTx(pool, async (c) => {
    await c.query('select pg_advisory_xact_lock(717171)');
    const key = (await currentKeys(c)).get(shift);
    if (!key) throw new HttpError(409, 'No key for this shift');
    if (key.status === 'final') throw new HttpError(409, 'The key for this shift is already final');
    const decisions = (await c.query('select * from question_decisions where shift = $1 and base_version = $2', [shift, key.version])).rows;
    const objected = await c.query(`select distinct oq.question from objection_questions oq join objections o on o.id = oq.objection_id
        where oq.shift = $1 and o.key_version = $2 and o.status = 'paid'`, [shift, key.version]);
    const undecided = objected.rows.map((r) => r.question).filter((q: number) => !decisions.some((d) => d.question === q));
    if (undecided.length) throw new HttpError(409, `Decide every objected question first: ${undecided.slice(0, 20).join(', ')}`);
    const answers: KeyEntry[] = key.answers.map((a) => ({ ...a }));
    const upheld = new Set<number>();
    for (const d of decisions) {
      if (d.decision !== 'upheld') continue;
      upheld.add(d.question);
      if (d.dropped) answers[d.question - 1] = { ...answers[d.question - 1], dropped: true };
      else answers[d.question - 1] = { ...answers[d.question - 1], correct: d.new_correct };
    }
    const v = key.version + 1;
    await c.query(`insert into answer_keys (shift, version, status, answers, note, published_by, published_at) values ($1,$2,'final',$3,$4,$5,$6)`,
      [shift, v, JSON.stringify(answers), `revised key: ${upheld.size} question(s) changed or dropped`, by, clock.now()]);
    await emitEvent(c, 'evaluation.key_published', 1, { shift, version: v, status: 'final', changedQuestions: [...upheld] }, { key: `shift-${shift}` });
    const objs = await c.query(`select * from objections where shift = $1 and key_version = $2 and status in ('paid','awaiting_payment') for update`, [shift, key.version]);
    let decided = 0, lapsed = 0;
    for (const o of objs.rows) {
      if (o.status === 'awaiting_payment') { await c.query("update objections set status = 'lapsed' where id = $1", [o.id]); lapsed++; continue; }
      const up = (o.questions as number[]).filter((q) => upheld.has(q));
      const refund = up.length * EXAM.objectionFeePerQuestion;
      await c.query("update objections set status = 'decided', upheld = $2, refund_amount = $3, decided_at = $4 where id = $1", [o.id, up, refund, clock.now()]);
      await emitEvent(c, 'objection.decided', 1, { objectionId: o.id, candidateId: o.candidate_id, shift, upheldQuestions: up, rejectedQuestions: (o.questions as number[]).filter((q) => !upheld.has(q)), refundAmount: refund }, { key: o.id });
      decided++;
    }
    return { shift, version: v, changedQuestions: [...upheld].sort((a, b) => a - b), objectionsDecided: decided, objectionsLapsed: lapsed };
  });
  const run = await createScoreRun(pool, `revised key for shift ${shift} (v${result.version})`);
  return { ...result, rescoringRun: run };
}
app.post('/keys/:shift/publish-revised', expert, ah(async (req, res) => res.json(await publishRevised(z.coerce.number().int().min(1).max(3).parse(req.params.shift), req.user!.name))));

// ---- runs -----------------------------------------------------------------------------
app.post('/admin/runs', requireRole('board_admin', 'subject_expert'), ah(async (req, res) => {
  const b = z.object({ requireFinal: z.boolean().default(false), reason: z.string().default('manual scoring run') }).parse(req.body ?? {});
  res.status(202).json(await createScoreRun(pool, b.reason, { requireFinal: b.requireFinal }));
}));
app.post('/admin/runs/renormalise', requireRole('board_admin'), ah(async (req, res) => {
  const b = z.object({ baseRunId: z.string().uuid().optional(), reason: z.string().min(5) }).parse(req.body);
  const base = b.baseRunId ?? (await pool.query(`select id from runs where status = 'completed' order by completed_at desc limit 1`)).rows[0]?.id;
  if (!base) throw new HttpError(409, 'no completed run to renormalise');
  res.status(202).json(await createRenormaliseRun(pool, base, b.reason));
}));
app.get('/admin/runs', staff, ah(async (_req, res) => {
  res.json((await pool.query(`select r.*, n.params norm_params from runs r left join normalisation_versions n on n.id = r.norm_version_id order by r.number desc limit 50`)).rows);
}));
app.get('/admin/readiness', staff, ah(async (_req, res) => {
  const st = await pool.query('select * from shift_status order by shift');
  const counts = await pool.query(`select shift, status, count(*)::int n from eval_sheets group by 1,2 order by 1,2`);
  res.json({ ...(await finalReadiness(pool)), shifts: st.rows, sheets: counts.rows });
}));
app.get('/admin/marks/:roll', staff, ah(async (req, res) => {
  const r = await pool.query(`select s.run_id, r.number run_number, r.kind, s.serial, s.shift, s.key_version, s.raw, s.correct, s.wrong, s.blank, s.multi, s.dropped_awarded, m.normalised, r.norm_version_id, m.explanation
     from scores s join marks m using (run_id, serial) join runs r on r.id = s.run_id where s.roll_number = $1 order by r.number`, [req.params.roll]);
  res.json(r.rows);
}));

// ---- internal ----------------------------------------------------------------------------
app.post('/internal/seed-keys', requireInternal, ah(async (req, res) => {
  const b = z.object({ seed: z.number().int() }).parse(req.body);
  const out: any[] = [];
  for (const s of EXAM.shifts) out.push(await publishKey(s, generateKey(b.seed, s).map((k, i) => ({ q: i + 1, correct: [k], dropped: false })), 'provisional', 'provisional key (seeded)', 'seed'));
  res.json(out);
}));
app.post('/internal/keys/:shift/decisions', requireInternal, ah(async (req, res) => {
  const shift = Number(req.params.shift); const key = (await currentKeys(pool)).get(shift)!;
  for (const d of req.body.decisions as any[]) {
    await pool.query(`insert into question_decisions (shift, question, base_version, decision, new_correct, dropped, note, decided_by) values ($1,$2,$3,$4,$5,$6,$7,'runner')
       on conflict (shift, question, base_version) do update set decision = excluded.decision, new_correct = excluded.new_correct, dropped = excluded.dropped`,
      [shift, d.question, key.version, d.decision, d.newCorrect ?? null, !!d.drop, d.note ?? null]);
  }
  res.json({ ok: true });
}));
app.post('/internal/keys/:shift/publish-revised', requireInternal, ah(async (req, res) => res.json(await publishRevised(Number(req.params.shift), 'runner'))));
app.post('/internal/runs', requireInternal, ah(async (req, res) => {
  if (req.body?.renormaliseFrom) return res.json(await createRenormaliseRun(pool, req.body.renormaliseFrom, req.body.reason ?? 'renormalise'));
  res.json(await createScoreRun(pool, req.body?.reason ?? 'runner', { requireFinal: !!req.body?.requireFinal }));
}));
app.get('/internal/runs/:id', requireInternal, ah(async (req, res) => res.json((await pool.query('select * from runs where id = $1', [req.params.id])).rows[0] ?? null)));
app.get('/internal/invariants', requireInternal, ah(async (req, res) => {
  const runId = req.query.runId ? String(req.query.runId) : (await pool.query(`select id from runs where status = 'completed' order by completed_at desc limit 1`)).rows[0]?.id;
  if (!runId) return res.json({ runId: null });
  const run = (await pool.query('select * from runs where id = $1', [runId])).rows[0];
  const dup = await pool.query(`select serial, count(*)::int from scores where run_id = $1 group by 1 having count(*) > 1`, [runId]); // impossible by PK; checked anyway
  const counts = await pool.query(`select (select count(*) from scores where run_id = $1)::int scores, (select count(*) from marks where run_id = $1)::int marks,
      (select count(*) from run_tasks where run_id = $1 and status <> 'done')::int pending_tasks`, [runId]);
  // Every mark must trace to a sheet image, a key version and a normalisation version (invariant 5).
  const lineage = await pool.query(`select count(*)::int n from marks m join scores s using (run_id, serial) join eval_sheets e using (serial)
      join answer_keys k on k.shift = s.shift and k.version = s.key_version join runs r on r.id = m.run_id join normalisation_versions nv on nv.id = r.norm_version_id where m.run_id = $1`, [runId]);
  const wrongKey = await pool.query(`select count(*)::int n from scores s where run_id = $1 and key_version <> ($2::jsonb ->> s.shift::text)::int`, [runId, run.key_versions]);
  res.json({ runId, status: run.status, final: run.final, sheetCount: run.sheet_count, ...counts.rows[0], duplicateScores: dup.rowCount, marksWithFullLineage: lineage.rows[0].n, scoresWithWrongKeyVersion: wrongKey.rows[0].n });
}));
app.get('/internal/sheets/count', requireInternal, ah(async (_req, res) => res.json((await pool.query(`select count(*) filter (where status = 'active')::int active, count(*)::int total from eval_sheets`)).rows[0])));
app.post('/internal/reset', requireInternal, ah(async (_req, res) => {
  await pool.query(`truncate answer_keys, question_decisions, eval_sheets, runs, run_tasks, scores, normalisation_versions, marks, objections, objection_questions, outbox, processed_messages;
     update shift_status set closed = false, ready_count = null, checksum = null, generation = 0`);
  await pool.query('alter sequence runs_number_seq restart with 1; alter sequence normalisation_versions_id_seq restart with 1');
  await purgeQueues([QUEUES.evaluationEvents.name, QUEUES.scoringTasks.name, QUEUES.scoringFinalise.name]);
  res.json({ ok: true });
}));

// ---- events consumed ------------------------------------------------------------------------
await consume(QUEUES.evaluationEvents, async (msg) => {
  await withInbox(pool, 'evaluation', msg.id, async (c) => {
    const d = msg.data;
    if (msg.type === 'scan.sheet_ready') {
      const ins = await c.query(`insert into eval_sheets (serial, candidate_id, roll_number, shift, responses, image_key, image_sha256, source, status) values ($1,$2,$3,$4,$5,$6,$7,$8,'active')
         on conflict (serial) do update set status = 'active', responses = excluded.responses, source = excluded.source where eval_sheets.status = 'withdrawn' returning serial`,
        [d.serial, d.candidateId, d.rollNumber, d.shift, d.responses, d.imageKey, d.imageSha256, d.source]);
      if (ins.rowCount) await c.query('update shift_status set generation = generation + 1 where shift = $1', [d.shift]);
    } else if (msg.type === 'scan.sheet_withdrawn') {
      const u = await c.query(`update eval_sheets set status = 'withdrawn' where serial = $1 and status = 'active' returning shift`, [d.serial]);
      if (u.rowCount) await c.query('update shift_status set generation = generation + 1 where shift = $1', [u.rows[0].shift]);
    } else if (msg.type === 'scan.shift_closed') {
      await c.query('update shift_status set closed = true, ready_count = $2, checksum = $3 where shift = $1', [d.shift, d.readyCount, d.checksum]);
    } else if (msg.type === 'scan.scanning_reopened') {
      await c.query('update shift_status set closed = false, generation = generation + 1 where shift = $1', [d.shift]);
    } else if (msg.type === 'payment.objection_paid') {
      await c.query(`update objections set status = 'paid', paid_at = $2 where id = $1 and status = 'awaiting_payment'`, [d.objectionId, clock.now()]);
    }
  });
}, { prefetch: 50 });

log.info('evaluation service ready');
listen(app);
