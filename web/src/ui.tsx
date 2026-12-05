import { createContext, useContext, useEffect, useMemo, useState, useCallback, type ReactNode } from 'react';
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronUp, Info, Loader2, Search, X, XCircle, Inbox } from 'lucide-react';
import { ApiError } from './api';

// ---------- Buttons, badges, cards ----------
type Variant = 'primary' | 'secondary' | 'danger' | 'ghost';
const variants: Record<Variant, string> = {
  primary: 'bg-royal text-white hover:bg-royal-600 shadow-sm',
  secondary: 'bg-white text-slate-700 border border-slate-300 hover:bg-slate-50',
  danger: 'bg-red-600 text-white hover:bg-red-700 shadow-sm',
  ghost: 'text-slate-600 hover:bg-slate-100',
};
export function Button({ variant = 'primary', loading, className = '', children, ...p }: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; loading?: boolean }) {
  return (
    <button {...p} disabled={p.disabled || loading}
      className={`inline-flex items-center justify-center gap-2 rounded-lg px-3.5 py-2 text-sm font-medium transition focus:outline-none focus-visible:ring-2 focus-visible:ring-royal/40 disabled:cursor-not-allowed disabled:opacity-60 ${variants[variant]} ${className}`}>
      {loading && <Loader2 className="h-4 w-4 animate-spin" />}{children}
    </button>
  );
}

const tones = {
  green: 'bg-emerald-50 text-emerald-700 ring-emerald-600/20', amber: 'bg-amber-50 text-amber-800 ring-amber-600/20', red: 'bg-red-50 text-red-700 ring-red-600/20',
  blue: 'bg-royal-50 text-royal ring-royal/20', slate: 'bg-slate-100 text-slate-700 ring-slate-500/20', navy: 'bg-navy text-white ring-navy',
};
export type Tone = keyof typeof tones;
export function Badge({ tone = 'slate', children }: { tone?: Tone; children: ReactNode }) {
  return <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset ${tones[tone]}`}>{children}</span>;
}

/** Map any status word used by the platform to a badge colour. */
export function StatusBadge({ status }: { status?: string | null }) {
  const s = String(status ?? '—');
  const tone: Tone = /^(success|paid|waived|generated|delivered|completed|published|released|up|ok|resolved|succeeded|valid|final|upheld)$/.test(s) ? 'green'
    : /^(pending|queued|unknown|created|scoring|normalising|scheduled|draft|sent|awaiting|uploading|awaiting_attendance|awaiting_payment|needs_review|provisional|running|degraded)/.test(s) ? 'amber'
      : /^(failed|revoked|corrupt|down|duplicate|undelivered|absent_flagged|rejected|lapsed|cancelled|mismatch|withdrawn|invalid)/.test(s) ? 'red' : 'slate';
  return <Badge tone={tone}>{s.replace(/_/g, ' ')}</Badge>;
}

export function Card({ title, subtitle, actions, children, className = '', padded = true }: { title?: ReactNode; subtitle?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string; padded?: boolean }) {
  return (
    <section className={`card ${className}`}>
      {(title || actions) && (
        <header className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-100 px-5 py-4">
          <div><h3 className="text-[15px] font-semibold text-navy">{title}</h3>{subtitle && <p className="mt-0.5 text-sm text-slate-500">{subtitle}</p>}</div>
          {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
        </header>
      )}
      <div className={padded ? 'p-5' : ''}>{children}</div>
    </section>
  );
}

export function Stat({ label, value, hint, tone, icon }: { label: string; value: ReactNode; hint?: ReactNode; tone?: 'green' | 'amber' | 'red'; icon?: ReactNode }) {
  const bar = tone === 'green' ? 'bg-emerald-500' : tone === 'amber' ? 'bg-amber-500' : tone === 'red' ? 'bg-red-500' : 'bg-royal';
  return (
    <div className="card relative overflow-hidden p-4">
      <span className={`absolute inset-y-0 left-0 w-1 ${bar}`} />
      <div className="flex items-center justify-between"><p className="label">{label}</p>{icon && <span className="text-slate-400">{icon}</span>}</div>
      <p className="tnum mt-2 text-2xl font-semibold text-navy">{value}</p>
      {hint && <p className="mt-1 text-xs text-slate-500">{hint}</p>}
    </div>
  );
}

export function Progress({ value, max, tone = 'royal' }: { value: number; max: number; tone?: 'royal' | 'green' | 'amber' | 'red' }) {
  const pct = max > 0 ? Math.min(100, (value / max) * 100) : 0;
  const c = { royal: 'bg-royal', green: 'bg-emerald-500', amber: 'bg-amber-500', red: 'bg-red-500' }[tone];
  return <div className="h-2 w-full overflow-hidden rounded-full bg-slate-100"><div className={`h-full rounded-full ${c} transition-all`} style={{ width: `${pct}%` }} /></div>;
}

export function Field({ label, hint, error, children }: { label: string; hint?: string; error?: string; children: ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1 block text-sm font-medium text-slate-700">{label}</span>
      {children}
      {error ? <span className="mt-1 block text-xs text-red-600">{error}</span> : hint ? <span className="mt-1 block text-xs text-slate-500">{hint}</span> : null}
    </label>
  );
}

export function KV({ items }: { items: [string, ReactNode][] }) {
  return (
    <dl className="grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-2">
      {items.map(([k, v]) => (<div key={k}><dt className="label">{k}</dt><dd className="mt-0.5 text-sm text-slate-800">{v ?? '—'}</dd></div>))}
    </dl>
  );
}

// ---------- States ----------
export const Skeleton = ({ className = 'h-4 w-full' }: { className?: string }) => <div className={`skeleton ${className}`} />;
export function LoadingBlock({ rows = 4 }: { rows?: number }) {
  return <div className="space-y-3">{Array.from({ length: rows }, (_, i) => <Skeleton key={i} className={`h-4 ${i % 2 ? 'w-3/4' : 'w-full'}`} />)}</div>;
}
export function Empty({ title, children, icon }: { title: string; children?: ReactNode; icon?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center py-10 text-center">
      <div className="mb-3 rounded-full bg-slate-100 p-3 text-slate-400">{icon ?? <Inbox className="h-6 w-6" />}</div>
      <p className="text-sm font-medium text-slate-700">{title}</p>
      {children && <p className="mt-1 max-w-sm text-sm text-slate-500">{children}</p>}
    </div>
  );
}
export function ErrorBox({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const e = error as ApiError;
  return (
    <div className="flex items-start gap-3 rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-800">
      <XCircle className="mt-0.5 h-5 w-5 shrink-0" />
      <div className="flex-1">
        <p className="font-medium">{e?.message ?? 'Something went wrong'}</p>
        {e?.traceId && <p className="mt-1 text-xs text-red-700/80">Trace ID: <code>{e.traceId}</code></p>}
      </div>
      {onRetry && <Button variant="secondary" onClick={onRetry}>Retry</Button>}
    </div>
  );
}
export function Notice({ tone = 'blue', children }: { tone?: 'blue' | 'amber' | 'green'; children: ReactNode }) {
  const c = { blue: 'border-royal/20 bg-royal-50 text-navy', amber: 'border-amber-200 bg-amber-50 text-amber-900', green: 'border-emerald-200 bg-emerald-50 text-emerald-900' }[tone];
  const I = tone === 'amber' ? AlertTriangle : tone === 'green' ? CheckCircle2 : Info;
  return <div className={`flex items-start gap-2.5 rounded-lg border p-3 text-sm ${c}`}><I className="mt-0.5 h-4 w-4 shrink-0" /><div>{children}</div></div>;
}
export const SimulatedTag = () => <Badge tone="amber">Simulated</Badge>;

// ---------- Toasts ----------
interface ToastMsg { id: number; tone: 'success' | 'error' | 'info'; text: string }
const ToastCtx = createContext<(tone: ToastMsg['tone'], text: string) => void>(() => {});
export const useToast = () => useContext(ToastCtx);
export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastMsg[]>([]);
  const push = useCallback((tone: ToastMsg['tone'], text: string) => {
    const id = Date.now() + Math.random();
    setItems((x) => [...x, { id, tone, text }]);
    setTimeout(() => setItems((x) => x.filter((t) => t.id !== id)), 5000);
  }, []);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div className="pointer-events-none fixed bottom-4 right-4 z-[60] flex w-80 flex-col gap-2" aria-live="polite">
        {items.map((t) => (
          <div key={t.id} className={`pointer-events-auto flex items-start gap-2 rounded-lg border bg-white p-3 text-sm shadow-lg ${t.tone === 'error' ? 'border-red-200' : t.tone === 'success' ? 'border-emerald-200' : 'border-slate-200'}`}>
            {t.tone === 'error' ? <XCircle className="h-4 w-4 text-red-600" /> : t.tone === 'success' ? <CheckCircle2 className="h-4 w-4 text-emerald-600" /> : <Info className="h-4 w-4 text-royal" />}
            <span className="flex-1 text-slate-700">{t.text}</span>
            <button aria-label="Dismiss" onClick={() => setItems((x) => x.filter((y) => y.id !== t.id))}><X className="h-4 w-4 text-slate-400" /></button>
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

// ---------- Modal / confirm ----------
export function Modal({ open, onClose, title, children, footer, wide }: { open: boolean; onClose: () => void; title: string; children: ReactNode; footer?: ReactNode; wide?: boolean }) {
  useEffect(() => {
    if (!open) return;
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k);
  }, [open, onClose]);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-navy/40 p-4 backdrop-blur-[2px]" onMouseDown={onClose} role="dialog" aria-modal="true" aria-label={title}>
      <div className={`card w-full ${wide ? 'max-w-4xl' : 'max-w-lg'} max-h-[90vh] overflow-auto`} onMouseDown={(e) => e.stopPropagation()}>
        <header className="flex items-center justify-between border-b border-slate-100 px-5 py-4">
          <h3 className="font-semibold text-navy">{title}</h3>
          <button onClick={onClose} aria-label="Close" className="rounded p-1 text-slate-400 hover:bg-slate-100"><X className="h-4 w-4" /></button>
        </header>
        <div className="p-5">{children}</div>
        {footer && <footer className="flex justify-end gap-2 border-t border-slate-100 px-5 py-3">{footer}</footer>}
      </div>
    </div>
  );
}

export function useConfirm() {
  const [state, setState] = useState<{ title: string; body: ReactNode; danger?: boolean; confirmLabel?: string; resolve: (v: boolean) => void } | null>(null);
  const confirm = (title: string, body: ReactNode, opts: { danger?: boolean; confirmLabel?: string } = {}) => new Promise<boolean>((resolve) => setState({ title, body, ...opts, resolve }));
  const dialog = (
    <Modal open={!!state} onClose={() => { state?.resolve(false); setState(null); }} title={state?.title ?? ''}
      footer={<>
        <Button variant="secondary" onClick={() => { state?.resolve(false); setState(null); }}>Cancel</Button>
        <Button variant={state?.danger ? 'danger' : 'primary'} onClick={() => { state?.resolve(true); setState(null); }}>{state?.confirmLabel ?? 'Confirm'}</Button>
      </>}>
      <div className="text-sm text-slate-600">{state?.body}</div>
    </Modal>
  );
  return { confirm, dialog };
}

// ---------- Data table: search, sort, pagination ----------
export interface Column<T> { key: string; header: string; render?: (row: T) => ReactNode; sort?: (row: T) => string | number; className?: string; align?: 'right' }
export function DataTable<T>({ rows, columns, searchable, pageSize = 10, empty = 'No records', rowKey, toolbar, onRowClick }: {
  rows: T[]; columns: Column<T>[]; searchable?: (row: T) => string; pageSize?: number; empty?: string; rowKey: (row: T) => string; toolbar?: ReactNode; onRowClick?: (row: T) => void;
}) {
  const [q, setQ] = useState(''); const [page, setPage] = useState(1);
  const [sort, setSort] = useState<{ key: string; dir: 1 | -1 } | null>(null);
  const filtered = useMemo(() => {
    let r = rows;
    if (q && searchable) { const s = q.toLowerCase(); r = r.filter((x) => searchable(x).toLowerCase().includes(s)); }
    if (sort) { const c = columns.find((x) => x.key === sort.key); if (c?.sort) r = [...r].sort((a, b) => { const va = c.sort!(a), vb = c.sort!(b); return (va > vb ? 1 : va < vb ? -1 : 0) * sort.dir; }); }
    return r;
  }, [rows, q, sort, columns, searchable]);
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const cur = Math.min(page, pages);
  const view = filtered.slice((cur - 1) * pageSize, cur * pageSize);
  return (
    <div>
      {(searchable || toolbar) && (
        <div className="flex flex-wrap items-center gap-2 border-b border-slate-100 px-5 py-3">
          {searchable && (
            <div className="relative w-full max-w-xs">
              <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-slate-400" />
              <input className="input pl-8" placeholder="Search…" value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} aria-label="Search table" />
            </div>
          )}
          <div className="ml-auto flex items-center gap-2">{toolbar}</div>
        </div>
      )}
      <div className="overflow-x-auto">
        <table className="min-w-full text-sm">
          <thead className="bg-slate-50/70">
            <tr>{columns.map((c) => (
              <th key={c.key} scope="col" className={`whitespace-nowrap px-5 py-2.5 text-left text-xs font-semibold uppercase tracking-wide text-slate-500 ${c.align === 'right' ? 'text-right' : ''}`}>
                {c.sort ? (
                  <button className="inline-flex items-center gap-1 hover:text-slate-800" onClick={() => setSort((s) => (s?.key === c.key ? { key: c.key, dir: (s.dir * -1) as 1 | -1 } : { key: c.key, dir: 1 }))}>
                    {c.header}{sort?.key === c.key ? (sort.dir === 1 ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />) : null}
                  </button>
                ) : c.header}
              </th>))}</tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {view.map((r) => (
              <tr key={rowKey(r)} onClick={onRowClick ? () => onRowClick(r) : undefined} className={`${onRowClick ? 'cursor-pointer' : ''} hover:bg-slate-50/60`}>
                {columns.map((c) => <td key={c.key} className={`whitespace-nowrap px-5 py-2.5 text-slate-700 ${c.align === 'right' ? 'tnum text-right' : ''} ${c.className ?? ''}`}>{c.render ? c.render(r) : String((r as any)[c.key] ?? '—')}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
        {!view.length && <Empty title={empty} />}
      </div>
      {filtered.length > pageSize && (
        <div className="flex items-center justify-between border-t border-slate-100 px-5 py-3 text-sm text-slate-500">
          <span className="tnum">{(cur - 1) * pageSize + 1}–{Math.min(cur * pageSize, filtered.length)} of {filtered.length}</span>
          <div className="flex gap-2">
            <Button variant="secondary" disabled={cur <= 1} onClick={() => setPage(cur - 1)}>Previous</Button>
            <Button variant="secondary" disabled={cur >= pages} onClick={() => setPage(cur + 1)}>Next</Button>
          </div>
        </div>
      )}
    </div>
  );
}

export function PageHeader({ title, subtitle, actions }: { title: string; subtitle?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
      <div><h1 className="text-xl font-semibold tracking-tight text-navy sm:text-2xl">{title}</h1>{subtitle && <p className="mt-1 text-sm text-slate-500">{subtitle}</p>}</div>
      {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
    </div>
  );
}

export function Logo({ light }: { light?: boolean }) {
  return (
    <div className="flex items-center gap-2.5">
      <svg viewBox="0 0 32 32" className="h-8 w-8" aria-hidden><rect width="32" height="32" rx="8" fill={light ? '#ffffff' : '#14213D'} /><path d="M9 23V9h8.5a4.5 4.5 0 0 1 0 9H13v5z" fill={light ? '#14213D' : '#ffffff'} /><circle cx="22.5" cy="22.5" r="2.5" fill="#2457C5" /></svg>
      <div className="leading-tight">
        <p className={`text-[15px] font-semibold ${light ? 'text-white' : 'text-navy'}`}>ParikshaHub</p>
        <p className={`text-[11px] ${light ? 'text-slate-300' : 'text-slate-500'}`}>Saptagiri State Recruitment Board</p>
      </div>
    </div>
  );
}
