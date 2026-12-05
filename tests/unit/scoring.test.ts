import { describe, it, expect } from 'vitest';
import { scoreSheet, normalise, stats, round2, explainChange, type KeyEntry } from '../../src/services/evaluation/scoring.ts';

const key = (answers: string[], dropped: number[] = [], multi: Record<number, string[]> = {}): KeyEntry[] =>
  answers.map((a, i) => ({ q: i + 1, correct: multi[i] ?? [a], dropped: dropped.includes(i) }));

describe('scoring rules', () => {
  it('correct +1, wrong -0.25, blank 0', () => {
    const s = scoreSheet(['A', 'B', '', 'D'], key(['A', 'C', 'C', 'D']));
    expect(s).toMatchObject({ correct: 2, wrong: 1, blank: 1, raw: 1.75 });
  });
  it('a dropped question gives everyone +1, even a blank or wrong answer', () => {
    expect(scoreSheet(['', 'B'], key(['A', 'B'], [0])).raw).toBe(2);
    expect(scoreSheet(['C', 'B'], key(['A', 'B'], [0])).raw).toBe(2);
  });
  it('multiple correct answers: any of them earns the mark', () => {
    const k = key(['A', 'B'], [], { 1: ['B', 'C'] });
    expect(scoreSheet(['A', 'C'], k).raw).toBe(2);
    expect(scoreSheet(['A', 'D'], k).raw).toBe(0.75);
  });
  it('two bubbles marked on one question is invalid and scored as wrong', () => {
    expect(scoreSheet(['AB'], key(['A']))).toMatchObject({ multi: 1, wrong: 1, raw: -0.25 });
  });
  it('quarter-mark arithmetic has no floating point drift', () => {
    const r = Array.from({ length: 150 }, (_, i) => (i % 3 ? 'B' : 'A'));
    expect(scoreSheet(r, key(Array(150).fill('A'))).raw).toBe(50 - 25);
  });
});

describe('normalisation', () => {
  it('matches the brief formula, rounded to 2 dp', () => {
    const shift = stats([10, 20, 30]); const overall = stats([10, 20, 30, 40, 50]);
    const expected = round2(((30 - 20) / shift.sd) * overall.sd + overall.mean);
    expect(normalise(30, shift, overall)).toBe(expected);
  });
  it('uses population standard deviation', () => { expect(stats([2, 4, 4, 4, 5, 5, 7, 9]).sd).toBe(2); });
  it('rounds half away from zero', () => { expect(round2(1.005)).toBe(1.01); expect(round2(-1.005)).toBe(-1.01); expect(round2(2.675)).toBe(2.68); });
  it('a shift where everyone scored the same gets the overall mean', () => { expect(normalise(5, stats([5, 5]), stats([1, 5, 9]))).toBe(5); });
});

describe('explaining a change', () => {
  it('lists exactly the questions whose outcome changed, with deltas that add up', () => {
    const before = key(['A', 'B', 'C', 'D']); const after = key(['A', 'C', 'C', 'D'], [3]);
    const resp = ['A', 'C', '', 'B'];
    const sb = scoreSheet(resp, before), sa = scoreSheet(resp, after);
    const ch = explainChange(resp, { outcomes: sb.outcomes, key: before }, { outcomes: sa.outcomes, key: after });
    expect(ch.map((c) => c.q)).toEqual([2, 4]);
    expect(ch.reduce((s, c) => s + c.delta, 0)).toBe(sa.raw - sb.raw);
  });
});
