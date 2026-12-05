import { bootstrap } from '../../common/service.ts';
import { consume } from '../../common/rabbit.ts';
import { QUEUES } from '../../common/topology.ts';
import { withTx } from '../../common/tx.ts';
import { emitEvent } from '../../common/outbox.ts';
import { clock } from '../../common/clock.ts';
import { faults } from '../../common/faults.ts';
import { BUCKETS, getObject } from '../../common/s3.ts';
import { readSheet, CorruptSheetError } from '../../common/omr.ts';
import { log } from '../../common/logger.ts';
import { classify } from './sheets.ts';

// Ingest (OMR) worker: reads each uploaded sheet image.
//  - corrupt image  -> sheet marked 'corrupt', an alert event is raised, message acked.
//                      It never blocks the queue (scenario 16): it is not retried, because
//                      re-reading the same bytes cannot succeed.
//  - ambiguous marks / unreadable roll or shift -> 'needs_review' (human queue, scenario 8)
//  - readable       -> classified (attendance, duplicates, shift) and released to scoring
//  - transient failure (object store down) -> thrown -> retried with back-off -> DLQ
const { sdb } = await bootstrap({ db: 'exam', relay: false, poolSize: 5 });
const pool = sdb!.pool;

await consume(QUEUES.sheetIngest, async (msg) => {
  const { serial } = msg.data;
  const s = (await pool.query('select * from sheets where serial = $1', [serial])).rows[0];
  if (!s || s.status !== 'queued') return; // duplicate job: already ingested
  const f = await faults.get<any>('ingest');
  if (f.slowMs) await new Promise((r) => setTimeout(r, f.slowMs));
  const image = await getObject(BUCKETS.sheets, s.object_key);
  let read;
  try { read = readSheet(image); } catch (err) {
    if (!(err instanceof CorruptSheetError)) throw err;
    await withTx(pool, async (c) => {
      const u = await c.query("update sheets set status = 'corrupt', issues = $2, read_at = $3 where serial = $1 and status = 'queued' returning serial", [serial, [err.message], clock.now()]);
      if (u.rowCount) {
        await c.query(`insert into reviews (serial, reason, status) values ($1,$2,'open') on conflict do nothing`, [serial, `corrupt image: ${err.message}`]);
        await emitEvent(c, 'scan.sheet_corrupt', 1, { serial, hubId: s.hub_id, batchId: s.batch_id, reason: err.message }, { key: serial });
      }
    });
    log.warn('corrupt sheet isolated', { serial, reason: err.message });
    return;
  }
  await withTx(pool, async (c) => {
    const needsHuman = read.issues.length > 0;
    const u = await c.query(`update sheets set status = $2, roll_number = $3, shift = $4, responses = $5, issues = $6, source = 'omr', read_at = $7
       where serial = $1 and status = 'queued' returning serial`,
      [serial, needsHuman ? 'needs_review' : 'read', read.rollNumber, read.shift, read.responses, read.issues, clock.now()]);
    if (!u.rowCount) return;
    if (needsHuman) {
      await c.query(`insert into reviews (serial, reason, status) values ($1,$2,'open') on conflict (serial) do update set reason = excluded.reason, status = 'open'`, [serial, read.issues.join('; ')]);
      await emitEvent(c, 'scan.sheet_needs_review', 1, { serial, issues: read.issues }, { key: serial });
    } else {
      await classify(c, serial);
    }
  });
}, { prefetch: Number(process.env.INGEST_PREFETCH ?? 10) });
log.info('ingest worker ready');
