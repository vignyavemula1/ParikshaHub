import { useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { ArrowRight, BadgeCheck, CalendarDays, FileSearch, QrCode, ShieldCheck, Users, Building, ClipboardList, XCircle, CheckCircle2, LifeBuoy } from 'lucide-react';
import { api, fmt, type User } from '../api';
import { PublicShell, useAuth, homeFor } from '../App';
import { Button, Card, Field, ErrorBox, Badge, Skeleton, useToast } from '../ui';
import { ResultView } from './ResultView';

export function Landing() {
  const status = useQuery({ queryKey: ['public-status'], queryFn: () => api('/public/results/status'), refetchInterval: 15000 });
  return (
    <PublicShell>
      <section className="relative overflow-hidden bg-navy">
        <div className="absolute inset-0 opacity-[0.07]" style={{ backgroundImage: 'radial-gradient(circle at 1px 1px, white 1px, transparent 0)', backgroundSize: '22px 22px' }} />
        <div className="relative mx-auto grid max-w-7xl gap-10 px-4 py-16 sm:px-6 lg:grid-cols-[1.25fr_1fr] lg:py-20">
          <div>
            <Badge tone="blue">Combined Recruitment Examination 2027</Badge>
            <h1 className="mt-4 text-3xl font-semibold leading-tight tracking-tight text-white sm:text-[2.6rem]">One platform from application to final selection.</h1>
            <p className="mt-4 max-w-xl text-[15px] leading-relaxed text-slate-300">
              Apply, pay the fee, download your admit card, raise answer-key objections and see your result, with every mark traceable and every correction published as a numbered revision.
            </p>
            <div className="mt-7 flex flex-wrap gap-3">
              <Link to="/register" className="inline-flex items-center gap-2 rounded-lg bg-royal px-4 py-2.5 text-sm font-medium text-white hover:bg-royal-600">Apply now <ArrowRight className="h-4 w-4" /></Link>
              <Link to="/results" className="inline-flex items-center gap-2 rounded-lg bg-white/10 px-4 py-2.5 text-sm font-medium text-white ring-1 ring-white/20 hover:bg-white/15">Check result</Link>
              <Link to="/verify" className="inline-flex items-center gap-2 rounded-lg px-4 py-2.5 text-sm font-medium text-slate-200 hover:text-white"><QrCode className="h-4 w-4" /> Verify an admit card</Link>
            </div>
            <dl className="mt-10 grid max-w-lg grid-cols-3 gap-6 border-t border-white/10 pt-6">
              {[['3,200', 'posts'], ['450', 'centres · 30 districts'], ['3', 'shifts over 2 days']].map(([v, l]) => (
                <div key={l}><dt className="text-2xl font-semibold text-white tnum">{v}</dt><dd className="mt-0.5 text-xs text-slate-400">{l}</dd></div>
              ))}
            </dl>
          </div>
          <div className="card self-start p-5">
            <div className="flex items-center justify-between"><p className="text-sm font-semibold text-navy">Result status</p><Badge tone="amber">Live</Badge></div>
            {status.isLoading ? <div className="mt-4 space-y-2"><Skeleton className="h-6 w-2/3" /><Skeleton className="h-4 w-1/2" /></div> : status.data?.published ? (
              <div className="mt-3">
                <p className="text-lg font-semibold text-emerald-700">Results published</p>
                <p className="text-sm text-slate-500">Current revision {status.data.currentRevision} · {fmt.date(status.data.revisions.at(-1)?.publishedAt)}</p>
                <ul className="mt-3 space-y-1.5 text-sm">
                  {status.data.revisions.map((r: any) => <li key={r.revision} className="flex gap-2"><Badge tone="slate">Rev {r.revision}</Badge><span className="text-slate-600">{r.reason}</span></li>)}
                </ul>
                <Link to="/results" className="mt-4 inline-flex items-center gap-1.5 text-sm font-medium text-royal">Look up your result <ArrowRight className="h-4 w-4" /></Link>
              </div>
            ) : (
              <div className="mt-3">
                <p className="text-lg font-semibold text-navy">Not yet published</p>
                <p className="text-sm text-slate-500">{status.data?.nextScheduled ? `Scheduled for ${fmt.date(status.data.nextScheduled.publishAt)}` : 'The publication time will be announced here.'}</p>
                <p className="mt-3 text-xs text-slate-400">Results go live for everyone at the same announced minute.</p>
              </div>
            )}
            <div className="mt-5 border-t border-slate-100 pt-4">
              <p className="label">Important dates</p>
              <ul className="mt-2 space-y-2 text-sm">
                {[['Applications', '1 – 30 Nov 2026'], ['Admit cards', 'from 3 Feb 2027'], ['Examination', '13 – 14 Feb 2027'], ['Provisional key', '20 Feb 2027']].map(([k, v]) => (
                  <li key={k} className="flex items-center justify-between"><span className="text-slate-600">{k}</span><span className="font-medium text-navy">{v}</span></li>
                ))}
              </ul>
            </div>
          </div>
        </div>
      </section>

      <section className="mx-auto max-w-7xl px-4 py-14 sm:px-6">
        <div className="grid gap-5 md:grid-cols-3">
          {[
            { i: <ClipboardList className="h-5 w-5" />, t: 'Apply and pay once', d: 'Fee of ₹500 with full waivers for eligible applicants. A payment can never be charged twice, even if the gateway times out.' },
            { i: <BadgeCheck className="h-5 w-5" />, t: 'Admit cards you can trust', d: 'Every card carries a QR code anyone can check. A replaced card shows as invalid everywhere, instantly.' },
            { i: <ShieldCheck className="h-5 w-5" />, t: 'Results that explain themselves', d: 'See how each mark was computed, which key version was used, and why anything changed between revisions.' },
          ].map((f) => (
            <div key={f.t} className="card p-6"><div className="mb-3 inline-flex rounded-lg bg-royal-50 p-2 text-royal">{f.i}</div><h3 className="font-semibold text-navy">{f.t}</h3><p className="mt-1.5 text-sm leading-relaxed text-slate-600">{f.d}</p></div>
          ))}
        </div>
        <div className="mt-10 grid gap-5 lg:grid-cols-2">
          <Card title="Announcements" subtitle="Simulated notices for this demo">
            <ul className="divide-y divide-slate-100 text-sm">
              {[['Answer key objections open', 'Objections cost ₹100 per question and are refunded if upheld.'], ['Centre changes', 'If your centre changes, your admit card is reissued and you are notified once by SMS or WhatsApp.'], ['Photo updates', 'Updating your photo regenerates only your admit card, ahead of the queue.']].map(([t, d]) => (
                <li key={t} className="py-3 first:pt-0 last:pb-0"><p className="font-medium text-navy">{t}</p><p className="text-slate-600">{d}</p></li>
              ))}
            </ul>
          </Card>
          <Card title="How to apply" subtitle="Four steps">
            <ol className="space-y-3 text-sm">
              {[['Register', 'Create your account with three district preferences and the department you are applying to.'], ['Pay', 'Pay ₹500, or continue with a fee waiver if you are eligible.'], ['Admit card', 'Download your admit card once released; it shows your centre, shift and seat.'], ['Result', 'Check provisional keys, raise objections, then see your final result.']].map(([t, d], i) => (
                <li key={t} className="flex gap-3"><span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-navy text-xs font-semibold text-white">{i + 1}</span><div><p className="font-medium text-navy">{t}</p><p className="text-slate-600">{d}</p></div></li>
              ))}
            </ol>
          </Card>
        </div>
        <div className="mt-10 card flex flex-wrap items-center gap-4 p-6">
          <LifeBuoy className="h-8 w-8 text-royal" />
          <div className="flex-1"><p className="font-semibold text-navy">Help and support</p><p className="text-sm text-slate-600">Where is my admit card? Why did my marks change? Your dashboard answers both: the queue position for your card, and a per-question explanation for every revision.</p></div>
          <Link to="/login" className="text-sm font-medium text-royal">Sign in to your dashboard →</Link>
        </div>
      </section>
    </PublicShell>
  );
}

const DEMO = [
  ['Candidate', 'candidate@parikshahub.demo', 'Candidate@123'], ['Board admin', 'admin@parikshahub.demo', 'Admin@123'], ['Exam controller', 'controller@parikshahub.demo', 'Controller@123'],
  ['Finance', 'finance@parikshahub.demo', 'Finance@123'], ['Scanning agency', 'scanning@parikshahub.demo', 'Scanning@123'], ['Subject expert', 'expert@parikshahub.demo', 'Expert@123'],
  ['Department', 'dept01@parikshahub.demo', 'Department@123'], ['Operations', 'ops@parikshahub.demo', 'Ops@123'],
];

export function LoginPage() {
  const { login } = useAuth(); const nav = useNavigate(); const [sp] = useSearchParams();
  const [email, setEmail] = useState(''); const [password, setPassword] = useState('');
  const [err, setErr] = useState<unknown>(null); const [busy, setBusy] = useState(false);
  const submit = async (e?: FormEvent, creds?: [string, string]) => {
    e?.preventDefault(); setBusy(true); setErr(null);
    try {
      const r = await api<{ token: string; user: User }>('/auth/login', { body: { email: creds?.[0] ?? email, password: creds?.[1] ?? password } });
      login(r.token, r.user); nav(sp.get('next') ?? homeFor(r.user.role));
    } catch (x) { setErr(x); } finally { setBusy(false); }
  };
  return (
    <PublicShell>
      <div className="mx-auto grid max-w-5xl gap-8 px-4 py-12 sm:px-6 lg:grid-cols-2">
        <Card title="Sign in" subtitle="Candidates and board staff use the same sign-in.">
          <form onSubmit={submit} className="space-y-4">
            <Field label="Email"><input className="input" type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} /></Field>
            <Field label="Password"><input className="input" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} /></Field>
            {err != null && <ErrorBox error={err} />}
            <Button type="submit" loading={busy} className="w-full">Sign in</Button>
            <p className="text-center text-sm text-slate-500">New applicant? <Link to="/register" className="font-medium text-royal">Create an account</Link></p>
          </form>
        </Card>
        <Card title="Demo accounts" subtitle="One login per role. Click to sign in.">
          <ul className="divide-y divide-slate-100">
            {DEMO.map(([role, e, p]) => (
              <li key={e} className="flex items-center justify-between gap-3 py-2.5">
                <div><p className="text-sm font-medium text-navy">{role}</p><p className="text-xs text-slate-500">{e} · <code>{p}</code></p></div>
                <Button variant="secondary" onClick={() => { setEmail(e); setPassword(p); void submit(undefined, [e, p]); }}>Use</Button>
              </li>
            ))}
          </ul>
        </Card>
      </div>
    </PublicShell>
  );
}

export function RegisterPage() {
  const meta = useQuery({ queryKey: ['meta'], queryFn: () => api('/registration/meta') });
  const { login } = useAuth(); const nav = useNavigate(); const toast = useToast();
  const [f, setF] = useState({ fullName: '', email: '', password: '', dob: '', phone: '', p1: '', p2: '', p3: '', deptCode: '', whatsappOptIn: true, needsGroundFloor: false, needsScribe: false, feeWaiver: false });
  const [err, setErr] = useState<unknown>(null); const [busy, setBusy] = useState(false);
  const set = (k: string, v: unknown) => setF((x) => ({ ...x, [k]: v }));
  const prefsOk = new Set([f.p1, f.p2, f.p3]).size === 3 && f.p1 && f.p2 && f.p3;
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setErr(null);
    if (!prefsOk) { setErr(new Error('Choose three different districts')); return; }
    setBusy(true);
    try {
      const r = await api('/auth/register', { body: { fullName: f.fullName, email: f.email, password: f.password, dob: f.dob, phone: f.phone, districtPrefs: [f.p1, f.p2, f.p3], deptCode: f.deptCode, whatsappOptIn: f.whatsappOptIn, needsGroundFloor: f.needsGroundFloor, needsScribe: f.needsScribe, feeWaiver: f.feeWaiver } });
      login(r.token, { sub: r.candidateId, role: 'candidate', name: f.fullName, candidateId: r.candidateId });
      toast('success', `Application submitted. Your roll number is ${r.rollNumber}.`);
      nav('/candidate');
    } catch (x) { setErr(x); } finally { setBusy(false); }
  };
  const districts = meta.data?.districts ?? []; const depts = meta.data?.departments ?? [];
  return (
    <PublicShell>
      <div className="mx-auto max-w-3xl px-4 py-10 sm:px-6">
        <Card title="Apply: Combined Recruitment Examination 2027" subtitle="Your application time decides allocation priority within your preferred districts.">
          <form onSubmit={submit} className="grid gap-4 sm:grid-cols-2">
            <Field label="Full name"><input className="input" required minLength={2} value={f.fullName} onChange={(e) => set('fullName', e.target.value)} /></Field>
            <Field label="Date of birth"><input className="input" type="date" required value={f.dob} onChange={(e) => set('dob', e.target.value)} /></Field>
            <Field label="Email"><input className="input" type="email" required value={f.email} onChange={(e) => set('email', e.target.value)} /></Field>
            <Field label="Password" hint="At least 8 characters"><input className="input" type="password" required minLength={8} value={f.password} onChange={(e) => set('password', e.target.value)} /></Field>
            <Field label="Mobile number" hint="10 digits, starting 6-9"><input className="input" required pattern="[6-9][0-9]{9}" value={f.phone} onChange={(e) => set('phone', e.target.value)} /></Field>
            <Field label="Department applied for">
              <select className="input" required value={f.deptCode} onChange={(e) => set('deptCode', e.target.value)}>
                <option value="">Select…</option>{depts.map((d: any) => <option key={d.code} value={d.code}>{d.name}</option>)}
              </select>
            </Field>
            {(['p1', 'p2', 'p3'] as const).map((k, i) => (
              <Field key={k} label={`District preference ${i + 1}`}>
                <select className="input" required value={(f as any)[k]} onChange={(e) => set(k, e.target.value)}>
                  <option value="">Select…</option>{districts.map((d: any) => <option key={d.code} value={d.code}>{d.name} ({d.code})</option>)}
                </select>
              </Field>
            ))}
            <div className="space-y-2 sm:col-span-2">
              {[['whatsappOptIn', 'Send me updates on WhatsApp as well as SMS'], ['needsGroundFloor', 'I need a ground-floor seat (accessibility)'], ['needsScribe', 'I need a scribe'], ['feeWaiver', 'I am eligible for a full fee waiver']].map(([k, l]) => (
                <label key={k} className="flex items-center gap-2 text-sm text-slate-700"><input type="checkbox" className="h-4 w-4 rounded border-slate-300 accent-royal" checked={(f as any)[k]} onChange={(e) => set(k, e.target.checked)} />{l}</label>
              ))}
            </div>
            {err != null && <div className="sm:col-span-2"><ErrorBox error={err} /></div>}
            <div className="flex justify-end sm:col-span-2"><Button type="submit" loading={busy}>Submit application</Button></div>
          </form>
        </Card>
      </div>
    </PublicShell>
  );
}

export function VerifyPage() {
  const { token } = useParams(); const nav = useNavigate();
  const [input, setInput] = useState(token ?? '');
  const q = useQuery({ queryKey: ['verify', token], queryFn: () => api(`/public/verify/${token}`), enabled: !!token, retry: false });
  return (
    <PublicShell>
      <div className="mx-auto max-w-2xl px-4 py-12 sm:px-6">
        <Card title="Verify an admit card" subtitle="Scan the QR code on the card, or paste the code printed under it. No personal details are shown.">
          <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); nav(`/verify/${input.trim()}`); }}>
            <input className="input" placeholder="Card code (UUID)" value={input} onChange={(e) => setInput(e.target.value)} />
            <Button type="submit"><FileSearch className="h-4 w-4" /> Check</Button>
          </form>
          {token && (
            <div className="mt-6">
              {q.isLoading ? <Skeleton className="h-24" /> : q.isError ? (
                <div className="flex items-start gap-3 rounded-xl border border-red-200 bg-red-50 p-5"><XCircle className="h-7 w-7 text-red-600" /><div><p className="text-lg font-semibold text-red-700">Not valid</p><p className="text-sm text-red-700/80">No admit card exists with this code.</p></div></div>
              ) : q.data?.valid ? (
                <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-5">
                  <div className="flex items-center gap-3"><CheckCircle2 className="h-7 w-7 text-emerald-600" /><p className="text-lg font-semibold text-emerald-800">Valid admit card</p><Badge tone="green">Version {q.data.version}</Badge></div>
                  <dl className="mt-4 grid grid-cols-2 gap-3 text-sm">
                    {[['Roll', q.data.roll], ['Centre', `${q.data.centreName} (${q.data.centreCode})`], ['Shift', fmt.shift(q.data.shift)], ['Photo version', q.data.photoVersion], ['Issued', fmt.date(q.data.issuedAt)]].map(([k, v]) => (<div key={k}><dt className="label">{k}</dt><dd className="font-medium text-slate-800">{v}</dd></div>))}
                  </dl>
                </div>
              ) : (
                <div className="flex items-start gap-3 rounded-xl border border-red-200 bg-red-50 p-5"><XCircle className="h-7 w-7 text-red-600" /><div><p className="text-lg font-semibold text-red-700">Invalid: this card was replaced</p><p className="text-sm text-red-700/80">Version {q.data?.version} was withdrawn ({String(q.data?.reason ?? '').replace(/_/g, ' ')}) on {fmt.date(q.data?.revokedAt)}. Only the latest card is valid.</p></div></div>
              )}
            </div>
          )}
        </Card>
      </div>
    </PublicShell>
  );
}

export function ResultLookupPage() {
  const [roll, setRoll] = useState(''); const [dob, setDob] = useState('');
  const [state, setState] = useState<{ loading?: boolean; data?: any; error?: unknown }>({});
  const status = useQuery({ queryKey: ['public-status'], queryFn: () => api('/public/results/status') });
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setState({ loading: true });
    try { setState({ data: await api(`/public/results/lookup?roll=${roll}&dob=${dob}`) }); } catch (x) { setState({ error: x }); }
  };
  return (
    <PublicShell>
      <div className="mx-auto max-w-4xl px-4 py-12 sm:px-6">
        <Card title="Result lookup" subtitle={status.data?.published ? `Revision ${status.data.currentRevision} is live.` : 'Results are not published yet.'}>
          <form onSubmit={submit} className="grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
            <Field label="Roll number"><input className="input tnum" required pattern="[0-9]{8}" placeholder="8 digits" value={roll} onChange={(e) => setRoll(e.target.value)} /></Field>
            <Field label="Date of birth"><input className="input" type="date" required value={dob} onChange={(e) => setDob(e.target.value)} /></Field>
            <Button type="submit" loading={state.loading}>Show result</Button>
          </form>
          {state.error != null && <div className="mt-4"><ErrorBox error={state.error} /></div>}
        </Card>
        {state.data && <div className="mt-6"><ResultView r={state.data} /></div>}
        <div className="mt-6 grid gap-4 sm:grid-cols-3">
          {[[<Users key="u" className="h-4 w-4" />, 'Your roll number and date of birth are both needed, so nobody can look up someone else.'], [<CalendarDays key="c" className="h-4 w-4" />, 'Results appear for everyone at the announced minute, not before.'], [<Building key="b" className="h-4 w-4" />, 'If a result is corrected, you see every revision and the reason.']].map(([i, t], k) => (
            <div key={k} className="flex gap-2 text-sm text-slate-600"><span className="mt-0.5 text-royal">{i}</span>{t}</div>
          ))}
        </div>
      </div>
    </PublicShell>
  );
}
