import { it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mkService } from './helpers.js';
import { roundId } from '../../src/oracle/series.js';
it('two markets can never share a journal (round ids start with the same characters)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jr-'));
  const x = mkService();
  const svc = x.svc;
  const now = x.clock.s;
  const id = (n: number) => roundId(101, 1_798_000_000 + n * 86_400, 30);
  expect(id(0).slice(0, 48)).toBe(id(1).slice(0, 48));
  const m = (n: number, file: string) => ({
    id: id(n),
    opensAtS: now - 5,
    cutoffS: now + 3600,
    takerFeeBps: 200,
    makerFeeBps: 0,
    journalPath: path.join(dir, file),
  });
  svc.addMarket(m(0, `${id(0).slice(0, 16)}.journal`));
  expect(() => svc.addMarket(m(1, `${id(1).slice(0, 16)}.journal`))).toThrow(/already belongs/);
  expect(() => svc.addMarket(m(1, `./${id(1).slice(0, 16)}.journal`))).toThrow(/already belongs/);
  svc.addMarket(m(1, `${id(1)}.journal`));
});
