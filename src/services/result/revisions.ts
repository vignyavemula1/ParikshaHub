import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { withTx } from '../../common/tx.ts';
import { emitEvent, stageMany } from '../../common/outbox.ts';
import { makeEnvelope, routingKeyOf } from '../../common/events.ts';
import { clock } from '../../common/clock.ts';
import { log } from '../../common/logger.ts';
import { inNewTrace } from '../../common/trace.ts';
import { buildMerit } from './merit.ts';

type Exec = pg.PoolClient;

async function vacancies(c: Exec | pg.Pool) {
  return new Map<string, number>((await c.query('select code, vacancies from departments')).rows.map((r: any) => [r.code, r.vacancies]));
}

/** Join score entries with this service's own candidate projection (DOB for tie-breaks, applied department). */
export async function meritInputs(c: Exec | pg.Pool, entries: any[]) {
  const ids = entries.map((e) => e.candidateId);
  const cands = new Map((await c.query('select * from candidates where candidate_id = any($1::uuid[])', [ids])).rows.map((r: any) => [r.candidate_id, r]));
  return entries.map((e) => {
    const cd: any = cands.get(e.candidateId);
    if (!cd) throw new Error(`candidate ${e.candidateId} not yet known to the result service`);
    return { ...e, dob: cd.dob, deptCode: cd.dept_code, fullName: cd.full_name };
  });
}

/**
 * When every score batch of a FINAL run has arrived, build the merit list as a new
 * draft revision and stage it in the read model (not visible until scheduled+due).
 */
export async function maybeCreateDraft(c: Exec, runId: string) {
  const run = (await c.query('select * from runs_seen where run_id = $1 for update', [runId])).rows[0];
  if (!run || run.total === null || run.revision) return null;
  if (!run.final) return null; // provisional runs are never publishable (invariant 6)
  if ((run.received_batches ?? []).length !== run.batches) return null;
  const sc = await c.query('select entry from run_scores where run_id = $1', [runId]);
  if (sc.rowCount !== run.total) throw new Error(`run ${runId}: have ${sc.rowCount} of ${run.total} entries`);
  const inputs = await meritInputs(c, sc.rows.map((r: any) => r.entry));
  const { rows, checksum } = buildMerit(inputs, await vacancies(c));
  const prev = (await c.query(`select number from revisions where status in ('published','scheduled','draft') order by number desc limit 1`)).rows[0];
  const reason = run.completed?.reason ?? 'results';
  const ins = await c.query(`insert into revisions (run_id, status, reason, total, checksum, previous) values ($1,'draft',$2,$3,$4,$5) returning number`, [runId, reason, rows.length, checksum, prev?.number ?? null]);
  const revision = ins.rows[0].number as number;
  await c.query('update runs_seen set revision = $2 where run_id = $1', [runId, revision]);
  await insertEntries(c, revision, rows);
  // Stage the full revision in the public read model ahead of time (it stays hidden until publishAt).
  await emitEvent(c, 'result.revision_staged', 1, { revision, runId, reason, total: rows.length, checksum, previous: prev?.number ?? null }, { key: `rev-${revision}` });
  const staged: any[] = [];
  const BATCH = 500;
  for (let i = 0; i < rows.length; i += BATCH) {
    staged.push({ exchange: 'events', routingKey: routingKeyOf('result.revision_entries', 1), env: makeEnvelope('result.revision_entries', 1, {
      revision, batch: i / BATCH, entries: rows.slice(i, i + BATCH).map((r) => publicEntry(r)),
    }, { key: `rev-${revision}` }) });
  }
  await stageMany(c, staged);
  log.info('draft revision created', { revision, runId, total: rows.length });
  return revision;
}

export function publicEntry(r: { rank: number; selectedDept: string | null; entry: any }) {
  const e = r.entry;
  const ex = e.explanation;
  return {
    rollNumber: e.rollNumber, candidateId: e.candidateId, dob: e.dob, shift: e.shift, raw: e.raw, correct: e.correct, wrong: e.wrong, blank: e.blank, multi: e.multi,
    dropped: e.dropped, normalised: e.normalised, rank: r.rank, selectedDept: r.selectedDept, sheetSerial: e.serial, keyVersion: e.keyVersion, normVersionId: e.normVersionId, runId: e.runId,
    changes: ex?.changes ?? [], previous: ex ? { raw: ex.previousRaw, normalised: ex.previousNormalised, keyVersion: ex.previousKeyVersion, normVersionId: ex.previousNormVersion } : null,
    normalisationChanged: !!ex?.normalisationChanged,
  };
}

export async function insertEntries(c: Exec, revision: number, rows: { rank: number; selectedDept: string | null; entry: any }[]) {
  for (let i = 0; i < rows.length; i += 2000) {
    const part = rows.slice(i, i + 2000);
    await c.query(`insert into revision_entries (revision, candidate_id, roll_number, rank, selected_dept, entry)
       select * from unnest($1::int[], $2::uuid[], $3::text[], $4::int[], $5::text[], $6::jsonb[]) on conflict do nothing`,
      [part.map(() => revision), part.map((r) => r.entry.candidateId), part.map((r) => r.entry.rollNumber), part.map((r) => r.rank), part.map((r) => r.selectedDept), part.map((r) => JSON.stringify(r.entry))]);
  }
}

/** Publication: called by the scheduler loop once the platform clock reaches publish_at. */
export async function publishDue(pool: pg.Pool) {
  await withTx(pool, async (c) => {
    const due = await c.query(`select * from revisions where status = 'scheduled' and publish_at <= $1 order by number for update skip locked`, [clock.now()]);
    for (const rev of due.rows) await inNewTrace(async () => {
      const prev = (await c.query(`select number from revisions where status = 'published' order by number desc limit 1`)).rows[0];
      await c.query(`update revisions set status = 'superseded' where status = 'published'`);
      await c.query(`update revisions set status = 'published', published_at = $2 where number = $1`, [rev.number, rev.publish_at]);
      await emitEvent(c, 'result.revision_published', 1, { revision: rev.number, previous: prev?.number ?? null, reason: rev.reason, publishAt: rev.publish_at, total: rev.total, checksum: rev.checksum }, { key: `rev-${rev.number}` });
      // Who must be told? Everyone for the first publication; for a correction, only candidates whose result changed.
      const affected = prev
        ? (await c.query(`select n.candidate_id from revision_entries n left join revision_entries o on o.revision = $2 and o.candidate_id = n.candidate_id
             where n.revision = $1 and (o.candidate_id is null or o.rank <> n.rank or (o.entry->>'normalised') <> (n.entry->>'normalised') or coalesce(o.selected_dept,'') <> coalesce(n.selected_dept,''))`, [rev.number, prev.number])).rows
        : (await c.query('select candidate_id from revision_entries where revision = $1', [rev.number])).rows;
      const ids = affected.map((r: any) => r.candidate_id);
      const evs: any[] = [];
      for (let i = 0; i < ids.length; i += 2000) {
        evs.push({ exchange: 'events', routingKey: routingKeyOf('result.candidates_affected', 1), env: makeEnvelope('result.candidates_affected', 1, {
          revision: rev.number, kind: prev ? 'correction' : 'initial', reason: rev.reason, candidateIds: ids.slice(i, i + 2000) }, { key: `rev-${rev.number}` }) });
      }
      await stageMany(c, evs);
      await queueDepartmentDeliveries(c, rev.number, prev?.number ?? null, rev.reason);
      log.info('revision published', { revision: rev.number, affected: ids.length });
    });
  });
}

/** One signed notification per department whose selected list changed (all departments for the first publication). */
async function queueDepartmentDeliveries(c: Exec, revision: number, previous: number | null, reason: string) {
  const depts = (await c.query('select * from departments order by code')).rows;
  for (const d of depts) {
    const now = await c.query(`select roll_number, rank, entry->>'fullName' full_name, (entry->>'normalised')::numeric normalised from revision_entries where revision = $1 and selected_dept = $2 order by rank`, [revision, d.code]);
    const before = previous ? await c.query(`select roll_number from revision_entries where revision = $1 and selected_dept = $2`, [previous, d.code]) : { rows: [] as any[] };
    const nowSet = new Set(now.rows.map((r: any) => r.roll_number)); const beforeSet = new Set(before.rows.map((r: any) => r.roll_number));
    const added = [...nowSet].filter((r) => !beforeSet.has(r)); const removed = [...beforeSet].filter((r) => !nowSet.has(r));
    const rankChanged = previous ? (await c.query(`select count(*)::int n from revision_entries n join revision_entries o on o.candidate_id = n.candidate_id and o.revision = $2
        where n.revision = $1 and n.selected_dept = $3 and o.rank <> n.rank`, [revision, previous, d.code])).rows[0].n : 0;
    if (previous && !added.length && !removed.length && !rankChanged) continue; // this department is not affected
    const id = randomUUID();
    const payload = {
      deliveryId: id, type: previous ? 'selection.revised' : 'selection.published', department: d.code, revision, previousRevision: previous, reason,
      selected: now.rows.map((r: any) => ({ rollNumber: r.roll_number, name: r.full_name, rank: r.rank, normalised: Number(r.normalised) })), added, removed,
    };
    await c.query(`insert into department_deliveries (id, dept_code, revision, payload, status, next_attempt_at) values ($1,$2,$3,$4,'pending',$5) on conflict do nothing`, [id, d.code, revision, payload, clock.now()]);
  }
}
