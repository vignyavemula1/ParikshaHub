import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Clock, Search, Zap } from 'lucide-react';
import { api, fmt } from '../api';
import { useAuth } from '../App';
import { Badge, Button, Card, DataTable, ErrorBox, Field, LoadingBlock, PageHeader, StatusBadge, useConfirm, useToast, Empty, Notice } from '../ui';

export function NotificationsPage() {
  const stats = useQuery({ queryKey: ['notif-stats'], queryFn: () => api('/notifications/admin/stats'), refetchInterval: 4000 });
  const alerts = useQuery({ queryKey: ['alerts'], queryFn: () => api('/notifications/admin/alerts'), refetchInterval: 5000 });
  const { user } = useAuth();
  return (
    <>
      <PageHeader title="Notifications" subtitle="One row per candidate, message and channel (unique), so nobody gets the same message twice on a channel. Unconfirmed messages fall back to the other channel." />
      <div className="grid gap-6 lg:grid-cols-2">
        {user?.role !== 'scanning_agency' && (
          <Card title="Delivery by message, channel and status" padded={false}>
            {stats.isLoading ? <div className="p-5"><LoadingBlock /></div> : stats.isError ? <div className="p-5"><ErrorBox error={stats.error} /></div> : (
              <DataTable rowKey={(r: any) => r.key + r.channel + r.status} rows={stats.data.breakdown} pageSize={12} empty="No notifications sent yet" searchable={(r: any) => r.key} columns={[
                { key: 'key', header: 'Message', render: (r: any) => <code className="text-xs">{r.key}</code>, sort: (r: any) => r.key },
                { key: 'channel', header: 'Channel', render: (r: any) => <Badge tone={r.channel === 'sms' ? 'blue' : 'green'}>{r.channel}</Badge> },
                { key: 'status', header: 'Status', render: (r: any) => <StatusBadge status={r.status} /> },
                { key: 'n', header: 'Count', align: 'right', render: (r: any) => fmt.num(r.n), sort: (r: any) => r.n },
              ]} />
            )}
          </Card>
        )}
        <Card title="Alerts" subtitle="Corrupt sheets and other events someone must act on" padded={false}>
          {(alerts.data ?? []).length === 0 ? <Empty title="No alerts" /> : (
            <ul className="divide-y divide-slate-100">{alerts.data.slice(0, 30).map((a: any) => (
              <li key={a.seq} className="px-5 py-3 text-sm"><div className="flex items-center gap-2"><Badge tone="red">{a.kind.replace(/_/g, ' ')}</Badge><span className="text-xs text-slate-400">{fmt.date(a.created_at)} · to {a.audience}</span></div><p className="mt-1 text-slate-700">{a.message}</p></li>
            ))}</ul>
          )}
        </Card>
      </div>
    </>
  );
}

const FAULT_AREAS: Record<string, { label: string; example: string }> = {
  gateway: { label: 'Payment gateway', example: '{"createDelayMs": 4000, "callbackCopies": 2, "lateCallbackMs": 3000}' },
  sms: { label: 'SMS vendor', example: '{"dropRate": 0.02, "ratePerSec": 100}' },
  whatsapp: { label: 'WhatsApp vendor', example: '{"dlrDelayMs": 8000}' },
  departments: { label: 'Department endpoints', example: '{"down": ["DEP03"]}' },
  admitcard: { label: 'Admit card workers', example: '{"slowMs": 50}' },
  scoring: { label: 'Scoring workers', example: '{"slowChunkMs": 300}' },
  evaluation: { label: 'Evaluation (bug injection)', example: '{"normalisationBug": {"shift": 2, "meanOffset": 5}}' },
  notification: { label: 'Notification policy', example: '{"primary": "sms"}' },
};

export function OpsPage() {
  const qc = useQueryClient(); const toast = useToast(); const { confirm, dialog } = useConfirm(); const { user } = useAuth();
  const health = useQuery({ queryKey: ['health'], queryFn: () => api('/ops/health'), refetchInterval: 4000 });
  const queues = useQuery({ queryKey: ['queues'], queryFn: () => api('/ops/queues'), refetchInterval: 2000 });
  const clock = useQuery({ queryKey: ['clock'], queryFn: () => api('/ops/clock'), refetchInterval: 2000 });
  const faults = useQuery({ queryKey: ['faults'], queryFn: () => api('/ops/faults'), refetchInterval: 6000 });
  const events = useQuery({ queryKey: ['events'], queryFn: () => api('/ops/events'), refetchInterval: 4000 });
  const [trace, setTrace] = useState(''); const [traceId, setTraceId] = useState('');
  const traceQ = useQuery({ queryKey: ['trace', traceId], queryFn: () => api(`/ops/trace/${traceId}`), enabled: !!traceId });
  const [area, setArea] = useState('gateway'); const [faultJson, setFaultJson] = useState('');
  const isOps = user?.role === 'ops';
  const advance = useMutation({ mutationFn: (body: any) => api('/ops/clock', { body }), onSuccess: (r) => { toast('info', `Platform clock is now ${fmt.date(r.now)}`); qc.invalidateQueries({ queryKey: ['clock'] }); }, onError: (e: any) => toast('error', e.message) });
  const setFault = useMutation({ mutationFn: () => api(`/ops/faults/${area}`, { method: 'PUT', body: faultJson.trim() ? JSON.parse(faultJson) : {} }), onSuccess: () => { toast('success', `Faults for ${area} updated`); qc.invalidateQueries({ queryKey: ['faults'] }); }, onError: (e: any) => toast('error', e.message) });
  const replay = useMutation({ mutationFn: (q: string) => api(`/ops/dlq/${q}/replay`, { method: 'POST' }), onSuccess: (r) => { toast('success', `${r.moved} message(s) moved back from the DLQ`); qc.invalidateQueries({ queryKey: ['queues'] }); }, onError: (e: any) => toast('error', e.message) });
  const work = (queues.data ?? []).filter((q: any) => !q.name.includes('.retry.') && !q.name.endsWith('.dlq'));
  const dlq = new Map((queues.data ?? []).filter((q: any) => q.name.endsWith('.dlq')).map((q: any) => [q.name.replace(/\.dlq$/, ''), q.messages]));
  const retrying = new Map<string, number>(); for (const q of queues.data ?? []) if (q.name.includes('.retry.')) { const b = q.name.split('.retry.')[0]; retrying.set(b, (retrying.get(b) ?? 0) + q.messages); }
  return (
    <>
      {dialog}
      <PageHeader title="System operations" subtitle="Health, queues, dead letters, the platform clock, fault injection and end-to-end traces." />
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-6">
        {(health.data ?? []).map((h: any) => (
          <div key={h.service} className="card p-3"><div className="flex items-center justify-between"><p className="text-sm font-medium text-navy">{h.service}</p><span className={`h-2.5 w-2.5 rounded-full ${h.status === 'up' ? 'bg-emerald-500' : h.status === 'down' ? 'bg-red-500' : 'bg-amber-500'}`} /></div><p className="tnum mt-1 text-xs text-slate-500">{h.status} · {h.ms} ms</p></div>
        ))}
        {health.isLoading && <LoadingBlock rows={2} />}
      </div>
      <Card title="Queues & workers" subtitle="Ready + unacked messages, consumers (= live workers), retrying and dead-lettered messages" className="mt-6" padded={false}>
        <DataTable rowKey={(r: any) => r.name} rows={work} pageSize={20} columns={[
          { key: 'name', header: 'Queue', render: (r: any) => <code className="text-xs">{r.name}</code>, sort: (r: any) => r.name },
          { key: 'messages', header: 'Depth', align: 'right', render: (r: any) => fmt.num(r.messages), sort: (r: any) => r.messages },
          { key: 'unacked', header: 'In flight', align: 'right', render: (r: any) => fmt.num(r.unacked) },
          { key: 'consumers', header: 'Consumers', align: 'right', render: (r: any) => (r.consumers ? r.consumers : <Badge tone="red">0</Badge>) },
          { key: 'rate', header: 'Ack/s', align: 'right', render: (r: any) => r.ackRate.toFixed(1) },
          { key: 'retry', header: 'Retrying', align: 'right', render: (r: any) => (retrying.get(r.name) ? <Badge tone="amber">{retrying.get(r.name)}</Badge> : 0) },
          { key: 'dlq', header: 'Dead letters', align: 'right', render: (r: any) => (dlq.get(r.name) ? <Badge tone="red">{dlq.get(r.name) as number}</Badge> : 0) },
          { key: 'act', header: '', render: (r: any) => (isOps && dlq.get(r.name) ? <Button variant="secondary" onClick={async () => { if (await confirm(`Replay DLQ of ${r.name}?`, 'Moves every dead-lettered message back to the main queue. Do this after fixing the cause.')) replay.mutate(r.name); }}>Replay</Button> : null) },
        ]} />
      </Card>
      <div className="mt-6 grid gap-6 lg:grid-cols-2">
        <Card title={<span className="inline-flex items-center gap-2"><Clock className="h-4 w-4" /> Platform clock</span>} subtitle="Every service reads time from here, so publication minutes, receipt timeouts and retries can be tested without waiting.">
          <p className="tnum text-2xl font-semibold text-navy">{clock.data ? new Date(clock.data.now).toLocaleString('en-IN') : '—'}</p>
          <p className="text-xs text-slate-500">Offset {clock.data ? Math.round(clock.data.offsetMs / 1000) : 0} s from real time</p>
          {isOps && <div className="mt-4 flex flex-wrap gap-2">
            {[['+1 min', 60_000], ['+1 hour', 3_600_000], ['+1 day', 86_400_000]].map(([l, ms]) => <Button key={l as string} variant="secondary" onClick={() => advance.mutate({ advanceMs: ms })}>{l}</Button>)}
            <Button variant="ghost" onClick={async () => { if (await confirm('Reset the clock to real time?', 'Sets the offset to zero.')) advance.mutate({ offsetMs: 0 }); }}>Reset</Button>
          </div>}
        </Card>
        <Card title={<span className="inline-flex items-center gap-2"><Zap className="h-4 w-4" /> Fault injection</span>} subtitle="Switches read by the simulators and workers at runtime">
          <div className="mb-3 space-y-1 text-xs">{Object.entries(faults.data ?? {}).map(([k, v]) => <div key={k}><Badge tone="amber">{k}</Badge> <code className="text-slate-600">{JSON.stringify(v)}</code></div>)}{!Object.keys(faults.data ?? {}).length && <p className="text-slate-500">No faults active.</p>}</div>
          {isOps ? <div className="space-y-2">
            <select className="input" value={area} onChange={(e) => { setArea(e.target.value); setFaultJson(''); }} aria-label="Fault area">{Object.entries(FAULT_AREAS).map(([k, v]) => <option key={k} value={k}>{v.label} ({k})</option>)}</select>
            <textarea className="input font-mono text-xs" rows={3} placeholder={FAULT_AREAS[area].example} value={faultJson} onChange={(e) => setFaultJson(e.target.value)} />
            <div className="flex gap-2"><Button onClick={() => { try { if (faultJson.trim()) JSON.parse(faultJson); setFault.mutate(); } catch { toast('error', 'Not valid JSON'); } }} loading={setFault.isPending}>Apply</Button><Button variant="secondary" onClick={() => { setFaultJson(''); setTimeout(() => setFault.mutate(), 0); }}>Clear area</Button></div>
          </div> : <Notice>Only the operations role can change faults.</Notice>}
        </Card>
      </div>
      <Card title={<span className="inline-flex items-center gap-2"><Search className="h-4 w-4" /> Trace lookup</span>} subtitle="Every request returns an x-trace-id header; every event and job it causes carries the same ID." className="mt-6">
        <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); setTraceId(trace.trim()); }}><input className="input" placeholder="Trace ID" value={trace} onChange={(e) => setTrace(e.target.value)} /><Button type="submit">Trace</Button></form>
        {traceId && (traceQ.isLoading ? <div className="mt-4"><LoadingBlock /></div> : traceQ.data && (
          <ol className="mt-4 space-y-2 border-l border-slate-200 pl-4 text-sm">
            {traceQ.data.items.length === 0 && <p className="text-slate-500">No events with this trace ID.</p>}
            {traceQ.data.items.map((e: any) => <li key={e.seq}><span className="text-xs text-slate-400">{new Date(e.occurred_at).toLocaleTimeString('en-IN')}</span> <Badge tone={e.exchange === 'jobs' ? 'amber' : 'blue'}>{e.exchange === 'jobs' ? 'job' : 'event'}</Badge> <code className="text-xs">{e.routing_key}</code> <span className="text-xs text-slate-500">by {e.producer}{e.key ? ` · ${e.key}` : ''}</span></li>)}
          </ol>
        ))}
      </Card>
      <Card title="Recent events" padded={false} className="mt-6">
        <DataTable rowKey={(r: any) => String(r.seq)} rows={events.data ?? []} pageSize={10} searchable={(r: any) => `${r.type} ${r.producer} ${r.key ?? ''}`} onRowClick={(r: any) => { setTrace(r.trace_id); setTraceId(r.trace_id); }} columns={[
          { key: 'seq', header: 'Seq', render: (r: any) => r.seq }, { key: 'type', header: 'Type', render: (r: any) => <code className="text-xs">{r.routing_key}</code> },
          { key: 'producer', header: 'Producer', render: (r: any) => r.producer }, { key: 'key', header: 'Key', render: (r: any) => <span className="text-xs text-slate-500">{r.key?.slice(0, 18) ?? ''}</span> },
          { key: 'trace', header: 'Trace', render: (r: any) => <code className="text-xs text-royal">{r.trace_id.slice(0, 8)}</code> }, { key: 'at', header: 'At', render: (r: any) => fmt.date(r.occurred_at) },
        ]} />
      </Card>
    </>
  );
}
