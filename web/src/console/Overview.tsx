import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { Users, Wallet, MapPin, IdCard, ScanLine, Scale, Trophy, BellRing, Activity } from 'lucide-react';
import { api, fmt } from '../api';
import { useAuth } from '../App';
import { Card, PageHeader, Progress, Stat, StatusBadge, LoadingBlock, Notice } from '../ui';

const safe = <T,>(p: Promise<T>) => p.catch(() => null);

export function Overview() {
  const { user } = useAuth();
  const q = useQuery({
    queryKey: ['overview'], refetchInterval: 5000,
    queryFn: async () => {
      const [reg, alloc, ac, scan, ready, revs, fin, notif, health] = await Promise.all([
        safe(api('/registration/admin/stats')), safe(api('/allocation/stats')), safe(api('/admitcards/admin/stats')), safe(api('/exam/scan/stats')),
        safe(api('/evaluation/admin/readiness')), safe(api('/results/admin/revisions')), safe(api('/finance/summary')), safe(api('/notifications/admin/stats')), safe(api('/ops/health')),
      ]);
      return { reg, alloc, ac, scan, ready, revs, fin, notif, health };
    },
  });
  const d = q.data;
  if (!d) return <><PageHeader title="Overview" /><Card><LoadingBlock rows={6} /></Card></>;
  const st = (rows: any[] | undefined, s: string) => rows?.find((r) => r.status === s)?.n ?? 0;
  const sheetsTotal = (d.scan?.byStatus ?? []).reduce((s: number, r: any) => s + r.n, 0);
  const latest = d.revs?.revisions?.[0];
  const sent = (d.notif?.breakdown ?? []).filter((r: any) => r.status === 'delivered').reduce((s: number, r: any) => s + r.n, 0);
  const allNotif = (d.notif?.breakdown ?? []).reduce((s: number, r: any) => s + r.n, 0);
  return (
    <>
      <PageHeader title="Board overview" subtitle={`Signed in as ${user?.name}. Live operational figures from every service (refreshing every 5 s).`} />
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Stat label="Applications" value={fmt.num(d.reg?.total)} hint={`${fmt.num(d.reg?.accessibility)} need accessibility support`} icon={<Users className="h-4 w-4" />} />
        <Stat label="Fees settled" value={fmt.num((d.reg?.paid ?? 0) + (d.reg?.waived ?? 0))} hint={`${fmt.num(d.reg?.waived)} waived · ${fmt.num(d.reg?.unpaid)} unpaid`} tone="green" icon={<Wallet className="h-4 w-4" />} />
        <Stat label="Seats allocated" value={fmt.num(d.alloc?.allocated)} hint={`${fmt.num(d.alloc?.seats)} seats · ${fmt.num(d.alloc?.centres)} centres`} icon={<MapPin className="h-4 w-4" />} />
        <Stat label="Admit cards generated" value={fmt.num(d.ac?.generated)} hint={`${fmt.num(d.ac?.pending)} in queue · ${fmt.num(d.ac?.revoked)} revoked`} tone={d.ac?.pending ? 'amber' : 'green'} icon={<IdCard className="h-4 w-4" />} />
      </div>
      <div className="mt-6 grid gap-6 lg:grid-cols-3">
        <Card title="Pipeline progress" className="lg:col-span-2">
          <div className="space-y-5">
            {[
              ['Allocation', d.alloc?.allocated ?? 0, d.alloc?.eligible ?? 0, '/console/allocation'],
              ['Admit card generation', d.ac?.generated ?? 0, d.ac?.seated ?? (d.alloc?.allocated ?? 0), '/console/admit-cards'],
              ['Sheets scanned & released', st(d.scan?.byStatus, 'released'), sheetsTotal, '/console/scanning'],
              ['Notifications delivered', sent, allNotif, '/console/notifications'],
            ].map(([label, v, max, to]) => (
              <div key={label as string}>
                <div className="mb-1.5 flex justify-between text-sm"><Link to={to as string} className="font-medium text-navy hover:text-royal">{label}</Link><span className="tnum text-slate-500">{fmt.num(v as number)} / {fmt.num(max as number)}</span></div>
                <Progress value={v as number} max={max as number} tone={(v as number) >= (max as number) && (max as number) > 0 ? 'green' : 'royal'} />
              </div>
            ))}
          </div>
        </Card>
        <Card title="Result publication">
          {latest ? (
            <div className="space-y-2 text-sm">
              <div className="flex items-center gap-2"><Trophy className="h-4 w-4 text-royal" /><span className="font-medium text-navy">Revision {latest.number}</span><StatusBadge status={latest.status} /></div>
              <p className="text-slate-600">{latest.reason}</p>
              <p className="text-slate-500">{latest.publish_at ? `Publish at ${fmt.date(latest.publish_at)}` : 'Not scheduled'}</p>
              <p className="tnum text-slate-500">{fmt.num(latest.total)} candidates · {fmt.num(latest.selected)} selected</p>
            </div>
          ) : <p className="text-sm text-slate-500">No result revision yet.</p>}
          <div className="mt-4 border-t border-slate-100 pt-4">
            <p className="label mb-2">Final scoring readiness</p>
            {d.ready?.ready ? <Notice tone="green">All shifts closed, keys final: a final run can be published.</Notice> : (
              <ul className="space-y-1 text-xs text-slate-600">{(d.ready?.reasons ?? ['evaluation service unavailable']).slice(0, 5).map((r: string) => <li key={r}>• {r}</li>)}</ul>
            )}
          </div>
        </Card>
      </div>
      <div className="mt-6 grid gap-6 lg:grid-cols-3">
        <Card title={<span className="inline-flex items-center gap-2"><ScanLine className="h-4 w-4" /> Scanning</span>}>
          <ul className="space-y-1.5 text-sm">{(d.scan?.byStatus ?? []).map((r: any) => <li key={r.status} className="flex justify-between"><StatusBadge status={r.status} /><span className="tnum">{fmt.num(r.n)}</span></li>)}</ul>
          {!d.scan?.byStatus?.length && <p className="text-sm text-slate-500">No sheets uploaded yet.</p>}
        </Card>
        <Card title={<span className="inline-flex items-center gap-2"><Scale className="h-4 w-4" /> Money</span>}>
          <ul className="space-y-1.5 text-sm">{(d.fin?.payments ?? []).map((r: any) => <li key={r.purpose + r.status} className="flex justify-between"><span className="text-slate-600">{r.purpose.replace('_', ' ')} · <StatusBadge status={r.status} /></span><span className="tnum">{fmt.num(r.n)} · {fmt.inr(r.amount)}</span></li>)}</ul>
          {d.fin?.needsReview ? <p className="mt-2 text-xs text-amber-700">{d.fin.needsReview} payment(s) need finance review</p> : null}
        </Card>
        <Card title={<span className="inline-flex items-center gap-2"><Activity className="h-4 w-4" /> System health</span>} actions={<Link to="/console/ops" className="text-sm text-royal">Details</Link>}>
          <div className="grid grid-cols-2 gap-2 text-sm">{(d.health ?? []).map((h: any) => <div key={h.service} className="flex items-center justify-between rounded-md bg-slate-50 px-2 py-1"><span className="text-slate-600">{h.service}</span><StatusBadge status={h.status} /></div>)}</div>
          {!d.health && <p className="text-sm text-slate-500"><BellRing className="mr-1 inline h-4 w-4" />Health is visible to operations and board admins.</p>}
        </Card>
      </div>
    </>
  );
}
