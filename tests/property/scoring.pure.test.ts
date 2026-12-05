import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { scoreSheet, explainChange, type KeyEntry } from '../../src/services/evaluation/scoring.ts';

const opt = fc.constantFrom('A', 'B', 'C', 'D');
const keyArb = fc.array(fc.record({ correct: fc.uniqueArray(opt, { minLength: 1, maxLength: 2 }), dropped: fc.boolean() }), { minLength: 150, maxLength: 150 })
  .map((ks) => ks.map((k, i): KeyEntry => ({ q: i + 1, ...k })));
const respArb = fc.array(fc.oneof(opt, fc.constant(''), fc.constant('AB')), { minLength: 150, maxLength: 150 });

describe('property: scoring', () => {
  it('raw = correct + dropped - wrong/4, bounded, and every question counted once', () => {
    fc.assert(fc.property(keyArb, respArb, (key, resp) => {
      const s = scoreSheet(resp, key);
      expect(s.correct + s.wrong + s.blank + s.droppedAwarded).toBe(150);
      expect(s.raw).toBe(s.correct + s.droppedAwarded - s.wrong / 4);
      expect(s.raw).toBeGreaterThanOrEqual(-37.5); expect(s.raw).toBeLessThanOrEqual(150);
    }), { numRuns: 300, seed: 7 });
  });
  it('any key revision: the explained per-question deltas always add up to the change in raw marks', () => {
    fc.assert(fc.property(keyArb, keyArb, respArb, (k1, k2, resp) => {
      const a = scoreSheet(resp, k1), b = scoreSheet(resp, k2);
      const ch = explainChange(resp, { outcomes: a.outcomes, key: k1 }, { outcomes: b.outcomes, key: k2 });
      expect(ch.reduce((s, c) => s + c.delta, 0)).toBeCloseTo(b.raw - a.raw, 9);
    }), { numRuns: 300, seed: 9 });
  });
});
