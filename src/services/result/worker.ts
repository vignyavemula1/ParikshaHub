import { createHmac } from 'node:crypto';
import { bootstrap } from '../../common/service.ts';
import { clock } from '../../common/clock.ts';
import { config } from '../../common/config.ts';
import { departmentSecret } from '../../common/domain.ts';
import { log } from '../../common/logger.ts';
import { inNewTrace } from '../../common/trace.ts';
import { withTx } from '../../common/tx.ts';
import { emitEvent } from '../../common/outbox.ts';

// Department delivery worker. Every department notification is a row in
// department_deliveries (written in the same transaction as the publication),
// so it cannot be lost. This worker POSTs due rows, signed with the department's
// secret, and retries with exponential back-off capped at 15 minutes - forever,
// until the department acknowledges. A department that is down for a day gets it
// when it comes back (scenario 14). Rows are claimed with FOR UPDATE SKIP LOCKED,
// so several workers can run side by side.
const { sdb } = await bootstrap({ db: 'result', relay: false, poolSize: 4 });
const pool = sdb!.pool;
const workerId = process.env.WORKER_ID ?? `department-worker-${process.pid}`;

export function signDepartmentPayload(deptCode: string, body: string, t: number) {
  return `t=${t},v1=${createHmac('sha256', departmentSecret(config.departmentMasterSecret, deptCode)).update(`${t}.${body}`).digest('hex')}`;
}

async function deliverDue() {
  const claimed = await withTx(pool, async (c) => {
    const r = await c.query(`select d.*, dep.endpoint_url from department_deliveries d join departments dep on dep.code = d.dept_code
       where d.status = 'pending' and d.next_attempt_at <= $1 order by d.seq limit 20 for update of d skip locked`, [clock.now()]);
    // Lease the rows for 30s so a crashed worker's rows are retried by others.
    if (r.rowCount) await c.query(`update department_deliveries set next_attempt_at = $2 where id = any($1::uuid[])`, [r.rows.map((x: any) => x.id), new Date(clock.nowMs() + 30_000)]);
    return r.rows;
  });
  for (const d of claimed) await inNewTrace(async () => {
    const body = JSON.stringify(d.payload);
    const t = clock.nowMs();
    try {
      const res = await fetch(d.endpoint_url, {
        method: 'POST', body, signal: AbortSignal.timeout(5000),
        headers: { 'content-type': 'application/json', 'x-ph-signature': signDepartmentPayload(d.dept_code, body, t), 'x-ph-delivery-id': d.id, 'x-ph-clock-now': String(t) },
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status} ${text.slice(0, 200)}`);
      const ack = (() => { try { return JSON.parse(text).ack ?? 'ok'; } catch { return 'ok'; } })();
      await withTx(pool, async (c) => {
        const u = await c.query(`update department_deliveries set status = 'delivered', ack = $2, delivered_at = $3, attempts = attempts + 1 where id = $1 and status = 'pending' returning id`, [d.id, ack, clock.now()]);
        if (u.rowCount) await emitEvent(c, 'result.department_notified', 1, { deliveryId: d.id, department: d.dept_code, revision: d.revision, ack, attempts: d.attempts + 1 }, { key: d.dept_code });
      });
    } catch (err: any) {
      const backoff = Math.min(15 * 60_000, 2_000 * 2 ** Math.min(d.attempts, 10));
      await pool.query(`update department_deliveries set attempts = attempts + 1, last_error = $2, next_attempt_at = $3 where id = $1`, [d.id, String(err?.message).slice(0, 300), new Date(clock.nowMs() + backoff)]);
      if (d.attempts === 3) log.warn('department delivery failing', { dept: d.dept_code, revision: d.revision, err: err?.message });
    }
  });
  return claimed.length;
}

const loop = async () => {
  let n = 0;
  try { n = await deliverDue(); } catch (err) { log.error('delivery loop error', { err }); }
  setTimeout(loop, n ? 50 : 1000);
};
void loop();
log.info('department delivery worker ready', { workerId });
