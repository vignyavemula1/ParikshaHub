import { randomUUID, createHash } from 'node:crypto';
import type pg from 'pg';
import { withTx } from '../../common/tx.ts';
import { emitEvent, enqueueJob, stageMany } from '../../common/outbox.ts';
import { makeEnvelope, routingKeyOf } from '../../common/events.ts';
import { QUEUES } from '../../common/topology.ts';
import { clock } from '../../common/clock.ts';
import { faults } from '../../common/faults.ts';
import { log } from '../../common/logger.ts';
import { EXAM } from '../../common/domain.ts';
import { HttpError } from '../../common/http.ts';
import { stats, normalise, explainChange, type KeyEntry } from './scoring.ts';

const CHUNK = Number(process.env.SCORING_CHUNK ?? 250);
type Exec = pg.PoolClient;

export async function currentKeys(c: Exec | pg.Pool): Promise<Map<number, { version: number; status: string; answers: KeyEntry[] }>> {
  const r = await c.query(`select distinct on (shift) shift, version, status, answers from answer_keys order by shift, version desc`);
  return new Map(r.rows.map((x: any) => [x.shift, { version: x.version, status: x.status, answers: x.answers }]));
}

/**
 * Is the platform ready for a FINAL run? All three shifts closed by the exam service,
 * every released sheet received here (count matches the closure), and every shift's
 * key is final. Invariant 6 hangs on this check.
 */
export async function finalReadiness(c: Exec | pg.Pool) {
  const keys = await currentKeys(c);
  const st = await c.query('select * from shift_status order by shift');
  const counts = await c.query(`select shift, count(*)::int n from eval_sheets where status = 'active' group by shift`);
  const n = new Map(counts.rows.map((r: any) => [r.shift, r.n]));
  const reasons: string[] = [];
  for (const s of EXAM.shifts) {
    const row = st.rows.find((r: any) => r.shift === s);
    if (!row?.closed) reasons.push(`shift ${s}: scanning not closed`);
    else if ((n.get(s) ?? 0) !== row.ready_count) reasons.push(`shift ${s}: ${n.get(s) ?? 0} sheets received, closure says ${row.ready_count}`);
    if (keys.get(s)?.status !== 'final') reasons.push(`shift ${s}: answer key not final`);
  }
  return { ready: reasons.length === 0, reasons };
}

/** Create a scoring run over every active sheet with the current keys. */
export async function createScoreRun(pool: pg.Pool, reason: string, opts: { requireFinal?: boolean } = {}) {
  return withTx(pool, async (c) => {
    await c.query('select pg_advisory_xact_lock(616161)');
    const keys = await currentKeys(c);
    for (const s of EXAM.shifts) if (!keys.get(s)) throw new HttpError(409, `no answer key for shift ${s}`);
    const readiness = await finalReadiness(c);
    if (opts.requireFinal && !readiness.ready) throw new HttpError(409, 'not ready for a final run', readiness.reasons);
    const sheets = await c.query(`select serial from eval_sheets where status = 'active' order by serial`);
    const gens = await c.query('select shift, generation from shift_status');
    const id = randomUUID();
    const serials = sheets.rows.map((r: any) => r.serial as string);
    const chunks: string[][] = [];
    for (let i = 0; i < serials.length; i += CHUNK) chunks.push(serials.slice(i, i + CHUNK));
    const keyVersions = Object.fromEntries([...keys].map(([s, k]) => [s, k.version]));
    await c.query(`insert into runs (id, kind, status, final, key_versions, generations, reason, sheet_count, total_tasks) values ($1,'score','scoring',$2,$3,$4,$5,$6,$7)`,
      [id, readiness.ready, keyVersions, Object.fromEntries(gens.rows.map((g: any) => [g.shift, g.generation])), reason, serials.length, chunks.length]);
    const rows: any[] = [];
    for (let i = 0; i < chunks.length; i++) {
      await c.query(`insert into run_tasks (run_id, chunk, serials, status) values ($1,$2,$3,'pending')`, [id, i, chunks[i]]);
      rows.push({ exchange: 'jobs', routingKey: QUEUES.scoringTasks.name, env: makeEnvelope(`job.${QUEUES.scoringTasks.name}`, 1, { runId: id, chunk: i }, { key: id }) });
    }
    await stageMany(c, rows);
    if (!chunks.length) await enqueueJob(c, QUEUES.scoringFinalise.name, { runId: id }, { key: id });
    await emitEvent(c, 'evaluation.run_started', 1, { runId: id, kind: 'score', final: readiness.ready, keyVersions, sheets: serials.length, tasks: chunks.length, reason }, { key: id });
    log.info('scoring run created', { runId: id, sheets: serials.length, tasks: chunks.length, final: readiness.ready });
    return { runId: id, sheets: serials.length, tasks: chunks.length, final: readiness.ready, notFinalBecause: readiness.reasons };
  });
}

/** Re-normalise an existing run's raw scores (no re-scoring), e.g. to correct a normalisation error. */
export async function createRenormaliseRun(pool: pg.Pool, baseRunId: string, reason: string) {
  return withTx(pool, async (c) => {
    const base = (await c.query('select * from runs where id = $1', [baseRunId])).rows[0];
    if (!base || base.status !== 'completed') throw new HttpError(409, 'base run must be completed');
    const id = randomUUID();
    await c.query(`insert into runs (id, kind, status, final, key_versions, generations, base_run_id, reason, sheet_count, total_tasks, done_tasks)
       values ($1,'renormalise','scoring',$2,$3,$4,$5,$6,$7,0,0)`, [id, base.final, base.key_versions, base.generations, baseRunId, reason, base.sheet_count]);
    // The raw marks are carried over unchanged (same key versions): lineage stays explicit per run.
    await c.query(`insert into scores (run_id, serial, candidate_id, roll_number, shift, key_version, raw, correct, wrong, blank, multi, dropped_awarded, outcomes, scored_by)
       select $1, serial, candidate_id, roll_number, shift, key_version, raw, correct, wrong, blank, multi, dropped_awarded, outcomes, $3 from scores where run_id = $2::uuid`, [id, baseRunId, `carried-over:${baseRunId}`]);
    await enqueueJob(c, QUEUES.scoringFinalise.name, { runId: id }, { key: id });
    await emitEvent(c, 'evaluation.run_started', 1, { runId: id, kind: 'renormalise', baseRunId, final: base.final, reason }, { key: id });
    return { runId: id };
  });
}

/**
 * Finalise: compute normalisation from the run's raw scores, write marks with lineage
 * and per-question explanations, and announce the results in batches + run_completed.
 * Runs in one transaction; if it crashes, nothing is half-written and the job is retried.
 */
export async function finaliseRun(pool: pg.Pool, runId: string) {
  await withTx(pool, async (c) => {
    const run = (await c.query('select * from runs where id = $1 for update', [runId])).rows[0];
    if (!run || run.status !== 'scoring') return;
    const sc = await c.query(`select s.*, e.responses, e.image_key, e.image_sha256 from scores s join eval_sheets e using (serial) where s.run_id = $1 order by s.serial`, [runId]);
    if (sc.rowCount !== run.sheet_count) throw new Error(`run ${runId}: ${sc.rowCount} scores for ${run.sheet_count} sheets; not finalising`);
    const rows = sc.rows.map((r: any) => ({ ...r, rawN: Number(r.raw) }));
    const f = await faults.get<any>('evaluation');
    const shiftStats: Record<number, ReturnType<typeof stats>> = {};
    for (const s of EXAM.shifts) {
      shiftStats[s] = stats(rows.filter((r) => r.shift === s).map((r) => r.rawN));
      // Fault injection for scenario 14: a deliberate normalisation bug for one shift.
      if (f.normalisationBug && f.normalisationBug.shift === s) shiftStats[s] = { ...shiftStats[s], mean: shiftStats[s].mean + (f.normalisationBug.meanOffset ?? 5) };
    }
    const overall = stats(rows.map((r) => r.rawN));
    const nv = await c.query(`insert into normalisation_versions (run_id, method, params) values ($1, 'zscore-population-v1', $2) returning id`,
      [runId, { shifts: shiftStats, overall, formula: '(raw - shift_mean) / shift_sd * overall_sd + overall_mean, rounded half away from zero to 2dp', injectedFault: f.normalisationBug ?? null }]);
    const normVersionId = nv.rows[0].id as number;

    // What to compare against, per shift, to explain "why did my marks change": the most recent
    // completed run that used a DIFFERENT key version for that shift (e.g. the provisional key).
    // For a re-normalisation (same keys) it is the base run that was re-normalised.
    const done = (await c.query(`select id, key_versions, norm_version_id from runs where status in ('completed','superseded') and completed_at is not null order by completed_at desc`)).rows;
    const prevByShift = new Map<number, any>();
    for (const s of EXAM.shifts) {
      const p = run.base_run_id ? done.find((r: any) => r.id === run.base_run_id)
        : done.find((r: any) => r.key_versions[s] !== run.key_versions[s]) ?? done[0];
      if (p) prevByShift.set(s, p);
    }
    const prev = done[0];
    const prevScores = new Map<string, any>(); // `${runId}:${serial}` -> previous score
    const keysByVersion = new Map<string, KeyEntry[]>();
    const loadKey = async (shift: number, version: number) => {
      const k = `${shift}:${version}`;
      if (!keysByVersion.has(k)) keysByVersion.set(k, (await c.query('select answers from answer_keys where shift = $1 and version = $2', [shift, version])).rows[0].answers);
      return keysByVersion.get(k)!;
    };
    for (const p of new Set(prevByShift.values())) {
      const ps = await c.query(`select s.serial, s.raw, s.outcomes, s.key_version, m.normalised from scores s join marks m using (run_id, serial) where s.run_id = $1`, [p.id]);
      for (const x of ps.rows) prevScores.set(`${p.id}:${x.serial}`, x);
    }

    const entries: any[] = [];
    const markRows: [string, string, string, number, any][] = [];
    for (const r of rows) {
      const normalised = normalise(r.rawN, shiftStats[r.shift], overall);
      const pr = prevByShift.get(r.shift);
      const p = pr ? prevScores.get(`${pr.id}:${r.serial}`) : undefined;
      let explanation: any = null;
      if (p) {
        const changes = p.outcomes !== r.outcomes ? explainChange(r.responses, { outcomes: p.outcomes, key: await loadKey(r.shift, p.key_version) }, { outcomes: r.outcomes, key: await loadKey(r.shift, r.key_version) }) : [];
        explanation = { previousRunId: pr.id, previousRaw: Number(p.raw), previousNormalised: Number(p.normalised), previousKeyVersion: p.key_version, previousNormVersion: pr.norm_version_id, changes,
          normalisationChanged: pr.norm_version_id !== normVersionId };
      }
      markRows.push([runId, r.serial, r.candidate_id, normalised, explanation]);
      entries.push({ candidateId: r.candidate_id, rollNumber: r.roll_number, serial: r.serial, imageKey: r.image_key, imageSha256: r.image_sha256, shift: r.shift,
        raw: r.rawN, correct: r.correct, wrong: r.wrong, blank: r.blank, multi: r.multi, dropped: r.dropped_awarded, normalised,
        keyVersion: r.key_version, normVersionId, runId, explanation });
    }
    for (let i = 0; i < markRows.length; i += 2000) {
      const part = markRows.slice(i, i + 2000);
      await c.query(`insert into marks (run_id, serial, candidate_id, normalised, explanation)
         select * from unnest($1::uuid[], $2::text[], $3::uuid[], $4::numeric[], $5::jsonb[])`,
        [part.map((m) => m[0]), part.map((m) => m[1]), part.map((m) => m[2]), part.map((m) => m[3]), part.map((m) => (m[4] ? JSON.stringify(m[4]) : null))]);
    }
    const checksum = createHash('sha256').update(entries.map((e) => `${e.serial}:${e.raw}:${e.normalised}`).join('\n')).digest('hex');
    // Final only if nothing changed underneath since the run started (sheet withdrawn, shift reopened...).
    const gens = await c.query('select shift, generation, closed from shift_status');
    const unchanged = gens.rows.every((g: any) => run.generations[g.shift] === g.generation && g.closed);
    const final = run.final && unchanged;
    const batches: any[] = [];
    const BATCH = 500;
    for (let i = 0; i < entries.length; i += BATCH) {
      batches.push({ exchange: 'events', routingKey: routingKeyOf('evaluation.scores_batch', 1),
        env: makeEnvelope('evaluation.scores_batch', 1, { runId, batch: i / BATCH, batches: Math.ceil(entries.length / BATCH), entries: entries.slice(i, i + BATCH) }, { key: runId }) });
    }
    await stageMany(c, batches);
    await c.query(`update runs set status = 'completed', completed_at = $2, norm_version_id = $3, final = $4 where id = $1`, [runId, clock.now(), normVersionId, final]);
    await c.query(`update runs set status = 'superseded' where status = 'completed' and id <> $1`, [runId]);
    await emitEvent(c, 'evaluation.run_completed', 1, {
      runId, kind: run.kind, final, keyVersions: run.key_versions, normVersionId, total: entries.length, batches: batches.length, checksum, reason: run.reason,
      previousRunId: prev?.id ?? null, normalisation: { shifts: shiftStats, overall },
    }, { key: runId });
    log.info('run finalised', { runId, total: entries.length, final });
  });
}
