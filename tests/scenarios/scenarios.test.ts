// Every scenario from the brief as an automated test against the live platform
// (start it first: `docker compose up -d`, or `npm run dev` locally).
// SCENARIO_SCALE scales the volumes; SCENARIOS=1,4,7 picks a subset.
import { describe, it, expect } from 'vitest';
import { SCENARIOS } from '../../src/runner/scenarios.ts';
import { checkInvariants } from '../../src/runner/invariants.ts';

const scale = Number(process.env.SCENARIO_SCALE ?? 1);
const only = process.env.SCENARIOS?.split(',').map(Number);
const seed = Number(process.env.SCENARIO_SEED ?? 42);
process.env.RUNNER_QUIET = '1';

describe('scenarios (live platform)', () => {
  for (const sc of SCENARIOS.filter((s) => !only || only.includes(s.id))) {
    it(`scenario ${sc.id}: ${sc.title}`, async () => {
      const r = await sc.run({ seed, scale });
      const inv = await checkInvariants({ notificationKeys: r.notificationKeys });
      const failed = [...r.checks, ...inv].filter((c) => !c.ok);
      expect(failed.map((f) => `${f.invariant} :: ${JSON.stringify(f.details).slice(0, 300)}`)).toEqual([]);
    });
  }
});
