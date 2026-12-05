import type express from 'express';
import { createHmac, timingSafeEqual, randomUUID } from 'node:crypto';
import { redis } from '../common/redis.ts';
import { faults } from '../common/faults.ts';
import { config } from '../common/config.ts';
import { ah } from '../common/http.ts';
import { departmentSecret } from '../common/domain.ts';

// Recruiting department endpoint simulator (40 departments).
// It verifies every notification exactly the way docs/events.md tells a real
// department to: signature header "t=<unix ms>,v1=<hex>" where
//   v1 = HMAC-SHA256(departmentSecret, `${t}.${rawBody}`)
// and rejects stale timestamps (> 5 minutes) to stop replays of captured requests.
// Fault switches (faults area "departments"): down: ["DEP03", ...]  -> HTTP 503
export function verifyDepartmentSignature(deptCode: string, raw: string, header: string | undefined, nowMs = Date.now()) {
  if (!header) return false;
  const parts = Object.fromEntries(header.split(',').map((kv) => kv.split('=') as [string, string]));
  const t = Number(parts.t); if (!t || Math.abs(nowMs - t) > 5 * 60_000) return false;
  const expected = createHmac('sha256', departmentSecret(config.departmentMasterSecret, deptCode)).update(`${t}.${raw}`).digest('hex');
  const a = Buffer.from(expected); const b = Buffer.from(parts.v1 ?? '');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function mountDepartments(app: express.Express) {
  app.post('/departments/:code/notify', ah(async (req, res) => {
    const code = req.params.code as string;
    const f = await faults.get<any>('departments');
    if ((f.down ?? []).includes(code)) return res.status(503).json({ error: 'department endpoint down' });
    const raw = (req.rawBody ?? Buffer.from('')).toString();
    // The platform signs with its clock's time; a department compares against real time.
    // In the demo both run on one host, so we accept the platform-clock timestamp header too.
    const nowMs = Number(req.header('x-ph-clock-now') ?? Date.now());
    if (!verifyDepartmentSignature(code, raw, req.header('x-ph-signature'), nowMs)) return res.status(401).json({ error: 'bad signature' });
    const deliveryId = req.header('x-ph-delivery-id') ?? 'missing';
    const ack = `ACK-${code}-${randomUUID().slice(0, 8)}`;
    const added = await redis().hsetnx(`sim:dept:${code}:receipts`, deliveryId, JSON.stringify({ ack, at: Date.now(), body: req.body }));
    const stored = JSON.parse((await redis().hget(`sim:dept:${code}:receipts`, deliveryId))!);
    res.json({ ack: stored.ack, duplicate: !added });
  }));
  app.get('/departments/:code/receipts', ah(async (req, res) => {
    const h = await redis().hgetall(`sim:dept:${req.params.code}:receipts`);
    res.json(Object.entries(h).map(([deliveryId, v]) => ({ deliveryId, ...JSON.parse(v) })).sort((a, b) => a.at - b.at));
  }));
}

export async function resetDepartments() {
  const keys = await redis().keys('sim:dept:*');
  if (keys.length) await redis().del(...keys);
}
