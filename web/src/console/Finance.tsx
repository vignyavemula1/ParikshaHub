import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, fmt } from '../api';
import { Badge, Card, DataTable, LoadingBlock, Modal, PageHeader, Stat, StatusBadge, SimulatedTag, Notice } from '../ui';

export function FinancePage() {
  const sum = useQuery({ queryKey: ['fin-sum'], queryFn: () => api('/finance/summary'), refetchInterval: 5000 });
  const [status, setStatus] = useState('');
  const pays = useQuery({ queryKey: ['fin-pays', status], queryFn: () => api(`/finance/payments${status ? `?status=${status}` : ''}`), refetchInterval: 5000 });
  const refunds = useQuery({ queryKey: ['fin-refunds'], queryFn: () => api('/finance/refunds'), refetchInterval: 5000 });
  const [signalsFor, setSignalsFor] = useState<string | null>(null);
  const signals = useQuery({ queryKey: ['signals', signalsFor], queryFn: () => api(`/finance/payments/${signalsFor}/signals`), enabled: !!signalsFor });
  const s = sum.data;
  const val = (purpose: string, st: string, f: 'n' | 'amount') => s?.payments.find((p: any) => p.purpose === purpose && p.status === st)?.[f] ?? 0;
  const dupSignals = (s?.signals ?? []).filter((x: any) => x.effect === 'ignored_duplicate_signal').reduce((a: number, x: any) => a + x.n, 0);
  const refunded = (s?.refunds ?? []).filter((r: any) => r.status === 'succeeded').reduce((a: number, r: any) => a + r.amount, 0);
  return (
    <>
      <PageHeader title="Finance" subtitle="Every payment signal (create, callback, status query) is recorded. A payment is charged once; upheld objections are refunded exactly once." actions={<SimulatedTag />} />
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-5">
        <Stat label="Exam fees collected" value={fmt.inr(val('exam_fee', 'success', 'amount'))} hint={`${fmt.num(val('exam_fee', 'success', 'n'))} payments`} tone="green" />
        <Stat label="Fee waivers" value={fmt.num(val('exam_fee', 'waived', 'n'))} />
        <Stat label="Pending / unknown" value={fmt.num(val('exam_fee', 'pending', 'n') + val('exam_fee', 'unknown', 'n') + val('objection', 'pending', 'n') + val('objection', 'unknown', 'n'))} hint="being confirmed with the gateway" tone="amber" />
        <Stat label="Objection fees" value={fmt.inr(val('objection', 'success', 'amount'))} hint={`${fmt.num(val('objection', 'success', 'n'))} paid`} />
        <Stat label="Refunded" value={fmt.inr(refunded)} hint={`${fmt.num(dupSignals)} duplicate callbacks ignored`} />
      </div>
      {s?.needsReview > 0 && <div className="mt-4"><Notice tone="amber">{s.needsReview} payment(s) need review: the gateway's callback and status query disagreed after a success. Successes are never reversed automatically.</Notice></div>}
      <div className="mt-6 grid gap-6 lg:grid-cols-3">
        <Card title="Gateway signals" subtitle="What every callback and status query did">
          {sum.isLoading ? <LoadingBlock /> : <ul className="space-y-1.5 text-sm">{(s?.signals ?? []).map((x: any) => <li key={x.source + x.effect} className="flex justify-between gap-2"><span className="text-slate-600">{x.source} → <span className="text-slate-800">{x.effect.replace(/_/g, ' ')}</span></span><span className="tnum">{fmt.num(x.n)}</span></li>)}</ul>}
        </Card>
        <Card title="Payments" className="lg:col-span-2" padded={false}>
          <DataTable rowKey={(r: any) => r.id} rows={pays.data?.items ?? []} pageSize={8} onRowClick={(r: any) => setSignalsFor(r.id)}
            toolbar={<select className="input w-44" value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status filter">{['', 'success', 'pending', 'unknown', 'failed', 'waived', 'duplicate', 'review'].map((x) => <option key={x} value={x}>{x || 'All statuses'}</option>)}</select>}
            columns={[
              { key: 'purpose', header: 'Purpose', render: (r: any) => <Badge tone={r.purpose === 'exam_fee' ? 'blue' : 'slate'}>{r.purpose.replace('_', ' ')}</Badge> },
              { key: 'amount', header: 'Amount', align: 'right', render: (r: any) => fmt.inr(r.amount) },
              { key: 'status', header: 'Status', render: (r: any) => <span className="flex items-center gap-1"><StatusBadge status={r.status} />{r.needs_review && <Badge tone="amber">review</Badge>}</span> },
              { key: 'signals', header: 'Signals', align: 'right', render: (r: any) => r.signals },
              { key: 'txn', header: 'Gateway txn', render: (r: any) => <code className="text-xs text-slate-500">{r.gateway_txn_id ?? '—'}</code> },
              { key: 'at', header: 'Updated', render: (r: any) => fmt.date(r.updated_at) },
            ]} />
        </Card>
      </div>
      <Card title="Refunds" className="mt-6" padded={false}>
        <DataTable rowKey={(r: any) => r.id} rows={refunds.data ?? []} pageSize={8} empty="No refunds" columns={[
          { key: 'key', header: 'Refund key (unique)', render: (r: any) => <code className="text-xs">{r.refund_key}</code> },
          { key: 'reason', header: 'Reason', render: (r: any) => r.reason.replace(/_/g, ' ') },
          { key: 'amount', header: 'Amount', align: 'right', render: (r: any) => fmt.inr(r.amount) },
          { key: 'status', header: 'Status', render: (r: any) => <StatusBadge status={r.status} /> },
          { key: 'att', header: 'Attempts', align: 'right', render: (r: any) => r.attempts },
          { key: 'err', header: 'Last error', render: (r: any) => <span className="text-xs text-slate-500">{r.last_error?.slice(0, 40) ?? ''}</span> },
          { key: 'done', header: 'Completed', render: (r: any) => fmt.date(r.completed_at) },
        ]} />
      </Card>
      <Modal open={!!signalsFor} onClose={() => setSignalsFor(null)} title="Payment audit trail" wide>
        {signals.isLoading ? <LoadingBlock /> : (
          <table className="min-w-full text-sm"><thead className="text-left text-xs uppercase text-slate-500"><tr><th className="py-2">Time</th><th>Source</th><th>Gateway said</th><th>Effect</th></tr></thead>
            <tbody className="divide-y divide-slate-100">{(signals.data ?? []).map((x: any) => <tr key={x.seq}><td className="py-1.5">{fmt.date(x.at)}</td><td>{x.source}</td><td>{x.reported}</td><td><Badge tone={x.effect.startsWith('applied') ? 'green' : x.effect.includes('duplicate') ? 'amber' : 'slate'}>{x.effect.replace(/_/g, ' ')}</Badge></td></tr>)}</tbody></table>
        )}
      </Modal>
    </>
  );
}
