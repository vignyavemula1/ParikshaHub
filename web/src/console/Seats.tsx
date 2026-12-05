import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Play, Ban, RotateCw } from 'lucide-react';
import { api, fmt } from '../api';
import { useAuth } from '../App';
import { Button, Card, DataTable, ErrorBox, Field, LoadingBlock, Modal, Notice, PageHeader, Progress, Stat, StatusBadge, useConfirm, useToast, Badge } from '../ui';

export function AllocationPage() {
  const qc = useQueryClient(); const toast = useToast(); const { confirm, dialog } = useConfirm(); const { user } = useAuth();
  const stats = useQuery({ queryKey: ['alloc-stats'], queryFn: () => api('/allocation/stats'), refetchInterval: 4000 });
  const runs = useQuery({ queryKey: ['alloc-runs'], queryFn: () => api('/allocation/runs'), refetchInterval: 3000 });
  const centres = useQuery({ queryKey: ['centres'], queryFn: () => api('/allocation/centres'), refetchInterval: 8000 });
  const [cancelFor, setCancelFor] = useState<string | null>(null); const [reason, setReason] = useState('');
  const run = useMutation({ mutationFn: (mode: string) => api('/allocation/runs', { body: { mode } }), onSuccess: () => { toast('success', 'Allocation run queued'); qc.invalidateQueries({ queryKey: ['alloc-runs'] }); }, onError: (e: any) => toast('error', e.message) });
  const cancel = useMutation({
    mutationFn: () => api(`/allocation/centres/${cancelFor}/cancel`, { body: { reason } }),
    onSuccess: () => { toast('success', `Centre ${cancelFor} cancelled: its candidates are being reallocated and their admit cards reissued.`); setCancelFor(null); setReason(''); qc.invalidateQueries(); },
    onError: (e: any) => toast('error', e.message),
  });
  const canAct = user?.role !== 'ops';
  const byCentre = new Map<string, any>();
  for (const s of centres.data ?? []) {
    const c = byCentre.get(s.centre_code) ?? { code: s.centre_code, name: s.name, district: s.district, cancelled: !!s.cancelled_at, reason: s.cancel_reason, capacity: 0, allocated: 0, ground: 0, groundUsed: 0, scribe: 0, scribeUsed: 0 };
    c.capacity += s.capacity; c.allocated += s.allocated; c.ground += s.ground_floor; c.groundUsed += s.ground_used; c.scribe += s.scribe_slots; c.scribeUsed += s.scribe_used;
    byCentre.set(s.centre_code, c);
  }
  const s = stats.data;
  return (
    <>
      {dialog}
      <PageHeader title="Centres & allocation" subtitle="Deterministic allocation by district preference and application time. Capacity is enforced by the database itself."
        actions={canAct && <>
          <Button variant="secondary" loading={run.isPending} onClick={async () => { if (await confirm('Run incremental allocation?', 'Seats only applicants who do not have a seat yet. Nobody already seated moves.')) run.mutate('incremental'); }}><RotateCw className="h-4 w-4" /> Incremental</Button>
          <Button loading={run.isPending} onClick={async () => { if (await confirm('Run full allocation?', 'Computes the allocation from scratch. On unchanged data it reproduces exactly the same seats (and moves nobody).')) run.mutate('full'); }}><Play className="h-4 w-4" /> Run allocation</Button>
        </>} />
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Stat label="Eligible applicants" value={fmt.num(s?.eligible)} hint="Registered and fee settled" />
        <Stat label="Allocated" value={fmt.num(s?.allocated)} tone={s && s.allocated === s.eligible ? 'green' : 'amber'} hint={`${fmt.num(s?.outside_preference)} outside their 3 preferences`} />
        <Stat label="Seats (all shifts)" value={fmt.num(s?.seats)} hint={`${fmt.num(s?.centres)} centres in ${s?.districts ?? 30} districts`} />
        <Stat label="Cancelled centres" value={fmt.num(s?.cancelled_centres)} tone={s?.cancelled_centres ? 'red' : undefined} hint={`${fmt.num(s?.ground_floor_seats_used)} ground-floor seats used`} />
      </div>
      <Card title="Allocation runs" className="mt-6" padded={false}>
        {runs.isLoading ? <div className="p-5"><LoadingBlock /></div> : runs.isError ? <div className="p-5"><ErrorBox error={runs.error} /></div> : (
          <DataTable rowKey={(r: any) => r.id} rows={runs.data} pageSize={5} empty="No runs yet" columns={[
            { key: 'kind', header: 'Kind', render: (r: any) => <Badge tone="blue">{r.kind.replace('_', ' ')}</Badge> },
            { key: 'status', header: 'Status', render: (r: any) => <StatusBadge status={r.status} /> },
            { key: 'allocated', header: 'Allocated', align: 'right', render: (r: any) => fmt.num(r.allocated) },
            { key: 'changed', header: 'Seats changed', align: 'right', render: (r: any) => fmt.num(r.changed) },
            { key: 'unallocated', header: 'Unallocated', align: 'right', render: (r: any) => fmt.num(r.unallocated) },
            { key: 'hash', header: 'Output hash', render: (r: any) => <code className="text-xs text-slate-500">{r.output_hash?.slice(0, 12) ?? '—'}</code> },
            { key: 'when', header: 'Requested', render: (r: any) => fmt.date(r.requested_at), sort: (r: any) => r.requested_at },
            { key: 'err', header: '', render: (r: any) => (r.error ? <span className="text-xs text-red-600">{r.error.slice(0, 60)}</span> : r.params?.centreCode ? <span className="text-xs text-slate-500">{r.params.centreCode}</span> : null) },
          ]} />
        )}
      </Card>
      <Card title="Centres" subtitle="Capacity per centre across its three shifts" className="mt-6" padded={false}>
        {centres.isLoading ? <div className="p-5"><LoadingBlock /></div> : (
          <DataTable rowKey={(r: any) => r.code} rows={[...byCentre.values()]} searchable={(r: any) => `${r.code} ${r.name} ${r.district}`} columns={[
            { key: 'code', header: 'Centre', render: (r: any) => <div><p className="font-medium text-navy">{r.code}</p><p className="text-xs text-slate-500">{r.name}</p></div>, sort: (r: any) => r.code },
            { key: 'district', header: 'District', sort: (r: any) => r.district },
            { key: 'use', header: 'Capacity used', render: (r: any) => <div className="w-40"><Progress value={r.allocated} max={r.capacity} tone={r.allocated > r.capacity ? 'red' : 'royal'} /><p className="tnum mt-1 text-xs text-slate-500">{r.allocated} / {r.capacity}</p></div>, sort: (r: any) => r.allocated / Math.max(1, r.capacity) },
            { key: 'ground', header: 'Ground floor', align: 'right', render: (r: any) => `${r.groundUsed} / ${r.ground}` },
            { key: 'scribe', header: 'Scribes', align: 'right', render: (r: any) => `${r.scribeUsed} / ${r.scribe}` },
            { key: 'status', header: 'Status', render: (r: any) => (r.cancelled ? <StatusBadge status="cancelled" /> : <StatusBadge status="ok" />) },
            { key: 'act', header: '', render: (r: any) => (!r.cancelled && canAct ? <Button variant="ghost" onClick={() => setCancelFor(r.code)}><Ban className="h-4 w-4 text-red-600" /> Cancel</Button> : null) },
          ]} />
        )}
      </Card>
      <Modal open={!!cancelFor} onClose={() => setCancelFor(null)} title={`Cancel centre ${cancelFor}`}
        footer={<><Button variant="secondary" onClick={() => setCancelFor(null)}>Keep centre</Button><Button variant="danger" loading={cancel.isPending} disabled={reason.trim().length < 3} onClick={() => cancel.mutate()}>Cancel centre and reallocate</Button></>}>
        <div className="space-y-4">
          <Notice tone="amber">Only this centre's candidates are moved, in application-time order, into free seats (accessibility first). Nobody else moves. Their admit cards are reissued with priority, old cards become invalid, and each is notified once.</Notice>
          <Field label="Reason (shown in the audit trail)"><input className="input" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. building declared unsafe" /></Field>
        </div>
      </Modal>
    </>
  );
}

export function AdmitCardsPage() {
  const qc = useQueryClient(); const toast = useToast(); const { confirm, dialog } = useConfirm(); const { user } = useAuth();
  const stats = useQuery({ queryKey: ['ac-stats'], queryFn: () => api('/admitcards/admin/stats'), refetchInterval: 2000 });
  const [filter, setFilter] = useState(''); const [roll, setRoll] = useState('');
  const cards = useQuery({ queryKey: ['ac-cards', filter, roll], queryFn: () => api(`/admitcards/admin/cards?${new URLSearchParams({ ...(filter ? { status: filter } : {}), ...(roll ? { roll } : {}) })}`), refetchInterval: 4000 });
  const release = useMutation({ mutationFn: () => api('/admitcards/admin/release', { method: 'POST' }), onSuccess: (r) => { toast('success', `${fmt.num(r.queued)} admit cards queued for generation`); qc.invalidateQueries(); }, onError: (e: any) => toast('error', e.message) });
  const requeue = useMutation({ mutationFn: () => api('/admitcards/admin/requeue-pending', { method: 'POST' }), onSuccess: (r) => toast('success', `${r.requeued} pending jobs re-enqueued`), onError: (e: any) => toast('error', e.message) });
  const s = stats.data;
  return (
    <>
      {dialog}
      <PageHeader title="Admit cards" subtitle="Generated in the background by a pool of workers. Reissues jump ahead of the bulk run."
        actions={<>
          {user?.role !== 'exam_controller' && <Button variant="secondary" loading={requeue.isPending} onClick={async () => { if (await confirm('Re-enqueue pending cards?', 'Safe to repeat: workers skip cards that are already generated.')) requeue.mutate(); }}>Re-enqueue pending</Button>}
          {user?.role !== 'ops' && <Button loading={release.isPending} onClick={async () => { if (await confirm('Release admit cards?', 'Queues one card for every seated candidate who does not have one. Afterwards, every seat or photo change reissues that candidate\'s card automatically.')) release.mutate(); }}>Release admit cards</Button>}
        </>} />
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Stat label="Seated candidates" value={fmt.num(s?.seated)} />
        <Stat label="Generated" value={fmt.num(s?.generated)} tone="green" />
        <Stat label="In queue" value={fmt.num(s?.pending)} tone={s?.pending ? 'amber' : undefined} hint={s?.oldest_pending ? `oldest queued ${fmt.date(s.oldest_pending)}` : undefined} />
        <Stat label="Revoked (replaced)" value={fmt.num(s?.revoked)} tone={s?.revoked ? 'red' : undefined} />
      </div>
      <Card className="mt-6" title="Generation progress" actions={s && <StatusBadge status={s.released ? 'released' : 'not released'} />}>
        <Progress value={s?.generated ?? 0} max={(s?.generated ?? 0) + (s?.pending ?? 0)} tone={s?.pending ? 'royal' : 'green'} />
        <div className="mt-3 flex flex-wrap gap-2 text-xs">{(s?.breakdown ?? []).map((b: any) => <Badge key={b.status + b.priority} tone={b.priority >= 9 ? 'amber' : 'slate'}>{b.status} · priority {b.priority}: {fmt.num(b.n)}</Badge>)}</div>
      </Card>
      <Card className="mt-6" title="Cards" padded={false}>
        <DataTable rowKey={(r: any) => `${r.candidate_id}-${r.version}`} rows={cards.data ?? []}
          toolbar={<div className="flex gap-2">
            <input className="input w-36" placeholder="Roll number" value={roll} onChange={(e) => setRoll(e.target.value.trim())} aria-label="Filter by roll" />
            <select className="input w-40" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Filter status"><option value="">All statuses</option><option value="pending">Pending</option><option value="generated">Generated</option><option value="revoked">Revoked</option></select>
          </div>}
          columns={[
            { key: 'roll', header: 'Roll', render: (r: any) => <span className="tnum font-medium">{r.roll_number}</span>, sort: (r: any) => r.roll_number },
            { key: 'version', header: 'Version', align: 'right', render: (r: any) => `v${r.version}` },
            { key: 'status', header: 'Status', render: (r: any) => <StatusBadge status={r.status} /> },
            { key: 'priority', header: 'Priority', render: (r: any) => (r.priority >= 9 ? <Badge tone="amber">reissue (9)</Badge> : <Badge>bulk ({r.priority})</Badge>) },
            { key: 'reason', header: 'Reason', render: (r: any) => r.revoke_reason ?? r.reason },
            { key: 'centre', header: 'Centre / shift', render: (r: any) => `${r.centre_code} · ${r.shift}` },
            { key: 'photo', header: 'Photo', align: 'right', render: (r: any) => `v${r.photo_version}` },
            { key: 'gen', header: 'Generated', render: (r: any) => fmt.date(r.generated_at) },
          ]} />
      </Card>
    </>
  );
}
