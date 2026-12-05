import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Play } from 'lucide-react';
import { api, fmt } from '../api';
import { useAuth } from '../App';
import { Badge, Button, Card, DataTable, Field, LoadingBlock, Modal, Notice, PageHeader, StatusBadge, useConfirm, useToast, ErrorBox } from '../ui';

export function EvaluationPage() {
  const qc = useQueryClient(); const toast = useToast(); const { confirm, dialog } = useConfirm(); const { user } = useAuth();
  const [shift, setShift] = useState(1);
  const summary = useQuery({ queryKey: ['obj-summary', shift], queryFn: () => api(`/evaluation/objections/summary?shift=${shift}`), refetchInterval: 5000 });
  const runs = useQuery({ queryKey: ['eval-runs'], queryFn: () => api('/evaluation/admin/runs'), refetchInterval: 3000 });
  const ready = useQuery({ queryKey: ['readiness'], queryFn: () => api('/evaluation/admin/readiness'), refetchInterval: 5000 });
  const [deciding, setDeciding] = useState<any>(null);
  const publish = useMutation({ mutationFn: () => api(`/evaluation/keys/${shift}/publish-revised`, { method: 'POST' }), onSuccess: (r) => { toast('success', `Shift ${r.shift} key v${r.version} is final. ${r.objectionsDecided} objection(s) decided; re-scoring of ALL shifts started.`); qc.invalidateQueries(); }, onError: (e: any) => toast('error', e.message) });
  const startRun = useMutation({ mutationFn: (requireFinal: boolean) => api('/evaluation/admin/runs', { body: { requireFinal, reason: requireFinal ? 'final scoring run' : 'provisional scoring run' } }), onSuccess: (r) => { toast('success', `Run started over ${r.sheets} sheets in ${r.tasks} chunks${r.final ? ' (final)' : ''}`); qc.invalidateQueries(); }, onError: (e: any) => toast('error', `${e.message}${Array.isArray(e.details) ? ': ' + e.details.join('; ') : ''}`) });
  const key = summary.data?.key;
  const isExpert = user?.role === 'subject_expert' || user?.role === 'board_admin';
  return (
    <>
      {dialog}
      <PageHeader title="Answer keys & scoring" subtitle="Keys are versioned data. A revised key always triggers re-scoring of every shift, so no shift is ever left on an old key."
        actions={isExpert && <>
          <Button variant="secondary" loading={startRun.isPending} onClick={() => startRun.mutate(false)}><Play className="h-4 w-4" /> Provisional run</Button>
          <Button loading={startRun.isPending} onClick={async () => { if (await confirm('Start a final scoring run?', 'Requires all shifts closed and every key final. The result becomes a publishable draft revision.')) startRun.mutate(true); }}>Final run</Button>
        </>} />
      <Card title="Readiness for a final, publishable result" className="mb-6">
        {ready.isLoading ? <LoadingBlock rows={2} /> : ready.data?.ready ? <Notice tone="green">Ready: every shift is closed, every released sheet has arrived, and every key is final.</Notice> : (
          <ul className="grid gap-1 text-sm text-slate-600 sm:grid-cols-2">{(ready.data?.reasons ?? []).map((r: string) => <li key={r}>• {r}</li>)}</ul>
        )}
      </Card>
      <div className="mb-4 flex gap-2">{[1, 2, 3].map((s) => <Button key={s} variant={s === shift ? 'primary' : 'secondary'} onClick={() => setShift(s)}>Shift {s}</Button>)}</div>
      <div className="grid gap-6 lg:grid-cols-3">
        <Card title={`Shift ${shift} key`} subtitle={key ? `Version ${key.version}` : undefined} actions={key && <StatusBadge status={key.status} />}>
          {!key ? <LoadingBlock /> : (
            <>
              <div className="grid grid-cols-6 gap-1 text-center text-[11px]">
                {key.answers.map((a: any) => <div key={a.q} className={`rounded px-0.5 py-0.5 ${a.dropped ? 'bg-amber-100 text-amber-800' : a.correct.length > 1 ? 'bg-royal-50 text-royal' : 'bg-slate-100 text-slate-700'}`}><span className="text-slate-400">{a.q}</span> {a.dropped ? '×' : a.correct.join('/')}</div>)}
              </div>
              {isExpert && key.status === 'provisional' && <Button className="mt-4 w-full" loading={publish.isPending} onClick={async () => { if (await confirm(`Publish the revised key for shift ${shift}?`, 'Applies every upheld decision, makes the key final, decides every paid objection (refunds go out exactly once) and starts re-scoring of all three shifts.')) publish.mutate(); }}>Publish revised (final) key</Button>}
            </>
          )}
        </Card>
        <Card title="Objected questions" subtitle="Paid objections must be decided before the revised key can be published." className="lg:col-span-2" padded={false}>
          {summary.isLoading ? <div className="p-5"><LoadingBlock /></div> : summary.isError ? <div className="p-5"><ErrorBox error={summary.error} /></div> : (
            <DataTable rowKey={(r: any) => String(r.question)} rows={summary.data.questions} empty="No objections for this shift" pageSize={8} columns={[
              { key: 'q', header: 'Question', render: (r: any) => <b>Q{r.question}</b>, sort: (r: any) => r.question },
              { key: 'cur', header: 'Current answer', render: (r: any) => r.currentAnswer?.correct?.join('/') },
              { key: 'n', header: 'Objections', align: 'right', render: (r: any) => `${r.paid} paid / ${r.objections}`, sort: (r: any) => r.paid },
              { key: 'd', header: 'Decision', render: (r: any) => (r.decision ? <span className="flex items-center gap-1"><StatusBadge status={r.decision.decision} />{r.decision.dropped ? <Badge tone="amber">drop</Badge> : r.decision.new_correct ? <Badge tone="blue">{r.decision.new_correct.join('/')}</Badge> : null}</span> : <StatusBadge status="pending" />) },
              { key: 'act', header: '', render: (r: any) => (isExpert && key?.status === 'provisional' ? <Button variant="secondary" onClick={() => setDeciding(r)}>Decide</Button> : null) },
            ]} />
          )}
        </Card>
      </div>
      <Card title="Scoring runs" subtitle="Each run is split into chunks processed by the scoring workers; a crashed worker's chunk is redelivered and scored once." className="mt-6" padded={false}>
        <DataTable rowKey={(r: any) => r.id} rows={runs.data ?? []} pageSize={6} columns={[
          { key: 'n', header: '#', render: (r: any) => r.number, sort: (r: any) => r.number },
          { key: 'kind', header: 'Kind', render: (r: any) => <Badge tone="blue">{r.kind}</Badge> },
          { key: 'status', header: 'Status', render: (r: any) => <StatusBadge status={r.status} /> },
          { key: 'final', header: 'Publishable', render: (r: any) => (r.final ? <Badge tone="green">final</Badge> : <Badge>provisional</Badge>) },
          { key: 'keys', header: 'Key versions', render: (r: any) => Object.entries(r.key_versions).map(([s, v]) => `S${s}:v${v}`).join(' ') },
          { key: 'progress', header: 'Chunks', align: 'right', render: (r: any) => `${r.done_tasks}/${r.total_tasks}` },
          { key: 'sheets', header: 'Sheets', align: 'right', render: (r: any) => fmt.num(r.sheet_count) },
          { key: 'norm', header: 'Normalisation', render: (r: any) => (r.norm_params ? <span className="text-xs text-slate-500">#{r.norm_version_id} · μ {r.norm_params.overall.mean.toFixed(2)} σ {r.norm_params.overall.sd.toFixed(2)}</span> : '—') },
          { key: 'reason', header: 'Reason', render: (r: any) => <span className="text-xs text-slate-500">{r.reason}</span> },
        ]} />
      </Card>
      {deciding && <DecideModal shift={shift} q={deciding} onClose={() => setDeciding(null)} onDone={() => { setDeciding(null); qc.invalidateQueries({ queryKey: ['obj-summary'] }); }} />}
    </>
  );
}

function DecideModal({ shift, q, onClose, onDone }: { shift: number; q: any; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [decision, setDecision] = useState<'upheld' | 'rejected'>('rejected'); const [mode, setMode] = useState<'change' | 'drop'>('change');
  const [answers, setAnswers] = useState<string[]>(q.currentAnswer?.correct ?? []); const [note, setNote] = useState('');
  const save = useMutation({
    mutationFn: () => api(`/evaluation/keys/${shift}/decisions`, { body: { question: q.question, decision, ...(decision === 'upheld' ? (mode === 'drop' ? { drop: true } : { newCorrect: answers }) : {}), note: note || undefined } }),
    onSuccess: () => { toast('success', `Decision saved for Q${q.question}`); onDone(); }, onError: (e: any) => toast('error', e.message),
  });
  return (
    <Modal open onClose={onClose} title={`Decide Q${q.question} (shift ${shift})`} footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button loading={save.isPending} disabled={decision === 'upheld' && mode === 'change' && !answers.length} onClick={() => save.mutate()}>Save decision</Button></>}>
      <div className="space-y-4">
        <p className="text-sm text-slate-600">Current answer: <b>{q.currentAnswer?.correct?.join('/')}</b> · {q.paid} paid objection(s)</p>
        <div className="flex gap-2">{(['rejected', 'upheld'] as const).map((d) => <Button key={d} variant={decision === d ? 'primary' : 'secondary'} onClick={() => setDecision(d)}>{d === 'upheld' ? 'Uphold' : 'Reject'}</Button>)}</div>
        {decision === 'upheld' && (
          <>
            <div className="flex gap-2">{(['change', 'drop'] as const).map((m) => <Button key={m} variant={mode === m ? 'primary' : 'secondary'} onClick={() => setMode(m)}>{m === 'change' ? 'Change correct answer(s)' : 'Drop question (+1 to all)'}</Button>)}</div>
            {mode === 'change' && (
              <div className="flex gap-3">{['A', 'B', 'C', 'D'].map((o) => <label key={o} className="flex items-center gap-1.5 text-sm"><input type="checkbox" className="h-4 w-4 accent-royal" checked={answers.includes(o)} onChange={(e) => setAnswers((a) => (e.target.checked ? [...a, o].sort() : a.filter((x) => x !== o)))} />{o}</label>)}</div>
            )}
            <p className="text-xs text-slate-500">Choosing more than one correct answer accepts any of them. Every candidate who objected to this question is refunded ₹100 for it, exactly once.</p>
          </>
        )}
        <Field label="Note (optional)"><input className="input" value={note} onChange={(e) => setNote(e.target.value)} /></Field>
      </div>
    </Modal>
  );
}
