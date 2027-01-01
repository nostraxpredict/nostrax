// The text of an order journal: numbered entries, each with the fingerprint of the one before it. No files here, so that the public checker (src/check/) can use it in a browser too.
import { createHash } from 'node:crypto';
import type { Ev } from './engine.js';
/** JSON with bigint support: bigint <-> "$big:<digits>". */
export const enc = (v: unknown): string => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? `$big:${x}` : x));
export const dec = <T>(s: string): T =>
  JSON.parse(s, (_k, x) => (typeof x === 'string' && x.startsWith('$big:') ? BigInt(x.slice(5)) : x)) as T;
export const GENESIS = '0'.repeat(64);
export const chainHash = (prev: string, n: number, body: string): string =>
  createHash('sha256').update(`${prev}|${n}|${body}`).digest('hex');
export class JournalCorrupt extends Error {}
/** Reads and verifies complete lines; any inconsistency throws JournalCorrupt (never silently skipped). The fingerprints of ALL entries are checked; the first `skip` entries are left out of `events`. */
export function parseJournal(text: string, skip = 0): { events: Ev[]; hashes: string[]; lastHash: string } {
  const events: Ev[] = [],
    hashes: string[] = [];
  let prev = GENESIS,
    n = 0;
  for (const line of text.split('\n')) {
    if (!line) continue;
    const [ns, p, h, ...rest] = line.split('\t'),
      body = rest.join('\t');
    n++;
    if (Number(ns) !== n || p !== prev || chainHash(prev, n, body) !== h)
      throw new JournalCorrupt(`journal chain broken at entry ${n}`);
    if (n > skip) events.push(dec<Ev>(body));
    hashes.push(h!);
    prev = h!;
  }
  return { events, hashes, lastHash: prev };
}
