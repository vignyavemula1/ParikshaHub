import { bootstrap } from '../../common/service.ts';
import { consume } from '../../common/rabbit.ts';
import { QUEUES } from '../../common/topology.ts';
import { withTx } from '../../common/tx.ts';
import { emitEvent } from '../../common/outbox.ts';
import { clock } from '../../common/clock.ts';
import { BUCKETS, getObject, putObject } from '../../common/s3.ts';
import { log } from '../../common/logger.ts';
import { faults } from '../../common/faults.ts';
import { renderPdf } from './cards.ts';

// Admit card worker. Scale it with `docker compose up --scale admitcard-worker=N`.
// Safe under crashes and redelivery:
//  - the job names (candidate, version); a job for a card that is no longer
//    'pending' (already generated, or revoked by a newer version) is acknowledged and skipped
//  - the PDF object key is deterministic (cards/<candidate>/v<version>.pdf): a
//    retry after a crash overwrites the same object, never creating a second card
//  - status pending -> generated is a conditional UPDATE, so only one worker wins
// A killed worker never acks its in-flight jobs; RabbitMQ redelivers them to the
// remaining workers, so the run finishes with no gaps and no duplicates (scenario 4).
const { sdb } = await bootstrap({ db: 'admitcard', relay: false, poolSize: 5 });
const pool = sdb!.pool;
const verifyBase = process.env.PUBLIC_BASE_URL ?? 'http://localhost:8080';
const workerId = process.env.WORKER_ID ?? `admitcard-worker-${process.pid}`;

await consume(QUEUES.admitcardGenerate, async (msg) => {
  const { candidateId, version } = msg.data;
  const r = await pool.query('select * from admit_cards where candidate_id = $1 and version = $2', [candidateId, version]);
  const card = r.rows[0];
  if (!card || card.status !== 'pending') return; // stale or duplicate job
  await pool.query('update admit_cards set attempts = attempts + 1 where candidate_id = $1 and version = $2', [candidateId, version]);
  const f = await faults.get<any>('admitcard');
  if (f.slowMs) await new Promise((r) => setTimeout(r, f.slowMs)); // fault switch: slow generation (scenarios 5, 6)
  const photo = card.snapshot.photoKey ? await getObject(BUCKETS.photos, card.snapshot.photoKey).catch(() => null) : null;
  const pdf = await renderPdf(card, photo, verifyBase);
  const key = `cards/${candidateId}/v${version}.pdf`;
  await putObject(BUCKETS.admitCards, key, pdf, 'application/pdf');
  await withTx(pool, async (c) => {
    const u = await c.query(`update admit_cards set status = 'generated', object_key = $3, generated_at = $4
       where candidate_id = $1 and version = $2 and status = 'pending' returning token, snapshot`, [candidateId, version, key, clock.now()]);
    if (!u.rowCount) return; // revoked while we were rendering: the newer version's job will handle it
    const s = u.rows[0].snapshot;
    await emitEvent(c, 'admitcard.generated', 1, {
      candidateId, version, token: u.rows[0].token, objectKey: key, rollNumber: s.rollNumber, centreCode: s.centreCode, centreName: s.centreName,
      district: s.district, shift: s.shift, seatNo: s.seatNo, examAt: s.examAt, photoVersion: s.photoVersion, generatedBy: workerId,
    }, { key: candidateId });
  });
}, { prefetch: Number(process.env.ADMITCARD_PREFETCH ?? 8) });
log.info('admit card worker ready', { workerId });
