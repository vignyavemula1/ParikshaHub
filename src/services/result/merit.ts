import { createHash } from 'node:crypto';

// Pure merit-list construction (unit- and property-tested; also used to rebuild).
// Ranking: higher normalised mark first; ties -> fewer wrong answers; then earlier
// date of birth. Decision: a final tie-break on roll number makes the order total and
// deterministic (the brief's rules can still tie; the order must not depend on chance).
// Selection: each department fills its vacancies with the best-ranked candidates who
// applied to it.

export interface MeritInput { candidateId: string; rollNumber: string; dob: string; deptCode: string; normalised: number; wrong: number; [k: string]: any }
export interface MeritRow<T extends MeritInput = MeritInput> { rank: number; selectedDept: string | null; entry: T }

export function compareMerit(a: MeritInput, b: MeritInput) {
  return b.normalised - a.normalised || a.wrong - b.wrong || (a.dob < b.dob ? -1 : a.dob > b.dob ? 1 : 0) || (a.rollNumber < b.rollNumber ? -1 : a.rollNumber > b.rollNumber ? 1 : 0);
}

export function buildMerit<T extends MeritInput>(entries: T[], vacancies: Map<string, number>): { rows: MeritRow<T>[]; checksum: string } {
  const sorted = [...entries].sort(compareMerit);
  const filled = new Map<string, number>();
  const rows = sorted.map((e, i) => {
    let selectedDept: string | null = null;
    const cap = vacancies.get(e.deptCode) ?? 0;
    const used = filled.get(e.deptCode) ?? 0;
    if (used < cap) { selectedDept = e.deptCode; filled.set(e.deptCode, used + 1); }
    return { rank: i + 1, selectedDept, entry: e };
  });
  return { rows, checksum: meritChecksum(rows) };
}

export function meritChecksum(rows: { rank: number; selectedDept: string | null; entry: { rollNumber: string; normalised: number } }[]) {
  const h = createHash('sha256');
  for (const r of [...rows].sort((a, b) => a.rank - b.rank)) h.update(`${r.rank}:${r.entry.rollNumber}:${r.entry.normalised.toFixed(2)}:${r.selectedDept ?? '-'}\n`);
  return h.digest('hex');
}
