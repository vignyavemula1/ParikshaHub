// Invariant 1 under random sequences of actions against the LIVE payment service and
// gateway simulator: clicks, duplicate/late callbacks, gateway timeouts, a gateway that
// says "failed" and later moves the money anyway, status queries in between.
import { describe, it, expect, beforeAll } from 'vitest';
import fc from 'fast-check';
import { api, internal, expectOk, setFaults, sleep, settle, resetPlatform } from '../../src/runner/client.ts';
import { QUEUES } from '../../src/common/topology.ts';

type Act = { kind: 'click' | 'replay' | 'failThenSucceed' | 'reconcile' | 'timeoutOn' | 'timeoutOff'; who: number };
const act = fc.record({ kind: fc.constantFrom('click', 'click', 'replay', 'failThenSucceed', 'reconcile', 'timeoutOn', 'timeoutOff') as fc.Arbitrary<Act['kind']>, who: fc.nat({ max: 2 }) });
let counter = 0;

describe('property: exam fee charged at most once under random action sequences', () => {
  beforeAll(async () => { await resetPlatform(); });
  it('net charge per applicant <= 1 and = 1 whenever money moved', async () => {
    await fc.assert(fc.asyncProperty(fc.array(act, { minLength: 3, maxLength: 12 }), async (acts) => {
      const people = await Promise.all([0, 1, 2].map(async () => {
        const i = counter++;
        const b = expectOk(await api('/auth/register', { body: { email: `prop${Date.now()}-${i}@example.in`, password: 'Password1', fullName: `Prop ${i}`, dob: '2000-01-01', phone: `97${String(10000000 + i).slice(-8)}`, districtPrefs: ['D01', 'D02', 'D03'], deptCode: 'DEP01' } }), 'register');
        return { token: b.token as string, id: b.candidateId as string };
      }));
      await settle([QUEUES.paymentEvents.name]); await sleep(300);
      for (const a of acts) {
        const p = people[a.who];
        const mine = async () => (expectOk(await internal('payment', `/internal/payments?candidateId=${p.id}`), 'p').payments as any[]);
        if (a.kind === 'click') await api('/payments/exam-fee', { method: 'POST', token: p.token });
        if (a.kind === 'timeoutOn') await setFaults('gateway', { createDelayMs: 3500, callbackCopies: 2, lateCallbackMs: 300 });
        if (a.kind === 'timeoutOff') await setFaults('gateway', {});
        if (a.kind === 'reconcile') await internal('payment', '/internal/reconcile-now', { method: 'POST' });
        if (a.kind === 'replay') for (const x of await mine()) await internal('simulators', `/gateway/orders/${x.id}/replay-callback`, { method: 'POST' });
        if (a.kind === 'failThenSucceed') {
          const x = (await mine()).at(-1);
          if (x) { await internal('simulators', `/gateway/orders/${x.id}/force`, { body: { status: 'failed', callback: true } }); await sleep(100); await internal('simulators', `/gateway/orders/${x.id}/force`, { body: { status: 'success', callback: true } }); }
        }
      }
      await setFaults('gateway', {});
      await sleep(1500);
      await internal('payment', '/internal/reconcile-now', { method: 'POST' });
      await sleep(4000); // refund worker
      const ledger = expectOk(await internal('simulators', '/gateway/ledger'), 'ledger');
      for (const p of people) {
        const pays = expectOk(await internal('payment', `/internal/payments?candidateId=${p.id}`), 'p');
        const orders = new Set(pays.payments.map((x: any) => x.id));
        const charges = ledger.charges.filter((c: any) => orders.has(c.orderId)).length;
        const refunds = ledger.refunds.filter((r: any) => orders.has(r.orderId)).length;
        expect(charges - refunds).toBeLessThanOrEqual(1);
        if (charges > 0) expect(pays.payments.filter((x: any) => x.status === 'success')).toHaveLength(1);
      }
    }), { numRuns: Number(process.env.PROPERTY_RUNS ?? 10), seed: 4242 });
  });
});
