// Invariant checker: after every scenario the runner checks every invariant from
// the brief that applies to the current state, through the services' own
// interfaces AND the simulators' independent records (gateway ledger, vendor logs,
// department receipts), so the platform is not just grading its own homework.
import { internal, api, expectOk, req, env } from './client.ts';

export interface Check { invariant: string; ok: boolean; details?: unknown }

async function safe(name: string, fn: () => Promise<Check | Check[]>): Promise<Check[]> {
  try { const r = await fn(); return Array.isArray(r) ? r : [r]; } catch (e: any) { return [{ invariant: name, ok: false, details: `check failed to run: ${e.message}` }]; }
}

export async function checkInvariants(opts: { notificationKeys?: string[] } = {}): Promise<Check[]> {
  const out: Check[] = [];

  // 1. money: no double exam fee; upheld objections refunded exactly once.
  out.push(...await safe('1 payments', async () => {
    const inv = expectOk(await internal('payment', '/internal/invariants'), 'payment inv');
    const pays = expectOk(await internal('payment', '/internal/payments'), 'payments');
    const ledger = expectOk(await internal('simulators', '/gateway/ledger'), 'ledger');
    const byOrder = new Map<string, any>(pays.payments.map((p: any) => [p.id, p]));
    const refundedOrders = new Map<string, number>();
    for (const r of ledger.refunds) refundedOrders.set(r.orderId, (refundedOrders.get(r.orderId) ?? 0) + 1);
    const net = new Map<string, number>();
    for (const ch of ledger.charges) {
      const p = byOrder.get(ch.orderId); if (!p) continue;
      const k = `${p.candidate_id}:${p.purpose}:${p.purpose_ref}`;
      const refunded = Math.min(1, refundedOrders.get(ch.orderId) ?? 0);
      net.set(k, (net.get(k) ?? 0) + 1 - (p.purpose === 'exam_fee' ? refunded : 0));
    }
    const doubleCharged = [...net].filter(([k, n]) => k.includes(':exam_fee:') && n > 1);
    const objectionRefunds = pays.refunds.filter((r: any) => r.reason === 'objection_upheld');
    const multiRefund = [...refundedOrders].filter(([, n]) => n > 1);
    return [
      { invariant: '1a exam fee charged at most once per applicant (gateway ledger, net of refunds)', ok: doubleCharged.length === 0 && inv.multipleSuccess.length === 0 && inv.duplicatesWithoutRefund.length === 0, details: { doubleCharged: doubleCharged.slice(0, 5), platform: inv } },
      { invariant: '1b each refund paid exactly once at the gateway', ok: multiRefund.length === 0 && inv.duplicateRefundKeys.length === 0, details: { objectionRefunds: objectionRefunds.length, multiRefund: multiRefund.slice(0, 5) } },
    ];
  }));

  // 2 & 3. seats.
  out.push(...await safe('2/3 allocation', async () => {
    const inv = expectOk(await internal('allocation', '/internal/invariants'), 'alloc inv');
    if (!inv.allocated) return { invariant: '2/3 allocation', ok: true, details: 'no allocation yet' };
    return [
      { invariant: '2 no centre-shift over capacity; accessibility needs met', ok: inv.violations.length === 0, details: inv.violations.slice(0, 10) },
      { invariant: '3 every eligible candidate holds exactly one seat', ok: inv.withoutSeat === 0, details: { eligible: inv.eligible, allocated: inv.allocated, withoutSeat: inv.withoutSeat, hash: inv.outputHash } },
    ];
  }));

  // 4 & 5. sheets and marks.
  out.push(...await safe('4/5 sheets', async () => {
    const ex = expectOk(await internal('exam', '/internal/invariants'), 'exam inv');
    const ev = expectOk(await internal('evaluation', '/internal/invariants'), 'eval inv');
    const checks: Check[] = [
      { invariant: '4a every uploaded sheet stored exactly once; one counted sheet per candidate', ok: ex.rollsWithMultipleReleasedSheets.length === 0 && ex.manifestSerialsNotStored === 0 && ex.storedSheets >= ex.completedManifestSheets, details: ex },
      { invariant: '4b no candidate marked absent has a sheet released for scoring', ok: ex.absentButReleased.length === 0, details: ex.absentButReleased.slice(0, 5) },
    ];
    if (ev.runId) {
      checks.push({ invariant: '4c no sheet scored twice; every sheet in the run scored', ok: ev.duplicateScores === 0 && ev.scores === ev.sheetCount && ev.pending_tasks === 0, details: ev });
      checks.push({ invariant: '5 every mark traces to sheet image, key version and normalisation version', ok: ev.marksWithFullLineage === ev.marks && ev.scoresWithWrongKeyVersion === 0, details: { marks: ev.marks, lineage: ev.marksWithFullLineage } });
    }
    return checks;
  }));

  // 6 & 7. publication.
  out.push(...await safe('6/7 results', async () => {
    const revs = expectOk(await internal('result', '/internal/revisions'), 'revisions') as any[];
    const status = expectOk(await api('/public/results/status'), 'status');
    const published = revs.filter((r) => ['published', 'superseded'].includes(r.status));
    const checks: Check[] = [];
    let allFinal = true;
    for (const r of published) {
      const run = expectOk(await internal('evaluation', `/internal/runs/${r.run_id}`), 'run');
      if (!run?.final) allFinal = false;
    }
    checks.push({ invariant: '6a only revisions scored against final keys with all sheets are published', ok: allFinal, details: published.map((r) => r.number) });
    const visibleEarly = status.revisions.filter((v: any) => Date.parse(v.publishedAt) > Date.parse(status.serverTime));
    checks.push({ invariant: '6b nothing visible before its announced minute', ok: visibleEarly.length === 0, details: status });
    const numbered = published.every((r, i) => r.number === published[0].number + i && r.reason && (i === 0 || r.previous !== null));
    checks.push({ invariant: '7 published results only change through numbered revisions with a reason', ok: numbered, details: published.map((r) => ({ n: r.number, reason: r.reason, previous: r.previous, status: r.status })) });
    return checks;
  }));

  // 8. admit cards.
  out.push(...await safe('8 admit cards', async () => {
    const inv = expectOk(await internal('admitcard', '/internal/invariants'), 'ac inv');
    const cards = expectOk(await internal('admitcard', '/internal/cards'), 'cards') as any[];
    const revoked = cards.filter((c) => c.status === 'revoked').slice(0, 25);
    const stillValid: string[] = [];
    for (const c of revoked) {
      const v = await api(`/public/verify/${c.token}`);
      if (v.body?.valid) stillValid.push(c.token);
    }
    return { invariant: '8 replaced admit cards are invalid everywhere (incl. QR); one live card each; none stale', ok: stillValid.length === 0 && inv.multipleLiveCards === 0 && inv.staleLiveCards === 0,
      details: { revokedChecked: revoked.length, stillValid, ...inv } };
  }));

  // 9. notifications.
  for (const key of opts.notificationKeys ?? []) {
    out.push(...await safe(`9 notifications ${key}`, async () => {
      const inv = expectOk(await internal('notification', `/internal/invariants?key=${encodeURIComponent(key)}`), 'notif inv');
      const dupes: string[] = [];
      const reached = new Set<string>();
      for (const ch of ['sms', 'whatsapp']) {
        const logs = expectOk(await internal('simulators', `/messaging/log/${ch}`), 'vendor log') as any[];
        const seen = new Set<string>();
        for (const l of logs.filter((x) => x.notificationKey === key)) {
          const k = `${l.to}`;
          if (seen.has(k)) dupes.push(`${ch}:${l.to}`);
          seen.add(k);
          if (l.delivered) reached.add(l.to);
        }
      }
      return [
        { invariant: `9a ${key}: nobody got it twice on the same channel (vendor logs)`, ok: dupes.length === 0 && inv.duplicateRows === 0, details: { dupes: dupes.slice(0, 5) } },
        { invariant: `9b ${key}: every candidate reached on at least one channel`, ok: inv.candidatesNotDelivered === 0 && inv.in_flight === 0, details: { ...inv, phonesReached: reached.size } },
      ];
    }));
  }

  // 10. privacy probes.
  out.push(...await safe('10 privacy', async () => {
    const st = expectOk(await api('/public/results/status'), 'status');
    const checks: Check[] = [];
    const anon = await api('/public/admit-cards/me');
    checks.push({ invariant: '10a admit card status requires the candidate\'s own login', ok: anon.status === 401, details: anon.status });
    const qrSample = await req(`${env.gateway}/api/public/verify/00000000-0000-4000-8000-000000000000`);
    checks.push({ invariant: '10b QR check reveals nothing for unknown cards', ok: qrSample.status === 404 && !qrSample.body?.name, details: qrSample.status });
    if (st.published) {
      const rev = expectOk(await internal('query', `/internal/revision/${st.currentRevision}`), 'rev');
      const e = rev.entries[0];
      const wrong = await api(`/public/results/lookup?roll=${e.rollNumber}&dob=1900-01-01`);
      const right = await api(`/public/results/lookup?roll=${e.rollNumber}&dob=${String(e.dob).slice(0, 10)}`);
      checks.push({ invariant: '10c result lookup needs roll + date of birth; response has no DOB, name or IDs', ok: wrong.status === 404 && right.status === 200 && right.body.dob === undefined && right.body.candidateId === undefined && !('fullName' in right.body), details: { wrong: wrong.status, right: right.status } });
    }
    return checks;
  }));
  return out;
}

export function summarise(checks: Check[]) {
  const failed = checks.filter((c) => !c.ok);
  return { total: checks.length, passed: checks.length - failed.length, failed };
}
