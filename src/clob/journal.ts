import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { Engine, type Ev, type Effect, type EngineCfg } from './engine.js';

/** JSON with bigint support: bigint <-> "$big:<digits>". */
export const enc = (v: unknown): string => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? `$big:${x}` : x));
export const dec = <T>(s: string): T => JSON.parse(s, (_k, x) => (typeof x === 'string' && x.startsWith('$big:') ? BigInt(x.slice(5)) : x)) as T;
const GENESIS = '0'.repeat(64);
const chain = (prev: string, n: number, body: string) => createHash('sha256').update(`${prev}|${n}|${body}`).digest('hex');

export class JournalCorrupt extends Error {}

/** Append-only, fsync'd, hash-chained event journal (write-ahead log for the matching engine). */
export class Journal {
  private fd: number; private prev = GENESIS; private n = 0;
  /** `noFsync` is for TESTS ONLY (a fuzz run appends thousands of events): production always fsyncs before acknowledging. */
  constructor(readonly path: string, private readonly opts: { noFsync?: boolean } = {}) {
    const existing = Journal.read(path, { repairTornTail: true });
    this.n = existing.events.length; this.prev = existing.lastHash;
    this.fd = fs.openSync(path, 'a');
  }
  get length() { return this.n; }
  append(ev: Ev): number {
    const body = enc(ev); const h = chain(this.prev, this.n + 1, body);
    const line = `${this.n + 1}\t${this.prev}\t${h}\t${body}\n`;
    fs.writeSync(this.fd, line); if (!this.opts.noFsync) fs.fsyncSync(this.fd);
    this.prev = h; return ++this.n;
  }
  close() { fs.closeSync(this.fd); }

  /** Reads and verifies the chain. A final line without a newline (crash mid-write) is dropped when repairTornTail is set;
   *  any other inconsistency throws JournalCorrupt (never silently skipped). */
  static read(path: string, opts: { repairTornTail?: boolean } = {}): { events: Ev[]; lastHash: string } {
    if (!fs.existsSync(path)) return { events: [], lastHash: GENESIS };
    let text = fs.readFileSync(path, 'utf8');
    if (text.length && !text.endsWith('\n')) {
      if (!opts.repairTornTail) throw new JournalCorrupt('torn last line');
      const cut = text.lastIndexOf('\n') + 1; text = text.slice(0, cut); fs.writeFileSync(path, text); // drop the partial write
    }
    const events: Ev[] = []; let prev = GENESIS; let n = 0;
    for (const line of text.split('\n')) {
      if (!line) continue;
      const [ns, p, h, ...rest] = line.split('\t'); const body = rest.join('\t');
      n++;
      if (Number(ns) !== n || p !== prev || chain(prev, n, body) !== h) throw new JournalCorrupt(`journal chain broken at entry ${n}`);
      events.push(dec<Ev>(body)); prev = h;
    }
    return { events, lastHash: prev };
  }
}

/** Write-ahead gateway: an event is durably journaled BEFORE it is applied, so a crash can never lose an accepted input. */
export class Gateway {
  private constructor(readonly engine: Engine, readonly journal: Journal) {}
  static open(path: string, cfg: EngineCfg, onReplayFill?: (e: Effect[]) => void, opts: { noFsync?: boolean } = {}): Gateway {
    const eng = new Engine(cfg); const { events } = Journal.read(path, { repairTornTail: true });
    for (const ev of events) { const eff = eng.apply(ev); onReplayFill?.(eff); }
    return new Gateway(eng, new Journal(path, opts));
  }
  submit(ev: Ev): Effect[] {
    if (ev.ts < this.engine.now) throw new Error(`non-monotonic time ${ev.ts} < ${this.engine.now}`); // reject BEFORE journaling
    this.journal.append(ev); return this.engine.apply(ev); }
}
export function replay(path: string, cfg: EngineCfg): { engine: Engine; effects: Effect[] } {
  const eng = new Engine(cfg); const effects: Effect[] = [];
  for (const ev of Journal.read(path).events) effects.push(...eng.apply(ev));
  return { engine: eng, effects };
}
