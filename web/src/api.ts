// Thin API client: every call goes through the gateway (/api/...), carries the JWT,
// and throws ApiError with the server's message so screens can show it.
export type Role = 'candidate' | 'board_admin' | 'exam_controller' | 'finance' | 'scanning_agency' | 'subject_expert' | 'department' | 'ops';
export interface User { sub: string; role: Role; name: string; candidateId?: string; deptCode?: string }

export class ApiError extends Error {
  constructor(public status: number, message: string, public details?: unknown, public traceId?: string) { super(message); }
}

const TOKEN_KEY = 'ph.token';
const USER_KEY = 'ph.user';
export const session = {
  get token() { try { return localStorage.getItem(TOKEN_KEY); } catch { return null; } },
  get user(): User | null { try { return JSON.parse(localStorage.getItem(USER_KEY) ?? 'null'); } catch { return null; } },
  set(token: string, user: User) { try { localStorage.setItem(TOKEN_KEY, token); localStorage.setItem(USER_KEY, JSON.stringify(user)); } catch { /* storage unavailable */ } },
  clear() { try { localStorage.removeItem(TOKEN_KEY); localStorage.removeItem(USER_KEY); } catch { /* */ } },
};

export async function api<T = any>(path: string, opts: { method?: string; body?: unknown; raw?: Blob; contentType?: string } = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (session.token) headers.authorization = `Bearer ${session.token}`;
  let body: BodyInit | undefined;
  if (opts.raw) { body = opts.raw; headers['content-type'] = opts.contentType ?? 'application/octet-stream'; }
  else if (opts.body !== undefined) { body = JSON.stringify(opts.body); headers['content-type'] = 'application/json'; }
  const res = await fetch(`/api${path}`, { method: opts.method ?? (body ? 'POST' : 'GET'), headers, body });
  const text = await res.text();
  let data: any = null; try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    if (res.status === 401 && session.token && !path.startsWith('/auth/')) { session.clear(); }
    throw new ApiError(res.status, data?.error ?? `Request failed (${res.status})`, data?.details, data?.traceId ?? res.headers.get('x-trace-id') ?? undefined);
  }
  return data as T;
}

/** Download a protected file (admit card PDF, sheet image) with the auth header. */
export async function download(path: string, filename: string) {
  const res = await fetch(`/api${path}`, { headers: session.token ? { authorization: `Bearer ${session.token}` } : {} });
  if (!res.ok) { const t = await res.text(); let m = t; try { m = JSON.parse(t).error; } catch { /* */ } throw new ApiError(res.status, m); }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a'); a.href = url; a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export async function blobUrl(path: string) {
  const res = await fetch(`/api${path}`, { headers: session.token ? { authorization: `Bearer ${session.token}` } : {} });
  if (!res.ok) throw new ApiError(res.status, 'Could not load image');
  return URL.createObjectURL(await res.blob());
}

export const fmt = {
  date: (d?: string | null) => (d ? new Date(d).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' }) : '—'),
  day: (d?: string | null) => (d ? new Date(d).toLocaleDateString('en-IN', { dateStyle: 'medium' }) : '—'),
  num: (n?: number | null) => (n === null || n === undefined ? '—' : n.toLocaleString('en-IN')),
  inr: (n?: number | null) => (n === null || n === undefined ? '—' : `₹${n.toLocaleString('en-IN')}`),
  shift: (s?: number | null) => ({ 1: 'Shift 1 · 13 Feb, 09:30', 2: 'Shift 2 · 13 Feb, 14:30', 3: 'Shift 3 · 14 Feb, 09:30' } as Record<number, string>)[s ?? 0] ?? '—',
};

export const ROLE_LABEL: Record<Role, string> = {
  candidate: 'Candidate', board_admin: 'Board Administrator', exam_controller: 'Examination Controller', finance: 'Finance',
  scanning_agency: 'Scanning Agency', subject_expert: 'Subject Expert', department: 'Recruiting Department', ops: 'Operations (IT Cell)',
};
