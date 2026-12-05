import { History, Info } from 'lucide-react';
import { fmt } from '../api';
import { Badge, Card, KV } from '../ui';

/** A candidate's result: marks, rank, selection, lineage, and why it changed across revisions. */
export function ResultView({ r }: { r: any }) {
  const changes: any[] = r.changes ?? [];
  return (
    <div className="space-y-5">
      <Card title={`Result · Roll ${r.rollNumber}`} subtitle={`Revision ${r.revision} · published ${fmt.date(r.publishedAt)} · ${r.revisionReason}`}
        actions={r.selectedDept ? <Badge tone="green">Selected · {r.selectedDept}</Badge> : <Badge tone="slate">Not selected</Badge>}>
        <div className="grid gap-4 sm:grid-cols-4">
          {[['Normalised marks', r.normalised?.toFixed?.(2) ?? r.normalised], ['Rank', fmt.num(r.rank)], ['Raw marks', r.raw], ['Shift', `Shift ${r.shift}`]].map(([k, v]) => (
            <div key={k as string} className="rounded-lg bg-slate-50 p-3"><p className="label">{k}</p><p className="tnum mt-1 text-xl font-semibold text-navy">{v}</p></div>
          ))}
        </div>
        <div className="mt-5">
          <KV items={[
            ['Correct / wrong / blank', `${r.correct} / ${r.wrong} / ${r.blank}`], ['Multiple marks (scored as wrong)', r.multi], ['Dropped questions (+1 each)', r.dropped],
            ['Answer sheet', <code key="s">{r.sheetSerial}</code>], ['Answer key version', `v${r.keyVersion}`], ['Normalisation version', `#${r.normVersionId}`],
          ]} />
        </div>
      </Card>
      {(changes.length > 0 || (r.previous && (r.previous.raw !== r.raw || r.previous.normalised !== r.normalised))) && (
        <Card title="Why your marks changed" subtitle={r.previous ? `Compared with key v${r.previous.keyVersion} and normalisation #${r.previous.normVersionId}` : undefined}>
          {r.previous && (
            <p className="mb-3 text-sm text-slate-600">Raw marks <b className="tnum">{r.previous.raw}</b> → <b className="tnum">{r.raw}</b>; normalised <b className="tnum">{r.previous.normalised}</b> → <b className="tnum">{r.normalised}</b>.
              {r.normalisationChanged && ' Normalisation was recomputed (new shift and overall statistics), which moves normalised marks even when raw marks are unchanged.'}</p>
          )}
          {changes.length ? (
            <table className="min-w-full text-sm">
              <thead><tr className="text-left text-xs uppercase text-slate-500"><th className="py-2">Question</th><th>Your answer</th><th>Reason</th><th className="text-right">Change</th></tr></thead>
              <tbody className="divide-y divide-slate-100">{changes.map((c) => (
                <tr key={c.q}><td className="py-2 font-medium">Q{c.q}</td><td>{c.yourAnswer}</td><td className="text-slate-600">{c.reason}</td><td className={`tnum text-right font-medium ${c.delta > 0 ? 'text-emerald-700' : 'text-red-700'}`}>{c.delta > 0 ? '+' : ''}{c.delta}</td></tr>
              ))}</tbody>
            </table>
          ) : <p className="flex items-center gap-2 text-sm text-slate-500"><Info className="h-4 w-4" /> No answer-key change affected your answers.</p>}
        </Card>
      )}
      {r.history?.length > 1 && (
        <Card title="Revision history" subtitle="Every correction is a new numbered revision with a reason.">
          <ol className="relative space-y-4 border-l border-slate-200 pl-5">
            {r.history.map((h: any) => (
              <li key={h.revision}>
                <span className="absolute -left-1.5 mt-1.5 h-3 w-3 rounded-full border-2 border-white bg-royal" />
                <div className="flex flex-wrap items-center gap-2"><Badge tone="navy">Rev {h.revision}</Badge><span className="text-xs text-slate-500">{fmt.date(h.publishedAt)}</span></div>
                <p className="mt-1 text-sm text-slate-700">{h.reason}</p>
                <p className="tnum text-sm text-slate-500"><History className="mr-1 inline h-3.5 w-3.5" />normalised {h.normalised} · rank {h.rank}{h.selectedDept ? ` · selected (${h.selectedDept})` : ''}</p>
              </li>
            ))}
          </ol>
        </Card>
      )}
    </div>
  );
}
