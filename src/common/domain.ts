// Shared domain constants and deterministic generators.
// Everything generated from a seed is reproducible: the same seed gives the same
// candidates, centres, answer keys and sheets, so scenarios are repeatable.

export const EXAM = {
  questionsPerShift: 150,
  shifts: [1, 2, 3] as const,
  shiftDates: { 1: '2027-02-13T09:30:00+05:30', 2: '2027-02-13T14:30:00+05:30', 3: '2027-02-14T09:30:00+05:30' } as Record<number, string>,
  feeRupees: 500,
  objectionFeePerQuestion: 100,
  options: ['A', 'B', 'C', 'D'] as const,
};

export const DISTRICTS = [
  'Saptagiri', 'Annavaram', 'Bhadrachalam', 'Chandragiri', 'Dharmapuri', 'Eluru', 'Gandikota', 'Hampi', 'Indrakeeladri', 'Jogulamba',
  'Kondapalli', 'Lepakshi', 'Mahanandi', 'Nagarjuna', 'Orvakal', 'Penukonda', 'Rajampet', 'Srisailam', 'Tadipatri', 'Udayagiri',
  'Vemulawada', 'Warangal', 'Yadagiri', 'Zaheerabad', 'Amaravati', 'Bheemili', 'Chittoor', 'Draksharamam', 'Ghanpur', 'Kurnool',
].map((name, i) => ({ code: `D${String(i + 1).padStart(2, '0')}`, name }));

export const DEPARTMENTS = Array.from({ length: 40 }, (_, i) => {
  const names = ['Revenue', 'Police', 'Health', 'Education', 'Agriculture', 'Irrigation', 'Transport', 'Forest', 'Panchayat Raj', 'Municipal Admin',
    'Labour', 'Fisheries', 'Animal Husbandry', 'Excise', 'Commercial Taxes', 'Registration', 'Social Welfare', 'Tribal Welfare', 'Women & Child', 'Housing',
    'Roads & Buildings', 'Energy', 'Mines', 'Industries', 'Tourism', 'Endowments', 'Civil Supplies', 'Cooperation', 'Fire Services', 'Prisons',
    'Treasury', 'Audit', 'Statistics', 'Sericulture', 'Horticulture', 'Ground Water', 'Survey', 'Archives', 'Information', 'Sports'];
  return { code: `DEP${String(i + 1).padStart(2, '0')}`, name: `${names[i]} Department` };
});

/** mulberry32: tiny, fast, seeded PRNG. */
export function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (min: number, max: number) => min + Math.floor(next() * (max - min + 1)),
    pick: <T>(arr: readonly T[]) => arr[Math.floor(next() * arr.length)],
    chance: (p: number) => next() < p,
    shuffle: <T>(arr: T[]) => { for (let i = arr.length - 1; i > 0; i--) { const j = Math.floor(next() * (i + 1)); [arr[i], arr[j]] = [arr[j], arr[i]]; } return arr; },
  };
}

const FIRST = ['Aarav', 'Ananya', 'Bhavya', 'Chaitanya', 'Deepika', 'Eshwar', 'Gayatri', 'Harsha', 'Ishita', 'Jaswanth', 'Keerthi', 'Lakshmi', 'Mahesh', 'Navya', 'Omkar', 'Pranavi', 'Rahul', 'Sahithi', 'Tarun', 'Usha', 'Varun', 'Yamini', 'Sai', 'Pooja', 'Ravi', 'Sneha', 'Kiran', 'Divya', 'Arjun', 'Meghana'];
const LAST = ['Reddy', 'Rao', 'Naidu', 'Sharma', 'Varma', 'Chowdary', 'Kumar', 'Goud', 'Shetty', 'Iyer', 'Patel', 'Yadav', 'Murthy', 'Prasad', 'Raju'];

export interface SeedCandidate {
  index: number; fullName: string; dob: string; phone: string; districtPrefs: string[];
  needsGroundFloor: boolean; needsScribe: boolean; feeWaiver: boolean; deptCode: string; appliedAtOffsetSec: number;
  whatsappOptIn: boolean; prepaid: boolean;
}

export function generateCandidates(seed: number, count: number, opts: { accessibilityRate?: number; waiverRate?: number; prepaidRate?: number } = {}): SeedCandidate[] {
  const r = rng(seed);
  const out: SeedCandidate[] = [];
  // Skew district preferences so some districts are over-subscribed (realistic, and it exercises fallbacks).
  for (let i = 0; i < count; i++) {
    const prefs = new Set<string>();
    while (prefs.size < 3) {
      const idx = r.chance(0.35) ? r.int(0, 4) : r.int(0, DISTRICTS.length - 1);
      prefs.add(DISTRICTS[idx].code);
    }
    const needsScribe = r.chance((opts.accessibilityRate ?? 0.03) / 3);
    const needsGroundFloor = needsScribe || r.chance(opts.accessibilityRate ?? 0.03);
    const y = r.int(1990, 2005), m = r.int(1, 12), d = r.int(1, 28);
    out.push({
      index: i,
      fullName: `${r.pick(FIRST)} ${r.pick(LAST)}`,
      dob: `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
      phone: `9${String(r.int(100000000, 999999999))}`,
      districtPrefs: [...prefs],
      needsGroundFloor, needsScribe,
      feeWaiver: r.chance(opts.waiverRate ?? 0.1),
      deptCode: DEPARTMENTS[r.int(0, DEPARTMENTS.length - 1)].code,
      appliedAtOffsetSec: i * 7 + r.int(0, 6), // strictly increasing application time
      whatsappOptIn: r.chance(0.6),
      prepaid: r.chance(opts.prepaidRate ?? 1),
    });
  }
  return out;
}

export interface SeedCentre { code: string; district: string; name: string; capacity: number; groundFloor: number; scribeSlots: number }

/** Centres per district; capacity is per shift. Scaled-down versions keep the 200..1200 ratio. */
export function generateCentres(seed: number, centresPerDistrict: number, scale = 1): SeedCentre[] {
  const r = rng(seed ^ 0x5eed);
  const out: SeedCentre[] = [];
  for (const d of DISTRICTS) {
    for (let i = 1; i <= centresPerDistrict; i++) {
      const capacity = Math.max(4, Math.round(r.int(200, 1200) * scale));
      const groundFloor = Math.max(2, Math.round(capacity * (0.08 + r.next() * 0.07)));
      out.push({
        code: `${d.code}-C${String(i).padStart(2, '0')}`, district: d.code,
        name: `${d.name} Govt. Exam Centre ${i}`, capacity, groundFloor, scribeSlots: Math.max(1, Math.round(groundFloor / 4)),
      });
    }
  }
  return out;
}

/** Answer key for a shift: deterministic per (seed, shift). */
export function generateKey(seed: number, shift: number): string[] {
  const r = rng(seed * 31 + shift);
  return Array.from({ length: EXAM.questionsPerShift }, () => r.pick(EXAM.options));
}

/** HMAC secret for a department, derived from a master secret (demo provisioning). */
import { createHmac } from 'node:crypto';
export const departmentSecret = (master: string, deptCode: string) => createHmac('sha256', master).update(`dept:${deptCode}`).digest('hex');

export const maskPhone = (p: string) => (p ? `${p.slice(0, 2)}******${p.slice(-2)}` : '');
