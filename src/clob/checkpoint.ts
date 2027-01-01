// Saved state of a market's order book, so that a start does not have to check every old order again (one signature = 0.17 ms, a market maker makes ten thousands a day).
// The journal stays the authority: a saved state counts only if its own fingerprint is right, it was made for the same market and rules, and the journal has exactly the entry it stands on.
// Otherwise it is ignored and the whole journal is replayed as before. It is never needed and can be deleted at any time.
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { dec, enc } from './journalText.js';
import type { Engine, EngineCfg, EngineState, Fill, FillDelta } from './engine.js';
export interface PastFill {
  fill: Fill;
  deltas: FillDelta[];
}
export interface Checkpoint {
  entry: number;
  entryHash: string;
  state: EngineState;
  /** every match of the market so far: recover() needs them */
  fills: PastFill[];
}
const VERSION = 1;
const fileOf = (journal: string) => `${journal}.state`;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const rules = (c: EngineCfg) =>
  enc([
    VERSION,
    c.domain,
    c.marketId,
    c.feeModel ?? 'min',
    c.takerFeeBps ?? 0,
    c.makerFeeBps ?? 0,
    c.cutoff,
    c.softCloseS ?? 0,
  ]);
export function saveCheckpoint(
  journal: string,
  e: Engine,
  at: { entry: number; entryHash: string },
  fills: PastFill[],
) {
  const body = enc({ rules: rules(e.cfg), entry: at.entry, entryHash: at.entryHash, state: e.dump(), fills }),
    f = fileOf(journal);
  fs.writeFileSync(`${f}.tmp`, `${sha(body)}\n${body}`);
  fs.renameSync(`${f}.tmp`, f);
}
/** null = none, damaged or made for other rules */
export function loadCheckpoint(journal: string, cfg: EngineCfg): Checkpoint | null {
  try {
    const t = fs.readFileSync(fileOf(journal), 'utf8'),
      k = t.indexOf('\n'),
      body = t.slice(k + 1);
    if (k !== 64 || sha(body) !== t.slice(0, k)) return null;
    const c = dec<Checkpoint & { rules: string }>(body);
    return c.rules === rules(cfg) ? c : null;
  } catch {
    return null;
  }
}
export function dropCheckpoint(journal: string): void {
  for (const f of [fileOf(journal), `${fileOf(journal)}.tmp`]) fs.rmSync(f, { force: true });
}
