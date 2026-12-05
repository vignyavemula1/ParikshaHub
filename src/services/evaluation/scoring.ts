// Pure scoring and normalisation functions (unit- and property-tested).

export interface KeyEntry { q: number; correct: string[]; dropped: boolean }

export interface Score { correct: number; wrong: number; blank: number; multi: number; droppedAwarded: number; raw: number; outcomes: string }

/**
 * Official rules: correct +1, wrong -0.25, blank 0, dropped question +1 for everyone,
 * a question with several correct answers accepts any of them.
 * Decision: two or more bubbles marked on one question is an invalid response and
 * is scored as wrong (-0.25); it is reported separately as `multi`.
 * Arithmetic is done in quarter-marks (integers) so there is no floating-point drift.
 */
export function scoreSheet(responses: string[], key: KeyEntry[]): Score {
  let correct = 0, wrong = 0, blank = 0, multi = 0, dropped = 0;
  let outcomes = '';
  for (let i = 0; i < key.length; i++) {
    const k = key[i]; const r = responses[i] ?? '';
    if (k.dropped) { dropped++; outcomes += 'D'; continue; }
    if (r === '') { blank++; outcomes += 'B'; continue; }
    if (r.length > 1) { multi++; wrong++; outcomes += 'M'; continue; }
    if (k.correct.includes(r)) { correct++; outcomes += 'C'; } else { wrong++; outcomes += 'W'; }
  }
  const quarters = 4 * (correct + dropped) - wrong;
  return { correct, wrong, blank, multi, droppedAwarded: dropped, raw: quarters / 4, outcomes };
}

export const pointsOf = (o: string) => (o === 'C' || o === 'D' ? 1 : o === 'W' || o === 'M' ? -0.25 : 0);

/** Round half away from zero to 2 decimal places. */
export function round2(x: number): number {
  const s = Math.sign(x); const v = Math.round(Math.abs(x) * 100 + 1e-9) / 100;
  return s * v === 0 ? 0 : s * v;
}

export interface Stats { mean: number; sd: number; n: number }
export function stats(values: number[]): Stats {
  const n = values.length;
  if (!n) return { mean: 0, sd: 0, n: 0 };
  let sum = 0; for (const v of values) sum += v;
  const mean = sum / n;
  let sq = 0; for (const v of values) sq += (v - mean) ** 2;
  // Decision: population standard deviation (the whole shift is the population, not a sample).
  return { mean, sd: Math.sqrt(sq / n), n };
}

/**
 * normalised = (raw - shift mean) / shift sd * overall sd + overall mean, rounded to 2 dp.
 * Edge case decision: if a shift's sd is 0 (everyone scored the same) the normalised
 * mark is the overall mean.
 */
export function normalise(raw: number, shift: Stats, overall: Stats): number {
  if (shift.sd === 0) return round2(overall.mean);
  return round2(((raw - shift.mean) / shift.sd) * overall.sd + overall.mean);
}

/** Per-question explanation of why a candidate's marks changed between two runs. */
export function explainChange(responses: string[], before: { outcomes: string; key: KeyEntry[] }, after: { outcomes: string; key: KeyEntry[] }) {
  const changes: { q: number; yourAnswer: string; before: string; after: string; reason: string; delta: number }[] = [];
  for (let i = 0; i < after.outcomes.length; i++) {
    const b = before.outcomes[i], a = after.outcomes[i];
    if (b === a) continue;
    const kb = before.key[i], ka = after.key[i];
    const reason = ka.dropped && !kb.dropped ? 'question dropped: everyone gets +1'
      : `answer key changed from ${kb.correct.join('/')} to ${ka.correct.join('/')}${ka.correct.length > 1 ? ' (any of these accepted)' : ''}`;
    changes.push({ q: i + 1, yourAnswer: responses[i] || '(blank)', before: b, after: a, reason, delta: pointsOf(a) - pointsOf(b) });
  }
  return changes;
}
