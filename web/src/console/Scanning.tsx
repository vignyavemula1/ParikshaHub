import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, blobUrl, fmt } from '../api';
import { useAuth } from '../App';
import { Badge, Button, Card, DataTable, ErrorBox, Field, LoadingBlock, Modal, Notice, PageHeader, Stat, StatusBadge, useConfirm, useToast } from '../ui';

export function ScanningPage() {
  const qc = useQueryClient(); const toast = useToast(); const { confirm, dialog } = useConfirm(); const { user } = useAuth();
  const stats = useQuery({ queryKey: ['scan-stats'], queryFn: () => api('/exam/scan/stats'), refetchInterval: 3000 });
  const batches = useQuery({ queryKey: ['batches'], queryFn: () => api('/exam/scan/batches'), refetchInterval: 5000 });
  const [status, setStatus] = useState('corrupt');
  const sheets = useQuery({ queryKey: ['sheets', status], queryFn: () => api(`/exam/scan/sheets?status=${status}`), refetchInterval: 5000 });
  const reviews = useQuery({ queryKey: ['reviews'], queryFn: () => api('/exam/review/queue'), refetchInterval: 4000 });
  const [reviewing, setReviewing] = useState<any>(null);
  const close = useMutation({ mutationFn: (s: number) => api(`/exam/admin/close-shift/${s}`, { method: 'POST' }), onSuccess: (r) => { toast('success', `Shift ${r.shift} closed with ${r.readyCount} sheets`); qc.invalidateQueries(); }, onError: (e: any) => toast('error', `${e.message}${e.details?.blocking ? ': ' + e.details.blocking.map((b: any) => `${b.n} ${b.status}`).join(', ') : ''}`) });
  const by = (s: string) => stats.data?.byStatus?.find((r: any) => r.status === s)?.n ?? 0;
  const canClose = user?.role === 'board_admin' || user?.role === 'exam_controller';
  return (
    <>
      {dialog}
      <PageHeader title="Scanning & review" subtitle="District hubs upload sheet batches; uploads resume where they broke and duplicates are absorbed. Unreadable sheets come here for a person."
        actions={canClose && [1, 2, 3].map((s) => <Button key={s} variant="secondary" loading={close.isPending && close.variables === s} onClick={async () => { if (await confirm(`Close scanning for shift ${s}?`, 'Final scoring and publication need every shift closed. Closing is refused while any sheet is still being read, awaiting attendance, awaiting review or corrupt.')) close.mutate(s); }}>Close shift {s}</Button>)} />
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-5">
        <Stat label="Released to scoring" value={fmt.num(by('released'))} tone="green" />
        <Stat label="Awaiting review" value={fmt.num(by('needs_review') + by('mismatch_flagged') + by('duplicate_conflict'))} tone={by('needs_review') ? 'amber' : undefined} />
        <Stat label="Corrupt (isolated)" value={fmt.num(by('corrupt'))} tone={by('corrupt') ? 'red' : undefined} />
        <Stat label="Awaiting attendance" value={fmt.num(by('awaiting_attendance'))} hint={`${fmt.num(by('absent_flagged'))} flagged absent`} />
        <Stat label="Duplicate uploads absorbed" value={fmt.num(stats.data?.duplicateSheetUploads)} hint={`${fmt.num(stats.data?.batches?.duplicate_batch_uploads)} repeated batches`} />
      </div>
      <div className="mt-6 grid gap-6 lg:grid-cols-3">
        <Card title="Shift closures">
          <ul className="space-y-2 text-sm">
            {[1, 2, 3].map((s) => { const c = stats.data?.closures?.find((x: any) => x.shift === s); return (
              <li key={s} className="flex items-center justify-between"><span>Shift {s}</span>{c ? <span className="flex items-center gap-2"><StatusBadge status={c.open ? 'reopened' : 'closed'} /><span className="tnum text-xs text-slate-500">{c.ready_count} sheets</span></span> : <StatusBadge status="open" />}</li>
            ); })}
          </ul>
        </Card>
        <Card title="Batches" className="lg:col-span-2" padded={false}>
          <DataTable rowKey={(r: any) => r.hub_id + r.batch_id} rows={batches.data ?? []} pageSize={5} searchable={(r: any) => `${r.hub_id} ${r.batch_id}`} columns={[
            { key: 'hub', header: 'Hub', render: (r: any) => r.hub_id }, { key: 'batch', header: 'Batch', render: (r: any) => <code className="text-xs">{r.batch_id}</code> },
            { key: 'n', header: 'Sheets', align: 'right', render: (r: any) => r.sheet_count }, { key: 'status', header: 'Status', render: (r: any) => <StatusBadge status={r.status} /> },
            { key: 'att', header: 'Uploads', align: 'right', render: (r: any) => (r.create_attempts > 1 ? <Badge tone="amber">{r.create_attempts}×</Badge> : '1×') },
            { key: 'at', header: 'Completed', render: (r: any) => fmt.date(r.completed_at) },
          ]} />
        </Card>
      </div>
      <Card className="mt-6" title="Human review queue" subtitle="Sheets the machine could not read with confidence, or that conflict with attendance or allocation." padded={false}>
        {reviews.isLoading ? <div className="p-5"><LoadingBlock /></div> : reviews.isError ? <div className="p-5"><ErrorBox error={reviews.error} /></div> : (
          <DataTable rowKey={(r: any) => r.serial} rows={reviews.data.items} empty="Review queue is empty" searchable={(r: any) => `${r.serial} ${r.reason}`} columns={[
            { key: 'serial', header: 'Sheet', render: (r: any) => <code className="text-xs">{r.serial}</code> },
            { key: 'reason', header: 'Reason', render: (r: any) => <span className="text-slate-600">{r.reason.slice(0, 70)}</span> },
            { key: 'st', header: 'Sheet status', render: (r: any) => <StatusBadge status={r.sheet_status} /> },
            { key: 'at', header: 'Queued', render: (r: any) => fmt.date(r.created_at) },
            { key: 'act', header: '', render: (r: any) => (user?.role !== 'ops' ? <Button variant="secondary" onClick={() => setReviewing(r)}>Review</Button> : null) },
          ]} />
        )}
      </Card>
      <Card className="mt-6" title="Sheets by status" padded={false}>
        <DataTable rowKey={(r: any) => r.serial} rows={sheets.data ?? []} searchable={(r: any) => `${r.serial} ${r.roll_number ?? ''}`}
          toolbar={<select className="input w-52" value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Sheet status">{['corrupt', 'needs_review', 'awaiting_attendance', 'absent_flagged', 'mismatch_flagged', 'duplicate_conflict', 'released', 'rejected', 'queued'].map((s) => <option key={s} value={s}>{s.replace(/_/g, ' ')}</option>)}</select>}
          columns={[
            { key: 'serial', header: 'Sheet', render: (r: any) => <code className="text-xs">{r.serial}</code> }, { key: 'hub', header: 'Hub', render: (r: any) => r.hub_id },
            { key: 'roll', header: 'Roll', render: (r: any) => r.roll_number ?? '—' }, { key: 'shift', header: 'Shift', render: (r: any) => r.shift ?? '—' },
            { key: 'status', header: 'Status', render: (r: any) => <StatusBadge status={r.status} /> },
            { key: 'why', header: 'Detail', render: (r: any) => <span className="text-xs text-slate-500">{(r.flag_reason ?? r.issues?.join('; ') ?? '').slice(0, 70)}</span> },
            { key: 'up', header: 'Uploads', align: 'right', render: (r: any) => r.upload_count },
          ]} />
      </Card>
      {reviewing && <ReviewModal item={reviewing} onClose={() => setReviewing(null)} onDone={() => { setReviewing(null); qc.invalidateQueries(); }} />}
    </>
  );
}

function ReviewModal({ item, onClose, onDone }: { item: any; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [img, setImg] = useState<string | null>(null);
  const read = useQuery({ queryKey: ['read', item.serial], queryFn: () => api(`/exam/review/${item.serial}/read`) });
  const [roll, setRoll] = useState(''); const [shift, setShift] = useState(1); const [answers, setAnswers] = useState<string[]>([]); const [reject, setReject] = useState('');
  useEffect(() => { let u: string; blobUrl(`/exam/review/${item.serial}/image`).then((x) => { u = x; setImg(x); }).catch(() => setImg(null)); return () => { if (u) URL.revokeObjectURL(u); }; }, [item.serial]);
  useEffect(() => { if (read.data && !read.data.corrupt) { setRoll(read.data.rollNumber ?? ''); setShift(read.data.shift ?? 1); setAnswers(read.data.responses ?? []); } }, [read.data]);
  const resolve = useMutation({ mutationFn: () => api(`/exam/review/${item.serial}/resolve`, { body: { rollNumber: roll, shift, responses: answers } }), onSuccess: (r) => { toast('success', `Resolved: sheet is now ${r.status}`); onDone(); }, onError: (e: any) => toast('error', e.message) });
  const rej = useMutation({ mutationFn: () => api(`/exam/review/${item.serial}/reject`, { body: { reason: reject } }), onSuccess: () => { toast('success', 'Sheet rejected with reason'); onDone(); }, onError: (e: any) => toast('error', e.message) });
  const amb: number[] = read.data?.ambiguousQuestions ?? [];
  return (
    <Modal open onClose={onClose} title={`Review ${item.serial}`} wide footer={<>
      <input className="input mr-auto max-w-xs" placeholder="Reason to reject (e.g. blank sheet)" value={reject} onChange={(e) => setReject(e.target.value)} />
      <Button variant="danger" disabled={reject.trim().length < 3} loading={rej.isPending} onClick={() => rej.mutate()}>Reject</Button>
      <Button disabled={!read.data || read.data.corrupt || roll.length !== 8} loading={resolve.isPending} onClick={() => resolve.mutate()}>Confirm reading</Button>
    </>}>
      <div className="grid gap-5 md:grid-cols-[auto_1fr]">
        <div className="rounded-lg border border-slate-200 bg-slate-50 p-2">{img ? <img src={img} alt="Scanned sheet" className="max-h-[60vh]" style={{ imageRendering: 'pixelated' }} /> : <p className="p-6 text-sm text-slate-500">Image unavailable</p>}</div>
        <div className="space-y-4">
          <Notice tone="amber">{item.reason}</Notice>
          {read.data?.corrupt ? <ErrorBox error={new Error(`The image cannot be read: ${read.data.error}. Ask the hub to rescan, or reject.`)} /> : (
            <>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Roll number"><input className="input tnum" value={roll} onChange={(e) => setRoll(e.target.value)} /></Field>
                <Field label="Shift"><select className="input" value={shift} onChange={(e) => setShift(Number(e.target.value))}>{[1, 2, 3].map((s) => <option key={s}>{s}</option>)}</select></Field>
              </div>
              <div>
                <p className="label mb-2">Ambiguous answers: set what the candidate marked</p>
                {amb.length === 0 ? <p className="text-sm text-slate-500">No ambiguous answers.</p> : (
                  <div className="grid grid-cols-2 gap-2">
                    {amb.map((q) => (
                      <Field key={q} label={`Question ${q + 1}`}>
                        <select className="input" value={answers[q] ?? ''} onChange={(e) => setAnswers((a) => { const n = [...a]; n[q] = e.target.value; return n; })}>
                          <option value="">Blank</option>{['A', 'B', 'C', 'D'].map((o) => <option key={o}>{o}</option>)}
                        </select>
                      </Field>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}
