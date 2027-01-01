// Many random histories with very frequent crashes: trades, failures, withdrawals, and after every crash the whole book is compared (f66-fuzz.ts, op "crash").
import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DEEP, WIDE, genOps, runScenario, type Profile } from './f66-fuzz.js';
/** findings for scripts/railway-tests.sh */
const own = (x: string) => process.env['OWN_LOG'] && fs.appendFileSync(process.env['OWN_LOG'], x + '\n');

const CASES: [string, Profile, number, number][] = [
  ['many accounts', { ...WIDE, crashP: 0.1 }, 1001, 150],
  ['little money, long chains of unfinished trades', { ...DEEP, crashP: 0.1 }, 2001, 150],
  ['trades settle at once, as before a planned update', { ...WIDE, settleP: 0.28, crashP: 0.1 }, 3001, 150],
];
describe('waiting orders over many crashes', () => {
  for (const [name, prof, from, count] of CASES)
    it(
      name,
      async () => {
        const t = { crashes: 0, before: 0, kept: 0, unfunded: 0, fills: 0 };
        for (let seed = from; seed < from + count; seed++) {
          const r = await runScenario(genOps(seed, 150, 0.12, prof), { prof });
          expect({ seed, v: r.violations, od: r.overdrafts, an: r.cov.anomalies }).toEqual({
            seed,
            v: [],
            od: [],
            an: 0,
          });
          t.crashes += r.cov.crashes;
          t.before += r.cov.ordersBefore;
          t.kept += r.cov.ordersKept;
          t.unfunded += r.cov.ordersUnfunded;
          t.fills += r.cov.fills;
        }
        own(`TESTS restart ${name}: ${JSON.stringify(t)}`);
        expect(t.kept).toBeGreaterThan(t.before * 0.5);
      },
      300_000,
    );
});
