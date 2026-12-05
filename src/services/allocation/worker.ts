import { bootstrap } from '../../common/service.ts';
import { consume, PermanentError } from '../../common/rabbit.ts';
import { QUEUES } from '../../common/topology.ts';
import { withTx } from '../../common/tx.ts';
import { emitEvent } from '../../common/outbox.ts';
import { clock } from '../../common/clock.ts';
import { log } from '../../common/logger.ts';
import { allocate, placeIncrementally, hashAssignments, hashInput, type Assignment } from './allocator.ts';
import { loadSlots, loadApplicants, loadCurrent, applyChanges } from './store.ts';

// Allocation worker: runs full / incremental allocation and centre-cancellation
// reallocation. Runs are serialised with an advisory lock, and each run is one DB
// transaction: a crash mid-run leaves the previous allocation fully intact, and the
// job is redelivered and re-run (it is deterministic, so the outcome is the same).
const { sdb } = await bootstrap({ db: 'allocation', relay: false, poolSize: 4 });
const pool = sdb!.pool;

await consume(QUEUES.allocationRun, async (msg) => {
  const { runId } = msg.data;
  const run = (await pool.query('select * from allocation_runs where id = $1', [runId])).rows[0];
  if (!run) throw new PermanentError(`unknown run ${runId}`);
  if (run.status === 'completed') return; // redelivered after success
  await pool.query("update allocation_runs set status = 'running', started_at = $2 where id = $1", [runId, clock.now()]);
  try {
    const summary = await withTx(pool, async (c) => {
      await c.query('select pg_advisory_xact_lock(424242)');
      const slots = await loadSlots(c);
      const apps = await loadApplicants(c);
      const current = await loadCurrent(c);
      const prev = new Map(current.map((a) => [a.candidateId, a]));
      const rolls = new Map(apps.map((a) => [a.candidateId, a.rollNumber]));
      let next: Assignment[]; let unallocated: { candidateId: string; reason: string }[]; let reason: string;

      if (run.kind === 'full') {
        const r = allocate(apps, slots);
        next = r.assignments; unallocated = r.unallocated; reason = 'allocation';
      } else if (run.kind === 'incremental') {
        const todo = apps.filter((a) => !prev.has(a.candidateId));
        const r = placeIncrementally(current, todo, slots);
        next = [...current, ...r.assignments]; unallocated = r.unallocated; reason = 'late_applicant';
      } else if (run.kind === 'cancel_centre') {
        const code = run.params.centreCode as string;
        await c.query('update centre_shifts set cancelled = true where centre_code = $1', [code]);
        await c.query('update centres set cancelled_at = $2, cancel_reason = $3 where code = $1 and cancelled_at is null', [code, clock.now(), run.params.reason ?? null]);
        const fresh = await loadSlots(c);
        const cancelledSlots = new Set(fresh.filter((s) => s.cancelled).map((s) => s.id));
        const moving = new Set(current.filter((a) => cancelledSlots.has(a.slotId)).map((a) => a.candidateId));
        const todo = apps.filter((a) => moving.has(a.candidateId));
        const r = placeIncrementally(current, todo, fresh);
        next = [...current.filter((a) => !moving.has(a.candidateId)), ...r.assignments]; unallocated = r.unallocated; reason = 'centre_cancelled';
        if (unallocated.length) throw new PermanentError(`cannot reallocate ${unallocated.length} candidates: not enough free seats; centre not cancelled`);
      } else throw new PermanentError(`unknown run kind ${run.kind}`);

      const changed = next.filter((a) => {
        const p = prev.get(a.candidateId);
        return !p || p.slotId !== a.slotId || p.seatNo !== a.seatNo;
      });
      await applyChanges(c, runId, reason, changed, new Map(current.map((a) => [a.candidateId, a.version])), rolls);
      const outputHash = hashAssignments(next);
      await c.query(`update allocation_runs set status = 'completed', finished_at = $2, input_hash = $3, output_hash = $4, applicants = $5,
                     allocated = $6, unallocated = $7, changed = $8, unallocated_sample = $9 where id = $1`,
        [runId, clock.now(), hashInput(apps, slots), outputHash, apps.length, next.length, unallocated.length, changed.length, JSON.stringify(unallocated.slice(0, 50))]);
      await emitEvent(c, 'allocation.run_completed', 1, { runId, kind: run.kind, outputHash, allocated: next.length, unallocated: unallocated.length, changed: changed.length, params: run.params });
      return { allocated: next.length, changed: changed.length, unallocated: unallocated.length };
    });
    log.info('allocation run completed', { runId, kind: run.kind, ...summary });
  } catch (err: any) {
    await pool.query("update allocation_runs set status = 'failed', error = $2, finished_at = $3 where id = $1", [runId, String(err?.message), clock.now()]);
    throw err;
  }
}, { prefetch: 1 });
log.info('allocation worker ready');
