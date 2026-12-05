import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CalendarClock, Hammer, RefreshCcw, ShieldCheck } from 'lucide-react';
import { api, fmt } from '../api';
import { useAuth } from '../App';
import { Badge, Button, Card, DataTable, Field, LoadingBlock, Modal, Notice, PageHeader, Stat, StatusBadge, useConfirm, useToast, ErrorBox, Empty, SimulatedTag } from '../ui';

export function ResultsPage() {
  const qc = useQueryClient(); const toast = useToast(); const { confirm, dialog } = useConfirm(); const { user } = useAuth();
  const revs = useQuery({ queryKey: ['revisions'], queryFn: () => api('/results/admin/revisions'), refetchInterval: 3000 });
  const clock = useQuery({ queryKey: ['clock'], queryFn: () => api('/ops/clock'), refetchInterval: 5000 });
  const [scheduling, setScheduling] = useState<any>(null); const [viewing, setViewing] = useState<number | null>(null);
  const [renorm, setRenorm] = useState(false); const [renormReason, setRenormReason] = useState('');
  const rebuild = useMutation({ mutationFn: (n: number) => api(`/results/admin/revisions/${n}/rebuild`, { method: 'POST' }), onSuccess: (r) => toast(r.matches ? 'success' : 'error', r.matches ? `Merit list for revision ${r.revision} rebuilt from ${r.rebuiltFromEvents} events: checksum matches the published one.` : `Rebuilt checksum ${r.checksum.slice(0, 10)} does NOT match ${r.publishedChecksum.slice(0, 10)}`), onError: (e: any) => toast('error', e.message) });
  const renormalise = useMutation({ mutationFn: () => api('/evaluation/admin/runs/renormalise', { body: { reason: renormReason } }), onSuccess: () => { toast('success', 'Re-normalisation started. A new draft revision appears here when it completes.'); setRenorm(false); setRenormReason(''); qc.invalidateQueries(); }, onError: (e: any) => toast('error', e.message) });
  const isBoard = user?.role === 'board_admin';
  const list: any[] = revs.data?.revisions ?? [];
  const published = list.find((r) => r.status === 'published');
  return (
    <>
      {dialog}
      <PageHeader title="Results & revisions" subtitle="A result is published only from a final run. Every correction is a new numbered revision with a reason, visible to candidates and departments."
        actions={isBoard && <Button variant="secondary" onClick={() => setRenorm(true)}><RefreshCcw className="h-4 w-4" /> Correct normalisation</Button>} />
      <div className="grid gap-4 sm:grid-cols-3">
        <Stat label="Live revision" value={published ? `#${published.number}` : 'none'} tone={published ? 'green' : undefined} hint={published ? `published ${fmt.date(published.published_at)}` : 'nothing published yet'} />
        <Stat label="Candidates in live revision" value={fmt.num(published?.total)} hint={`${fmt.num(published?.selected)} selected`} />
        <Stat label="Platform clock" value={clock.data ? new Date(clock.data.now).toLocaleTimeString('en-IN') : '—'} hint={clock.data?.offsetMs ? `offset ${Math.round(clock.data.offsetMs / 1000)} s (test clock)` : 'real time'} />
      </div>
      <Card title="Revisions" className="mt-6" padded={false}>
        {revs.isLoading ? <div className="p-5"><LoadingBlock /></div> : revs.isError ? <div className="p-5"><ErrorBox error={revs.error} /></div> : (
          <DataTable rowKey={(r: any) => String(r.number)} rows={list} empty="No revisions yet. They are created automatically when a final scoring run completes." columns={[
            { key: 'n', header: 'Revision', render: (r: any) => <Badge tone="navy">#{r.number}</Badge>, sort: (r: any) => r.number },
            { key: 'status', header: 'Status', render: (r: any) => <StatusBadge status={r.status} /> },
            { key: 'reason', header: 'Reason', render: (r: any) => <span className="whitespace-normal text-slate-600">{r.reason}</span> },
            { key: 'total', header: 'Candidates', align: 'right', render: (r: any) => fmt.num(r.total) },
            { key: 'publish', header: 'Publish at', render: (r: any) => fmt.date(r.publish_at) },
            { key: 'sum', header: 'Checksum', render: (r: any) => <code className="text-xs text-slate-500">{r.checksum.slice(0, 10)}</code> },
            { key: 'act', header: '', render: (r: any) => (
              <div className="flex gap-1">
                <Button variant="ghost" onClick={() => setViewing(r.number)}>Merit list</Button>
                {isBoard && ['draft', 'scheduled'].includes(r.status) && <Button variant="secondary" onClick={() => setScheduling(r)}><CalendarClock className="h-4 w-4" /> Schedule</Button>}
                {isBoard && ['published', 'superseded'].includes(r.status) && <Button variant="ghost" loading={rebuild.isPending && rebuild.variables === r.number} onClick={async () => { if (await confirm('Rebuild this merit list from history?', 'Recomputes the merit list from the score events stored by the audit service and compares it with the published checksum.')) rebuild.mutate(r.number); }}><Hammer className="h-4 w-4" /> Rebuild</Button>}
              </div>) },
          ]} />
        )}
      </Card>
      {scheduling && <ScheduleModal rev={scheduling} now={clock.data?.now} onClose={() => setScheduling(null)} onDone={() => { setScheduling(null); qc.invalidateQueries(); }} />}
      {viewing !== null && <MeritModal n={viewing} onClose={() => setViewing(null)} />}
      <Modal open={renorm} onClose={() => setRenorm(false)} title="Correct normalisation" footer={<><Button variant="secondary" onClick={() => setRenorm(false)}>Cancel</Button><Button disabled={renormReason.trim().length < 5} loading={renormalise.isPending} onClick={() => renormalise.mutate()}>Re-normalise</Button></>}>
        <div className="space-y-4">
          <Notice>Recomputes normalised marks from the same raw scores (no re-scoring). The result becomes a new draft revision; publishing it notifies affected candidates and every department whose selection changed.</Notice>
          <Field label="Reason (shown to candidates and departments)"><input className="input" value={renormReason} onChange={(e) => setRenormReason(e.target.value)} placeholder="e.g. Shift 2 mean was computed incorrectly" /></Field>
        </div>
      </Modal>
    </>
  );
}

function ScheduleModal({ rev, now, onClose, onDone }: { rev: any; now?: string; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const base = new Date(Date.parse(now ?? new Date().toISOString()) + 2 * 60_000);
  const local = new Date(base.getTime() - base.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
  const [at, setAt] = useState(local); const [reason, setReason] = useState(rev.reason);
  const save = useMutation({ mutationFn: () => api(`/results/admin/revisions/${rev.number}/schedule`, { body: { publishAt: new Date(at).toISOString(), reason } }), onSuccess: (r) => { toast('success', `Revision ${r.revision} goes live at ${fmt.date(r.publishAt)} for everyone at once.`); onDone(); }, onError: (e: any) => toast('error', e.message) });
  return (
    <Modal open onClose={onClose} title={`Schedule revision #${rev.number}`} footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button loading={save.isPending} onClick={() => save.mutate()}>Schedule publication</Button></>}>
      <div className="space-y-4">
        <Notice>The revision is already staged in the public read model and stays hidden until this minute (seconds are ignored). Every server checks the same platform clock, so it goes live for everyone at once.</Notice>
        <Field label="Publish at (your local time)"><input type="datetime-local" className="input" value={at} onChange={(e) => setAt(e.target.value)} /></Field>
        <Field label="Reason / title"><input className="input" value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
      </div>
    </Modal>
  );
}

function MeritModal({ n, onClose }: { n: number; onClose: () => void }) {
  const [page, setPage] = useState(1);
  const q = useQuery({ queryKey: ['merit', n, page], queryFn: () => api(`/results/admin/revisions/${n}/entries?page=${page}`) });
  return (
    <Modal open onClose={onClose} title={`Merit list · revision #${n}`} wide>
      {q.isLoading ? <LoadingBlock /> : (
        <>
          <table className="min-w-full text-sm">
            <thead className="text-left text-xs uppercase text-slate-500"><tr><th className="py-2">Rank</th><th>Roll</th><th>Shift</th><th className="text-right">Raw</th><th className="text-right">Wrong</th><th className="text-right">Normalised</th><th>Selected</th></tr></thead>
            <tbody className="divide-y divide-slate-100">{q.data.items.map((r: any) => (
              <tr key={r.roll_number}><td className="tnum py-1.5 font-medium">{r.rank}</td><td className="tnum">{r.roll_number}</td><td>{r.shift}</td><td className="tnum text-right">{r.raw}</td><td className="tnum text-right">{r.wrong}</td><td className="tnum text-right font-medium">{Number(r.normalised).toFixed(2)}</td><td>{r.selected_dept ? <Badge tone="green">{r.selected_dept}</Badge> : ''}</td></tr>
            ))}</tbody>
          </table>
          <div className="mt-4 flex justify-end gap-2"><Button variant="secondary" disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</Button><Button variant="secondary" disabled={q.data.items.length < 50} onClick={() => setPage(page + 1)}>Next</Button></div>
        </>
      )}
    </Modal>
  );
}

export function DepartmentsPage() {
  const depts = useQuery({ queryKey: ['depts'], queryFn: () => api('/results/departments'), refetchInterval: 4000 });
  const deliveries = useQuery({ queryKey: ['deliveries'], queryFn: () => api('/results/departments/deliveries'), refetchInterval: 3000 });
  return (
    <>
      <PageHeader title="Recruiting departments" subtitle="Each department receives HMAC-signed notifications of its selected candidates. Delivery is retried with back-off until acknowledged, even after a day of downtime." actions={<SimulatedTag />} />
      <div className="grid gap-6 lg:grid-cols-2">
        <Card title="Departments" padded={false}>
          <DataTable rowKey={(r: any) => r.code} rows={depts.data ?? []} pageSize={10} searchable={(r: any) => `${r.code} ${r.name}`} columns={[
            { key: 'code', header: 'Code', sort: (r: any) => r.code }, { key: 'name', header: 'Name' }, { key: 'v', header: 'Vacancies', align: 'right', render: (r: any) => r.vacancies },
            { key: 'p', header: 'Pending', align: 'right', render: (r: any) => (r.pending ? <Badge tone="amber">{r.pending}</Badge> : 0) }, { key: 'd', header: 'Delivered', align: 'right', render: (r: any) => r.delivered },
          ]} />
        </Card>
        <Card title="Deliveries" padded={false}>
          <DataTable rowKey={(r: any) => r.id} rows={deliveries.data ?? []} pageSize={10} empty="No deliveries yet: they are created when a revision is published" columns={[
            { key: 'dept', header: 'Dept', render: (r: any) => r.dept_code }, { key: 'rev', header: 'Rev', render: (r: any) => `#${r.revision}` },
            { key: 'status', header: 'Status', render: (r: any) => <StatusBadge status={r.status} /> }, { key: 'att', header: 'Attempts', align: 'right', render: (r: any) => r.attempts },
            { key: 'info', header: 'Ack / next try', render: (r: any) => (r.status === 'delivered' ? <code className="text-xs">{r.ack}</code> : <span className="text-xs text-slate-500">next {fmt.date(r.next_attempt_at)} · {r.last_error?.slice(0, 30)}</span>) },
          ]} />
        </Card>
      </div>
    </>
  );
}

export function DepartmentPortal() {
  const { user } = useAuth();
  const sel = useQuery({ queryKey: ['dept-selected'], queryFn: () => api('/results/departments/me/selected'), refetchInterval: 10000 });
  const notes = useQuery({ queryKey: ['dept-notes'], queryFn: () => api('/results/departments/me/notifications'), refetchInterval: 10000 });
  return (
    <>
      <PageHeader title={user?.name ?? 'Department'} subtitle={`Department ${user?.deptCode}: selected candidates and every signed notification sent to you.`} />
      <Card title="Selected candidates" subtitle={sel.data?.published ? `Revision #${sel.data.revision} · ${sel.data.reason}` : undefined} padded={false}>
        {sel.isLoading ? <div className="p-5"><LoadingBlock /></div> : !sel.data?.published ? <Empty title="No published selection yet" /> : (
          <DataTable rowKey={(r: any) => r.roll_number} rows={sel.data.selected} columns={[{ key: 'rank', header: 'Rank', render: (r: any) => r.rank, sort: (r: any) => r.rank }, { key: 'roll', header: 'Roll', render: (r: any) => r.roll_number }, { key: 'name', header: 'Name' }, { key: 'n', header: 'Normalised', align: 'right', render: (r: any) => Number(r.normalised).toFixed(2) }]} />
        )}
      </Card>
      <Card title="Notifications received" subtitle="You can also pull this list at any time, e.g. after your own outage (GET /api/results/departments/me/notifications)." className="mt-6" padded={false}>
        <DataTable rowKey={(r: any) => r.id} rows={notes.data ?? []} empty="Nothing sent yet" columns={[
          { key: 'seq', header: 'Seq', render: (r: any) => r.seq }, { key: 'type', header: 'Type', render: (r: any) => <Badge tone="blue">{r.payload.type}</Badge> },
          { key: 'rev', header: 'Revision', render: (r: any) => `#${r.revision}` }, { key: 'reason', header: 'Reason', render: (r: any) => <span className="text-xs text-slate-600">{r.payload.reason}</span> },
          { key: 'chg', header: 'Added / removed', render: (r: any) => `${r.payload.added?.length ?? 0} / ${r.payload.removed?.length ?? 0}` },
          { key: 'status', header: 'Delivery', render: (r: any) => <span className="flex items-center gap-1"><StatusBadge status={r.status} />{r.ack && <ShieldCheck className="h-4 w-4 text-emerald-600" />}</span> },
        ]} />
      </Card>
    </>
  );
}
