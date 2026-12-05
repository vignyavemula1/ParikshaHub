import { bootstrap } from '../../common/service.ts';
import { consume, PermanentError } from '../../common/rabbit.ts';
import { QUEUES } from '../../common/topology.ts';
import { withTx } from '../../common/tx.ts';
import { enqueueJob } from '../../common/outbox.ts';
import { clock } from '../../common/clock.ts';
import { faults } from '../../common/faults.ts';
import { log } from '../../common/logger.ts';
import { scoreSheet, type KeyEntry } from './scoring.ts';
import { finaliseRun } from './runs.ts';

// Scoring worker (scale with --scale scoring-worker=N). Each job is one chunk of a run.
// A chunk is scored and committed in ONE transaction together with "task done" and
// the run's progress counter, so:
//  - a worker killed mid-chunk commits nothing; RabbitMQ redelivers the chunk (scenario 11)
//  - a redelivered chunk that was already committed is skipped (task status check)
//  - scores has PRIMARY KEY (run_id, serial): a sheet cannot be scored twice in a run
// The worker that completes the last chunk enqueues the finalise (normalisation) job.
const { sdb } = await bootstrap({ db: 'evaluation', relay: false, poolSize: 5 });
const pool = sdb!.pool;
const workerId = process.env.WORKER_ID ?? `scoring-worker-${process.pid}`;

await consume(QUEUES.scoringTasks, async (msg) => {
  const { runId, chunk } = msg.data;
  const f = await faults.get<any>('scoring');
  await withTx(pool, async (c) => {
    const task = (await c.query('select * from run_tasks where run_id = $1 and chunk = $2 for update', [runId, chunk])).rows[0];
    if (!task) throw new PermanentError(`no task ${runId}/${chunk}`);
    if (task.status === 'done') return;
    const run = (await c.query('select key_versions, status from runs where id = $1', [runId])).rows[0];
    if (run.status !== 'scoring') return;
    const keys = new Map<number, KeyEntry[]>();
    for (const [shift, version] of Object.entries(run.key_versions)) {
      keys.set(Number(shift), (await c.query('select answers from answer_keys where shift = $1 and version = $2', [shift, version])).rows[0].answers);
    }
    const sheets = await c.query(`select serial, candidate_id, roll_number, shift, responses from eval_sheets where serial = any($1::text[])`, [task.serials]);
    for (const s of sheets.rows) {
      const sc = scoreSheet(s.responses, keys.get(s.shift)!);
      await c.query(`insert into scores (run_id, serial, candidate_id, roll_number, shift, key_version, raw, correct, wrong, blank, multi, dropped_awarded, outcomes, scored_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) on conflict (run_id, serial) do nothing`,
        [runId, s.serial, s.candidate_id, s.roll_number, s.shift, run.key_versions[s.shift], sc.raw, sc.correct, sc.wrong, sc.blank, sc.multi, sc.droppedAwarded, sc.outcomes, workerId]);
    }
    if (f.slowChunkMs) await new Promise((r) => setTimeout(r, f.slowChunkMs));
    await c.query(`update run_tasks set status = 'done', done_by = $3, done_at = $4 where run_id = $1 and chunk = $2`, [runId, chunk, workerId, clock.now()]);
    const p = await c.query('update runs set done_tasks = done_tasks + 1 where id = $1 returning done_tasks, total_tasks', [runId]);
    if (p.rows[0].done_tasks === p.rows[0].total_tasks) await enqueueJob(c, QUEUES.scoringFinalise.name, { runId }, { key: runId });
  });
}, { prefetch: Number(process.env.SCORING_PREFETCH ?? 2) });

await consume(QUEUES.scoringFinalise, async (msg) => { await finaliseRun(pool, msg.data.runId); }, { prefetch: 1 });
log.info('scoring worker ready', { workerId });
