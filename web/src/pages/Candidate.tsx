import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Circle, Download, ExternalLink, FileText, LogOut, Upload, Wallet, MapPin, IdCard, Trophy, Bell, Scale, ImageIcon, RefreshCw } from 'lucide-react';
import { api, blobUrl, download, fmt } from '../api';
import { useAuth } from '../App';
import { Badge, Button, Card, DataTable, Empty, ErrorBox, Field, KV, LoadingBlock, Logo, Modal, Notice, Progress, StatusBadge, useToast, SimulatedTag } from '../ui';
import { ResultView } from './ResultView';

export function CandidatePortal() {
  const { user, logout } = useAuth(); const nav = useNavigate();
  const me = useQuery({ queryKey: ['me'], queryFn: () => api('/registration/me'), refetchInterval: 10000 });
  const seat = useQuery({ queryKey: ['seat'], queryFn: () => api('/allocation/allocations/me'), refetchInterval: 15000 });
  const card = useQuery({ queryKey: ['admitcard'], queryFn: () => api('/public/admit-cards/me'), refetchInterval: 5000 });
  const result = useQuery({ queryKey: ['myresult'], queryFn: () => api('/public/results/me'), refetchInterval: 20000 });
  const m = me.data;
  const steps: [string, boolean][] = [
    ['Application', !!m], ['Fee', m?.feeStatus === 'paid' || m?.feeStatus === 'waived'], ['Seat allocated', !!seat.data?.allocated],
    ['Admit card', card.data?.status === 'generated'], ['Result', !!result.data?.found],
  ];
  return (
    <div className="min-h-full">
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-6xl items-center gap-4 px-4 py-3 sm:px-6">
          <Link to="/"><Logo /></Link>
          <div className="ml-auto flex items-center gap-3 text-sm">
            <span className="hidden text-slate-600 sm:block">{user?.name}</span>
            <Button variant="ghost" onClick={() => { logout(); nav('/'); }}><LogOut className="h-4 w-4" /> Sign out</Button>
          </div>
        </div>
      </header>
      <main className="mx-auto max-w-6xl space-y-6 px-4 py-6 sm:px-6">
        {me.isLoading ? <Card><LoadingBlock /></Card> : me.isError ? <ErrorBox error={me.error} onRetry={() => me.refetch()} /> : (
          <>
            <ProfileHeader m={m} />
            <div className="card flex flex-wrap items-center gap-x-6 gap-y-3 px-5 py-4">
              {steps.map(([label, done], i) => (
                <div key={label} className="flex items-center gap-2 text-sm">
                  {done ? <CheckCircle2 className="h-5 w-5 text-emerald-600" /> : <Circle className="h-5 w-5 text-slate-300" />}
                  <span className={done ? 'font-medium text-navy' : 'text-slate-500'}>{label}</span>
                  {i < steps.length - 1 && <span className="ml-4 hidden h-px w-8 bg-slate-200 md:block" />}
                </div>
              ))}
            </div>
            <div className="grid gap-6 lg:grid-cols-2">
              <FeeCard m={m} />
              <SeatCard seat={seat} />
            </div>
            <AdmitCardCard card={card} />
            <ResultSection result={result} />
            <ObjectionsCard />
            <div className="grid gap-6 lg:grid-cols-2">
              <PaymentsCard />
              <NotificationsCard />
            </div>
            <SheetCard />
          </>
        )}
      </main>
    </div>
  );
}

function ProfileHeader({ m }: { m: any }) {
  const qc = useQueryClient(); const toast = useToast(); const fileRef = useRef<HTMLInputElement>(null);
  const [photo, setPhoto] = useState<string | null>(null);
  useEffect(() => { let url: string | null = null; blobUrl('/registration/me/photo').then((u) => { url = u; setPhoto(u); }).catch(() => setPhoto(null)); return () => { if (url) URL.revokeObjectURL(url); }; }, [m?.photoVersion]);
  const upload = useMutation({
    mutationFn: (f: File) => api('/registration/me/photo', { method: 'PUT', raw: f, contentType: f.type || 'application/octet-stream' }),
    onSuccess: (r) => { toast('success', `Photo updated (version ${r.photoVersion}). Your admit card will be regenerated with priority.`); qc.invalidateQueries(); },
    onError: (e: any) => toast('error', e.message),
  });
  return (
    <div className="card flex flex-wrap items-center gap-5 p-5">
      <div className="relative">
        {photo ? <img src={photo} alt="Your photo" className="h-20 w-16 rounded-lg border border-slate-200 object-cover" /> : <div className="flex h-20 w-16 items-center justify-center rounded-lg bg-slate-100"><ImageIcon className="h-6 w-6 text-slate-400" /></div>}
      </div>
      <div className="min-w-0 flex-1">
        <h1 className="text-xl font-semibold text-navy">{m.fullName}</h1>
        <p className="text-sm text-slate-500">Roll <span className="tnum font-medium text-slate-700">{m.rollNumber}</span> · DOB {fmt.day(m.dob)} · {m.phone} · Applied {fmt.date(m.appliedAt)}</p>
        <div className="mt-2 flex flex-wrap gap-1.5">
          <Badge tone="blue">{m.deptCode}</Badge>{m.districtPrefs.map((d: string, i: number) => <Badge key={d}>Pref {i + 1}: {d}</Badge>)}
          {m.needsGroundFloor && <Badge tone="amber">Ground floor</Badge>}{m.needsScribe && <Badge tone="amber">Scribe</Badge>}
        </div>
      </div>
      <input ref={fileRef} type="file" accept="image/png,image/jpeg" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) upload.mutate(f); e.target.value = ''; }} />
      <Button variant="secondary" loading={upload.isPending} onClick={() => fileRef.current?.click()}><Upload className="h-4 w-4" /> Update photo</Button>
    </div>
  );
}

function FeeCard({ m }: { m: any }) {
  const qc = useQueryClient(); const toast = useToast();
  const pay = useMutation({ mutationFn: () => api('/payments/exam-fee', { method: 'POST' }), onSuccess: (r) => { toast(r.status === 'unknown' ? 'info' : 'success', r.message); setTimeout(() => qc.invalidateQueries(), 1500); }, onError: (e: any) => toast('error', e.message) });
  const status = m.feeStatus;
  return (
    <Card title={<span className="inline-flex items-center gap-2"><Wallet className="h-4 w-4 text-royal" /> Examination fee</span>} actions={<StatusBadge status={status} />}>
      {status === 'unpaid' ? (
        <div className="space-y-3">
          <p className="text-sm text-slate-600">Pay the examination fee of <b>₹500</b> to complete your application. If the gateway does not answer, do not pay again: we confirm the payment automatically.</p>
          <div className="flex items-center gap-2"><Button loading={pay.isPending} onClick={() => pay.mutate()}>Pay ₹500</Button><SimulatedTag /></div>
        </div>
      ) : (
        <KV items={[['Status', status === 'waived' ? 'Fee waived' : 'Paid'], ['Amount', status === 'waived' ? '₹0' : '₹500']]} />
      )}
    </Card>
  );
}

function SeatCard({ seat }: { seat: any }) {
  return (
    <Card title={<span className="inline-flex items-center gap-2"><MapPin className="h-4 w-4 text-royal" /> Examination centre</span>} actions={seat.data?.allocated ? <Badge tone="green">Allocated · v{seat.data.version}</Badge> : null}>
      {seat.isLoading ? <LoadingBlock rows={2} /> : !seat.data?.allocated ? <Empty title="Not allocated yet">Seats are allocated after the application window closes.</Empty> : (
        <>
          {seat.data.reason === 'centre_cancelled' && <div className="mb-3"><Notice tone="amber">Your original centre was cancelled. You have been moved to this centre and a new admit card was issued.</Notice></div>}
          <KV items={[['Centre', `${seat.data.centreName} (${seat.data.centreCode})`], ['District', seat.data.district], ['Shift', fmt.shift(seat.data.shift)], ['Seat', `${seat.data.seatNo}${seat.data.groundFloor ? ' · ground floor' : ''}${seat.data.scribe ? ' · scribe' : ''}`]]} />
          {seat.data.outsidePreference && <p className="mt-3 text-xs text-amber-700">All three preferred districts were full when your application was reached, so you were placed in the nearest available centre.</p>}
        </>
      )}
    </Card>
  );
}

function AdmitCardCard({ card }: { card: any }) {
  const toast = useToast(); const [busy, setBusy] = useState(false);
  const d = card.data;
  return (
    <Card title={<span className="inline-flex items-center gap-2"><IdCard className="h-4 w-4 text-royal" /> Admit card</span>} actions={d && <StatusBadge status={d.status} />}>
      {card.isLoading ? <LoadingBlock rows={2} /> : card.isError ? <ErrorBox error={card.error} /> : d.status === 'not_released' ? <Empty title="Not released yet">{d.message}</Empty>
        : d.status === 'queued' ? (
          <div className="space-y-3">
            <p className="text-sm text-slate-700">{d.message}</p>
            {d.position && <Progress value={Math.max(0, d.pending - d.position)} max={d.pending} />}
            <p className="text-xs text-slate-500">Position <b className="tnum">{fmt.num(d.position)}</b> of {fmt.num(d.pending)} in the queue{d.estimatedSeconds ? ` · about ${Math.ceil(d.estimatedSeconds / 60)} min` : ''}{d.reason === 'photo_updated' || d.reason === 'centre_cancelled' ? ' · reissue with priority' : ''}. This page refreshes on its own.</p>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-4">
            <div className="flex-1"><KV items={[['Version', `v${d.version}`], ['Centre', `${d.centreName} (${d.centreCode})`], ['Shift', fmt.shift(d.shift)], ['Seat', d.seatNo]]} /></div>
            <div className="flex flex-col gap-2">
              <Button loading={busy} onClick={async () => { setBusy(true); try { await download('/public/admit-cards/me/download', `admit-card-${d.rollNumber}-v${d.version}.pdf`); } catch (e: any) { toast('error', e.message); } finally { setBusy(false); } }}><Download className="h-4 w-4" /> Download PDF</Button>
              <Link to={`/verify/${d.token}`} className="inline-flex items-center justify-center gap-1.5 text-sm text-royal"><ExternalLink className="h-3.5 w-3.5" /> Check QR status</Link>
            </div>
          </div>
        )}
    </Card>
  );
}

function ResultSection({ result }: { result: any }) {
  if (result.isLoading) return <Card><LoadingBlock rows={3} /></Card>;
  if (result.isError) return <ErrorBox error={result.error} />;
  if (!result.data?.published) return <Card title={<span className="inline-flex items-center gap-2"><Trophy className="h-4 w-4 text-royal" /> Result</span>}><Empty title="Results are not published yet">They appear here at the announced minute.</Empty></Card>;
  if (!result.data.found) return <Card title="Result"><Empty title="No result for your roll number">If you sat the exam, your sheet may still be under review.</Empty></Card>;
  return <ResultView r={result.data} />;
}

function ObjectionsCard() {
  const qc = useQueryClient(); const toast = useToast();
  const keys = useQuery({ queryKey: ['keys'], queryFn: () => api('/evaluation/keys/current') });
  const mine = useQuery({ queryKey: ['objections'], queryFn: () => api('/evaluation/objections/me'), refetchInterval: 8000 });
  const me = useQuery({ queryKey: ['me'], queryFn: () => api('/registration/me') });
  const [open, setOpen] = useState(false); const [qs, setQs] = useState(''); const [comment, setComment] = useState('');
  const file = useMutation({
    mutationFn: () => api('/evaluation/objections', { body: { questions: qs.split(/[\s,]+/).filter(Boolean).map(Number), comment: comment || undefined } }),
    onSuccess: (r) => { toast('success', `Objection filed on ${r.questions.length} question(s). Fee ₹${r.fee}: pay to submit it for review.`); setOpen(false); setQs(''); setComment(''); setTimeout(() => qc.invalidateQueries({ queryKey: ['objections'] }), 800); },
    onError: (e: any) => toast('error', e.message),
  });
  const pay = useMutation({ mutationFn: (id: string) => api(`/payments/objections/${id}`, { method: 'POST' }), onSuccess: (r) => { toast('success', r.message); setTimeout(() => qc.invalidateQueries(), 1500); }, onError: (e: any) => toast('error', e.message) });
  const myKey = keys.data?.find((k: any) => k.shift === me.data?.shift);
  return (
    <Card title={<span className="inline-flex items-center gap-2"><Scale className="h-4 w-4 text-royal" /> Answer key & objections</span>}
      subtitle="₹100 per question, refunded exactly once if your objection is upheld."
      actions={<Button variant="secondary" disabled={myKey?.status !== 'provisional'} onClick={() => setOpen(true)}>Raise objection</Button>}>
      {myKey ? (
        <div className="mb-4">
          <p className="text-sm text-slate-600">Shift {myKey.shift} key <b>v{myKey.version}</b> <StatusBadge status={myKey.status} /></p>
          <div className="mt-2 grid grid-cols-10 gap-1 text-center text-[11px] sm:grid-cols-15 md:grid-cols-[repeat(25,minmax(0,1fr))]">
            {myKey.answers.slice(0, 50).map((a: any) => (<div key={a.q} className={`rounded px-1 py-0.5 ${a.dropped ? 'bg-amber-100 text-amber-800' : 'bg-slate-100 text-slate-700'}`} title={a.dropped ? 'dropped' : ''}><span className="text-slate-400">{a.q}</span> {a.dropped ? '×' : a.correct.join('/')}</div>))}
          </div>
          <p className="mt-1 text-xs text-slate-400">First 50 of 150 questions shown.</p>
        </div>
      ) : <p className="mb-4 text-sm text-slate-500">The key for your shift appears once your seat and shift are known.</p>}
      <DataTable rowKey={(r: any) => r.id} rows={mine.data ?? []} empty="You have not raised any objections" columns={[
        { key: 'questions', header: 'Questions', render: (r: any) => r.questions.join(', ') },
        { key: 'fee', header: 'Fee', render: (r: any) => fmt.inr(r.questions.length * 100), align: 'right' },
        { key: 'status', header: 'Status', render: (r: any) => <StatusBadge status={r.status} /> },
        { key: 'upheld', header: 'Upheld', render: (r: any) => (r.upheld ? (r.upheld.length ? r.upheld.join(', ') : 'none') : '—') },
        { key: 'refund', header: 'Refund', render: (r: any) => (r.refund_amount ? fmt.inr(r.refund_amount) : '—'), align: 'right' },
        { key: 'act', header: '', render: (r: any) => (r.status === 'awaiting_payment' ? <Button loading={pay.isPending && pay.variables === r.id} onClick={() => pay.mutate(r.id)}>Pay {fmt.inr(r.questions.length * 100)}</Button> : null) },
      ]} />
      <Modal open={open} onClose={() => setOpen(false)} title="Raise an objection" footer={<><Button variant="secondary" onClick={() => setOpen(false)}>Cancel</Button><Button loading={file.isPending} onClick={() => file.mutate()}>File objection</Button></>}>
        <div className="space-y-4">
          <Field label="Question numbers" hint="Comma separated, 1–150"><input className="input" value={qs} onChange={(e) => setQs(e.target.value)} placeholder="e.g. 12, 47" /></Field>
          <Field label="Comment (optional)"><textarea className="input" rows={3} value={comment} onChange={(e) => setComment(e.target.value)} /></Field>
          <Notice>Fee: ₹{100 * qs.split(/[\s,]+/).filter(Boolean).length}. You pay after filing; only paid objections are reviewed.</Notice>
        </div>
      </Modal>
    </Card>
  );
}

function PaymentsCard() {
  const q = useQuery({ queryKey: ['payments'], queryFn: () => api('/payments/me'), refetchInterval: 10000 });
  const rows = [...(q.data?.payments ?? []).map((p: any) => ({ ...p, kind: p.purpose === 'exam_fee' ? 'Exam fee' : 'Objection', at: p.created_at })),
    ...(q.data?.refunds ?? []).map((r: any) => ({ ...r, kind: `Refund (${r.reason.replace(/_/g, ' ')})`, at: r.created_at, amount: -r.amount }))];
  return (
    <Card title="Payments & refunds" padded={false} actions={<Button variant="ghost" onClick={() => q.refetch()}><RefreshCw className="h-4 w-4" /></Button>}>
      {q.isLoading ? <div className="p-5"><LoadingBlock /></div> : (
        <DataTable rowKey={(r: any) => r.id} rows={rows} pageSize={6} empty="No payments yet" columns={[
          { key: 'kind', header: 'Item' }, { key: 'amount', header: 'Amount', render: (r: any) => (r.amount < 0 ? `−${fmt.inr(-r.amount)}` : fmt.inr(r.amount)), align: 'right' },
          { key: 'status', header: 'Status', render: (r: any) => <StatusBadge status={r.status} /> }, { key: 'at', header: 'Date', render: (r: any) => fmt.date(r.at) },
        ]} />
      )}
    </Card>
  );
}

function NotificationsCard() {
  const q = useQuery({ queryKey: ['notifications'], queryFn: () => api('/notifications/notifications/me'), refetchInterval: 15000 });
  return (
    <Card title={<span className="inline-flex items-center gap-2"><Bell className="h-4 w-4 text-royal" /> Messages sent to you</span>} padded={false} actions={<SimulatedTag />}>
      {q.isLoading ? <div className="p-5"><LoadingBlock /></div> : (q.data ?? []).length === 0 ? <Empty title="No messages yet" /> : (
        <ul className="divide-y divide-slate-100">
          {q.data.slice(0, 8).map((n: any, i: number) => (
            <li key={i} className="px-5 py-3 text-sm">
              <div className="flex items-center gap-2"><Badge tone={n.channel === 'whatsapp' ? 'green' : 'blue'}>{n.channel}</Badge><StatusBadge status={n.status} /><span className="ml-auto text-xs text-slate-400">{fmt.date(n.created_at)}</span></div>
              <p className="mt-1 text-slate-600">{n.text}</p>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function SheetCard() {
  const [url, setUrl] = useState<string | null>(null); const [err, setErr] = useState<string | null>(null); const [open, setOpen] = useState(false);
  const load = async () => { setErr(null); try { setUrl(await blobUrl('/exam/sheets/me')); setOpen(true); } catch { setErr('Your scanned answer sheet is not available yet.'); } };
  return (
    <Card title={<span className="inline-flex items-center gap-2"><FileText className="h-4 w-4 text-royal" /> Your answer sheet</span>} subtitle="Only you can see your scanned sheet.">
      <div className="flex items-center gap-3"><Button variant="secondary" onClick={load}>View scanned sheet</Button>{err && <span className="text-sm text-slate-500">{err}</span>}</div>
      <Modal open={open} onClose={() => setOpen(false)} title="Scanned answer sheet">{url && <img src={url} alt="Your scanned OMR sheet" className="mx-auto max-h-[70vh] rounded border border-slate-200" style={{ imageRendering: 'pixelated' }} />}</Modal>
    </Card>
  );
}
