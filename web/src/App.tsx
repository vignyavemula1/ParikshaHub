import { createContext, useContext, useState, type ReactNode } from 'react';
import { Routes, Route, Navigate, NavLink, Link, useNavigate, useLocation } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import {
  LayoutDashboard, MapPin, IdCard, ScanLine, KeyRound, Trophy, Wallet, Building2, BellRing, Activity, LogOut, Menu, X, GraduationCap,
} from 'lucide-react';
import { session, ROLE_LABEL, type Role, type User } from './api';
import { Logo } from './ui';
import { Landing, LoginPage, RegisterPage, VerifyPage, ResultLookupPage } from './pages/Public';
import { CandidatePortal } from './pages/Candidate';
import { Overview } from './console/Overview';
import { AllocationPage, AdmitCardsPage } from './console/Seats';
import { ScanningPage } from './console/Scanning';
import { EvaluationPage } from './console/Evaluation';
import { ResultsPage, DepartmentsPage, DepartmentPortal } from './console/Results';
import { FinancePage } from './console/Finance';
import { NotificationsPage, OpsPage } from './console/Ops';

interface AuthCtx { user: User | null; login: (token: string, user: User) => void; logout: () => void }
const Auth = createContext<AuthCtx>({ user: null, login: () => {}, logout: () => {} });
export const useAuth = () => useContext(Auth);

export interface NavItem { to: string; label: string; icon: ReactNode; roles: Role[] }
export const NAV: NavItem[] = [
  { to: '/console', label: 'Overview', icon: <LayoutDashboard className="h-4 w-4" />, roles: ['board_admin', 'ops', 'exam_controller', 'finance'] },
  { to: '/console/allocation', label: 'Centres & allocation', icon: <MapPin className="h-4 w-4" />, roles: ['exam_controller', 'board_admin', 'ops'] },
  { to: '/console/admit-cards', label: 'Admit cards', icon: <IdCard className="h-4 w-4" />, roles: ['board_admin', 'exam_controller', 'ops'] },
  { to: '/console/scanning', label: 'Scanning & review', icon: <ScanLine className="h-4 w-4" />, roles: ['scanning_agency', 'exam_controller', 'board_admin', 'ops'] },
  { to: '/console/evaluation', label: 'Answer keys & scoring', icon: <KeyRound className="h-4 w-4" />, roles: ['subject_expert', 'board_admin', 'ops'] },
  { to: '/console/results', label: 'Results & revisions', icon: <Trophy className="h-4 w-4" />, roles: ['board_admin', 'ops', 'subject_expert', 'exam_controller'] },
  { to: '/console/finance', label: 'Finance', icon: <Wallet className="h-4 w-4" />, roles: ['finance', 'board_admin', 'ops'] },
  { to: '/console/departments', label: 'Departments', icon: <Building2 className="h-4 w-4" />, roles: ['board_admin', 'ops', 'exam_controller'] },
  { to: '/console/department', label: 'My department', icon: <Building2 className="h-4 w-4" />, roles: ['department'] },
  { to: '/console/notifications', label: 'Notifications', icon: <BellRing className="h-4 w-4" />, roles: ['board_admin', 'ops', 'scanning_agency'] },
  { to: '/console/ops', label: 'System operations', icon: <Activity className="h-4 w-4" />, roles: ['ops', 'board_admin'] },
];
export const homeFor = (role: Role) => (role === 'candidate' ? '/candidate' : NAV.find((n) => n.roles.includes(role))?.to ?? '/console');

export function App() {
  const [user, setUser] = useState<User | null>(session.user);
  const qc = useQueryClient();
  const ctx: AuthCtx = {
    user,
    login: (token, u) => { session.set(token, u); setUser(u); qc.clear(); },
    logout: () => { session.clear(); setUser(null); qc.clear(); },
  };
  return (
    <Auth.Provider value={ctx}>
      <Routes>
        <Route path="/" element={<Landing />} />
        <Route path="/login" element={<LoginPage />} />
        <Route path="/register" element={<RegisterPage />} />
        <Route path="/verify/:token" element={<VerifyPage />} />
        <Route path="/verify" element={<VerifyPage />} />
        <Route path="/results" element={<ResultLookupPage />} />
        <Route path="/candidate" element={<Guard roles={['candidate']}><CandidatePortal /></Guard>} />
        <Route path="/console/*" element={<Guard roles={['board_admin', 'exam_controller', 'finance', 'scanning_agency', 'subject_expert', 'department', 'ops']}><ConsoleLayout /></Guard>} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </Auth.Provider>
  );
}

function Guard({ roles, children }: { roles: Role[]; children: ReactNode }) {
  const { user } = useAuth(); const loc = useLocation();
  if (!user) return <Navigate to={`/login?next=${encodeURIComponent(loc.pathname)}`} replace />;
  if (!roles.includes(user.role)) return <Navigate to={homeFor(user.role)} replace />;
  return <>{children}</>;
}

function RoleRoute({ roles, children }: { roles: Role[]; children: ReactNode }) {
  const { user } = useAuth();
  if (!user || !roles.includes(user.role)) return <Navigate to={homeFor(user!.role)} replace />;
  return <>{children}</>;
}

function ConsoleLayout() {
  const { user, logout } = useAuth(); const nav = useNavigate();
  const [open, setOpen] = useState(false);
  const items = NAV.filter((n) => n.roles.includes(user!.role));
  const sidebar = (
    <nav className="flex h-full flex-col bg-navy px-3 py-4 text-slate-200">
      <div className="px-2 pb-5"><Link to={homeFor(user!.role)}><Logo light /></Link></div>
      <div className="flex-1 space-y-0.5">
        {items.map((n) => (
          <NavLink key={n.to} to={n.to} end={n.to === '/console'} onClick={() => setOpen(false)}
            className={({ isActive }) => `flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm transition ${isActive ? 'bg-white/10 font-medium text-white' : 'text-slate-300 hover:bg-white/5 hover:text-white'}`}>
            {n.icon}{n.label}
          </NavLink>
        ))}
      </div>
      <div className="mt-4 rounded-lg bg-white/5 p-3">
        <p className="truncate text-sm font-medium text-white">{user!.name}</p>
        <p className="text-xs text-slate-400">{ROLE_LABEL[user!.role]}{user!.deptCode ? ` · ${user!.deptCode}` : ''}</p>
        <button onClick={() => { logout(); nav('/'); }} className="mt-2 inline-flex items-center gap-1.5 text-xs text-slate-300 hover:text-white"><LogOut className="h-3.5 w-3.5" /> Sign out</button>
      </div>
    </nav>
  );
  return (
    <div className="flex min-h-full">
      <aside className="sticky top-0 hidden h-screen w-64 shrink-0 lg:block">{sidebar}</aside>
      {open && <div className="fixed inset-0 z-40 lg:hidden"><div className="absolute inset-0 bg-navy/50" onClick={() => setOpen(false)} /><aside className="relative h-full w-64">{sidebar}</aside></div>}
      <div className="min-w-0 flex-1">
        <header className="sticky top-0 z-30 flex items-center gap-3 border-b border-slate-200 bg-white/90 px-4 py-3 backdrop-blur lg:hidden">
          <button onClick={() => setOpen(!open)} aria-label="Open menu" className="rounded p-1.5 text-slate-600 hover:bg-slate-100">{open ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}</button>
          <Logo />
        </header>
        <main className="mx-auto max-w-7xl px-4 py-6 sm:px-6 lg:px-8">
          <Routes>
            <Route index element={<RoleRoute roles={['board_admin', 'ops', 'exam_controller', 'finance']}><Overview /></RoleRoute>} />
            <Route path="allocation" element={<RoleRoute roles={['exam_controller', 'board_admin', 'ops']}><AllocationPage /></RoleRoute>} />
            <Route path="admit-cards" element={<RoleRoute roles={['board_admin', 'exam_controller', 'ops']}><AdmitCardsPage /></RoleRoute>} />
            <Route path="scanning" element={<RoleRoute roles={['scanning_agency', 'exam_controller', 'board_admin', 'ops']}><ScanningPage /></RoleRoute>} />
            <Route path="evaluation" element={<RoleRoute roles={['subject_expert', 'board_admin', 'ops']}><EvaluationPage /></RoleRoute>} />
            <Route path="results" element={<RoleRoute roles={['board_admin', 'ops', 'subject_expert', 'exam_controller']}><ResultsPage /></RoleRoute>} />
            <Route path="finance" element={<RoleRoute roles={['finance', 'board_admin', 'ops']}><FinancePage /></RoleRoute>} />
            <Route path="departments" element={<RoleRoute roles={['board_admin', 'ops', 'exam_controller']}><DepartmentsPage /></RoleRoute>} />
            <Route path="department" element={<RoleRoute roles={['department']}><DepartmentPortal /></RoleRoute>} />
            <Route path="notifications" element={<RoleRoute roles={['board_admin', 'ops', 'scanning_agency']}><NotificationsPage /></RoleRoute>} />
            <Route path="ops" element={<RoleRoute roles={['ops', 'board_admin']}><OpsPage /></RoleRoute>} />
            <Route path="*" element={<Navigate to={homeFor(user!.role)} replace />} />
          </Routes>
        </main>
      </div>
    </div>
  );
}

export function PublicShell({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  return (
    <div className="flex min-h-full flex-col">
      <header className="sticky top-0 z-30 border-b border-slate-200/80 bg-white/90 backdrop-blur">
        <div className="mx-auto flex max-w-7xl items-center gap-6 px-4 py-3 sm:px-6">
          <Link to="/"><Logo /></Link>
          <nav className="ml-auto flex items-center gap-1 text-sm">
            <NavLink to="/results" className="hidden rounded-lg px-3 py-2 text-slate-600 hover:bg-slate-100 sm:block">Results</NavLink>
            <NavLink to="/verify" className="hidden rounded-lg px-3 py-2 text-slate-600 hover:bg-slate-100 sm:block">Verify admit card</NavLink>
            {user ? <Link to={homeFor(user.role)} className="rounded-lg bg-royal px-3.5 py-2 font-medium text-white hover:bg-royal-600">My dashboard</Link>
              : <><Link to="/login" className="rounded-lg px-3 py-2 text-slate-700 hover:bg-slate-100">Sign in</Link><Link to="/register" className="rounded-lg bg-royal px-3.5 py-2 font-medium text-white hover:bg-royal-600">Apply now</Link></>}
          </nav>
        </div>
      </header>
      <div className="flex-1">{children}</div>
      <footer className="border-t border-slate-200 bg-white">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-6 text-xs text-slate-500 sm:px-6">
          <span className="inline-flex items-center gap-1.5"><GraduationCap className="h-4 w-4" /> Saptagiri State Recruitment Board is a fictional board. All data on this site is simulated demo data.</span>
          <span>Helpdesk: 1800-000-0000 (simulated) · helpdesk@ssrb.example</span>
        </div>
      </footer>
    </div>
  );
}
