import fs from 'node:fs';
import { Engine, type Ev, type Effect, type EngineCfg } from './engine.js';
import { loadCheckpoint, saveCheckpoint, type PastFill } from './checkpoint.js';
import { chainHash, enc, GENESIS, JournalCorrupt, parseJournal } from './journalText.js';
export { enc, dec, JournalCorrupt } from './journalText.js';

/** Append-only, fsync'd, hash-chained event journal (write-ahead log for the matching engine). */
export class Journal {
  private fd: number;
  private prev = GENESIS;
  private n = 0;
  /** `noFsync` is for TESTS ONLY (a fuzz run appends thousands of events): production always fsyncs before acknowledging. */
  constructor(
    readonly path: string,
    private readonly opts: { noFsync?: boolean } = {},
    /** what Journal.read just returned for this file, so that a long journal is not read and checked twice at a start */
    known?: { count: number; lastHash: string },
  ) {
    const existing = known ?? Journal.count(path);
    this.n = existing.count;
    this.prev = existing.lastHash;
    this.fd = fs.openSync(path, 'a');
  }
  get length() {
    return this.n;
  }
  /** number and fingerprint of the newest entry */
  get last(): { entry: number; entryHash: string } {
    return { entry: this.n, entryHash: this.prev };
  }
  private held = false;
  private waiting = false;
  /** true: entries are written but not forced to the disk one by one; false: everything is forced now. Only for a start, before anybody has been told anything. */
  hold(on: boolean): void {
    this.held = on;
    if (on || !this.waiting) return;
    fs.fsyncSync(this.fd);
    this.waiting = false;
  }
  append(ev: Ev): number {
    const body = enc(ev);
    const h = chainHash(this.prev, this.n + 1, body);
    const line = `${this.n + 1}\t${this.prev}\t${h}\t${body}\n`;
    fs.writeSync(this.fd, line);
    if (this.opts.noFsync) {
      /* tests */
    } else if (this.held) this.waiting = true;
    else fs.fsyncSync(this.fd);
    this.prev = h;
    return ++this.n;
  }
  close() {
    fs.closeSync(this.fd);
  }

  private static count(path: string): { count: number; lastHash: string } {
    const r = Journal.read(path, { repairTornTail: true });
    return { count: r.events.length, lastHash: r.lastHash };
  }
  /** Reads and verifies the chain. A final line without a newline (crash mid-write) is dropped when repairTornTail is set;
   *  any other inconsistency throws JournalCorrupt (never silently skipped). */
  static read(
    path: string,
    opts: { repairTornTail?: boolean; skip?: number } = {},
  ): { events: Ev[]; hashes: string[]; lastHash: string } {
    if (!fs.existsSync(path)) return { events: [], hashes: [], lastHash: GENESIS };
    let text = fs.readFileSync(path, 'utf8');
    if (text.length && !text.endsWith('\n')) {
      if (!opts.repairTornTail) throw new JournalCorrupt('torn last line');
      const cut = text.lastIndexOf('\n') + 1;
      text = text.slice(0, cut);
      fs.writeFileSync(path, text); // drop the partial write
    }
    return parseJournal(text, opts.skip);
  }
}

const keepFills = (to: PastFill[], effects: Effect[]) => {
  for (const e of effects) if (e.e === 'FILL') to.push({ fill: e.fill, deltas: e.deltas ?? [] });
};
/** Write-ahead gateway: an event is durably journaled BEFORE it is applied, so a crash can never lose an accepted input. */
export class Gateway {
  private saved: number;
  private constructor(
    readonly engine: Engine,
    readonly journal: Journal,
    /** every match of this market, oldest first */
    readonly fills: PastFill[],
    /** entries covered by the saved state this start used; 0 = the whole journal was replayed */
    readonly skipped: number,
  ) {
    this.saved = skipped;
  }
  static open(path: string, cfg: EngineCfg, opts: { noFsync?: boolean } = {}): Gateway {
    let cp = loadCheckpoint(path, cfg),
      j = Journal.read(path, { repairTornTail: true, ...(cp ? { skip: cp.entry } : {}) });
    if (cp && (cp.entry < 1 || j.hashes[cp.entry - 1] !== cp.entryHash)) {
      cp = null; // made for another journal, or the journal is older than the saved state
      j = Journal.read(path);
    }
    const eng = cp ? Engine.restore(cfg, cp.state) : new Engine(cfg),
      fills = cp ? cp.fills : [];
    for (const ev of j.events) keepFills(fills, eng.apply(ev));
    return new Gateway(
      eng,
      new Journal(path, opts, { count: j.hashes.length, lastHash: j.lastHash }),
      fills,
      cp?.entry ?? 0,
    );
  }
  /** Saves the state if at least `min` entries were written since the last time. Returns whether it did. */
  checkpoint(min: number): boolean {
    const at = this.journal.last;
    if (at.entry - this.saved < min || at.entry < 1) return false;
    saveCheckpoint(this.journal.path, this.engine, at, this.fills);
    this.saved = at.entry;
    return true;
  }
  submit(ev: Ev): Effect[] {
    if (ev.ts < this.engine.now) throw new Error(`non-monotonic time ${ev.ts} < ${this.engine.now}`); // reject BEFORE journaling
    this.journal.append(ev);
    const eff = this.engine.apply(ev);
    keepFills(this.fills, eff);
    return eff;
  }
}
export function replay(path: string, cfg: EngineCfg): { engine: Engine; effects: Effect[] } {
  const eng = new Engine(cfg);
  const effects: Effect[] = [];
  for (const ev of Journal.read(path).events) effects.push(...eng.apply(ev));
  return { engine: eng, effects };
}
