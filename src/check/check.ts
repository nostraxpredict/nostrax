// Anybody can check a finished market: the record of every order is read, the REAL matching program runs again, and its trades are compared with what we say happened, with the Stellar network and with the receipts users hold.
// Runs in a browser (web/check/) and on the command line (scripts/check-round.ts). It trusts nothing it is not told to trust; what it cannot know is listed in LIMITS.
import { Engine, type Fill } from '../clob/engine.js';
import type { Domain } from '../clob/message.js';
import { parseJournal } from '../clob/journalText.js';
import { receiptOk, type Receipt } from './receipt.js';
export interface ListedFill {
  fillId: string;
  state: string;
  tx: string | null;
  qty: string;
  price: number;
}
/** what the server says about a finished market (`/api/rounds/<id>/record`) */
export interface RecordInfo {
  roundId: string;
  title: string;
  startS: number;
  endS: number;
  /** trading ends this many seconds before the end */
  softCloseS: number;
  takerFeeBps: number;
  makerFeeBps: number;
  networkId: string;
  contract: string;
  receiptKey: string;
  fills: ListedFill[];
}
export interface Step {
  name: string;
  ok: boolean;
  text: string;
}
export interface Report {
  ok: boolean;
  steps: Step[];
  entries: number;
  orders: number;
  refused: number;
  trades: number;
  settled: number;
  voided: number;
  /** orders taken off by the server itself, by reason */
  removed: Record<string, number>;
  lastHash: string;
}
export const LIMITS = [
  'The times and the balances in the record are written by our server.',
  'An order that was refused before it reached the order book is not in the record: you would have seen the refusal at once.',
  'A receipt proves the place of an order, not how long it waited before it got there.',
];
export interface TxProof {
  ok: boolean;
  /** the signed transaction as hex */
  body: string;
}
export interface CheckInput {
  info: RecordInfo;
  record: string;
  receipts?: readonly Receipt[];
  /** reads one transaction from the Stellar network, not from us; null = not found */
  tx: (hash: string) => Promise<TxProof | null>;
  progress?: (done: number, all: number, what: string) => void;
  /** lets the page breathe */
  pause?: () => Promise<void>;
}
const some = (l: string[]) => l.slice(0, 3).join('; ') + (l.length > 3 ? ` and ${l.length - 3} more` : '');
export async function check(i: CheckInput): Promise<Report> {
  const { info } = i,
    steps: Step[] = [],
    out: Report = {
      ok: false,
      steps,
      entries: 0,
      orders: 0,
      refused: 0,
      trades: 0,
      settled: 0,
      voided: 0,
      removed: {},
      lastHash: '',
    };
  const step = (name: string, bad: string[], good: string) => {
    steps.push({ name, ok: !bad.length, text: bad.length ? some(bad) : good });
  };
  let rec: ReturnType<typeof parseJournal>;
  try {
    rec = parseJournal(i.record);
  } catch (e) {
    step('The record is complete and unchanged', [(e as Error).message], '');
    return out;
  }
  out.entries = rec.events.length;
  out.lastHash = rec.lastHash;
  step(
    'The record is complete and unchanged',
    rec.events.length ? [] : ['the record is empty'],
    `${rec.events.length} entries, each one sealed to the one before it`,
  );
  const domain: Domain = { networkId: info.networkId, contractId: info.contract, tag: 'PMORDER3' },
    eng = new Engine({
      domain,
      marketId: info.roundId,
      takerFeeBps: info.takerFeeBps,
      makerFeeBps: info.makerFeeBps,
      cutoff: info.endS,
      softCloseS: info.softCloseS,
    });
  const made = new Map<string, { fill: Fill; entry: number }>(),
    accepted = new Map<number, string>(),
    atEntry = new Map<number, string[]>(),
    noRoom = new Set<number>(),
    odd: string[] = [];
  let lastTrade = 0;
  for (let k = 0; k < rec.events.length; k++) {
    const ev = rec.events[k]!,
      n = k + 1;
    if (k % 50 === 0) {
      i.progress?.(k, rec.events.length, 'Running the matching again');
      await i.pause?.();
    }
    let eff;
    try {
      eff = eng.apply(ev);
    } catch (e) {
      odd.push(`entry ${n}: ${(e as Error).message}`);
      break;
    }
    if (ev.t === 'ORDER') {
      const r = eff.find((x) => x.e === 'REJECTED'),
        a = eff.find((x) => x.e === 'ACCEPTED');
      if (r) out.refused++;
      else out.orders++;
      if (a?.e === 'ACCEPTED') accepted.set(n, a.hash);
    } else if (ev.t === 'DROP') {
      out.removed[ev.reason] = (out.removed[ev.reason] ?? 0) + 1;
      if (ev.reason.startsWith('PROVISIONAL_') && lastTrade) noRoom.add(lastTrade);
    }
    for (const e of eff)
      if (e.e === 'FILL') {
        made.set(e.fill.fillId, { fill: e.fill, entry: n });
        atEntry.set(n, [...(atEntry.get(n) ?? []), e.fill.fillId]);
        lastTrade = n;
      }
  }
  step(
    'Every order was signed by its owner and matched by the rules',
    odd,
    `${out.orders} orders accepted, ${out.refused} refused; best price first, then who came first`,
  );
  const listed = new Map(info.fills.map((f) => [f.fillId, f])),
    bad: string[] = [],
    settled: { f: ListedFill; fill: Fill }[] = [];
  let failed = 0;
  for (const [id, m] of made) {
    const l = listed.get(id);
    if (!l) {
      if (noRoom.has(m.entry)) out.voided++;
      else bad.push(`the trade ${id.slice(0, 12)} of entry ${m.entry} is missing in the list of trades`);
      continue;
    }
    if (BigInt(l.qty) !== m.fill.qty || BigInt(l.price) !== m.fill.price)
      bad.push(`the trade ${id.slice(0, 12)} has another size or price in the list`);
    if (l.state === 'SETTLED' && l.tx) settled.push({ f: l, fill: m.fill });
    else if (l.state === 'FAILED') failed++;
    else bad.push(`the trade ${id.slice(0, 12)} is not finished`);
  }
  for (const f of info.fills)
    if (!made.has(f.fillId)) bad.push(`the trade ${f.fillId.slice(0, 12)} does not follow from the record`);
  out.trades = made.size - out.voided;
  out.voided += failed;
  step(
    'The trades are exactly those the rules give',
    bad,
    `${out.trades} trades, the same sizes and prices${out.voided ? `; ${out.voided} matched but never booked, nobody paid for them` : ''}`,
  );
  const wrong: string[] = [],
    hashes = [...new Set(settled.map((x) => x.f.tx!))],
    bodies = new Map<string, TxProof | null>();
  let next = 0,
    got = 0;
  const worker = async () => {
    while (next < hashes.length) {
      const h = hashes[next++]!;
      let p: TxProof | null = null,
        why = '';
      for (let t = 0; t < 3; t++) {
        try {
          p = await i.tx(h);
          why = '';
          break;
        } catch (e) {
          why = (e as Error).message;
          await new Promise((r) => setTimeout(r, 500 * (t + 1)));
        }
      }
      if (why) wrong.push(`transaction ${h.slice(0, 12)} could not be read (${why})`);
      else bodies.set(h, p);
      i.progress?.(++got, hashes.length, 'Comparing with Stellar');
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  for (const { f, fill } of settled) {
    const p = bodies.get(f.tx!);
    if (p === undefined) continue;
    if (!p) wrong.push(`transaction ${f.tx!.slice(0, 12)} is not on Stellar`);
    else if (!p.ok) wrong.push(`transaction ${f.tx!.slice(0, 12)} failed on Stellar`);
    else if (!p.body.includes(fill.a.sig) || !p.body.includes(fill.b.sig))
      wrong.push(`transaction ${f.tx!.slice(0, 12)} does not hold the two signed orders of its trade`);
    else out.settled++;
  }
  step(
    'Every trade is on Stellar',
    wrong,
    settled.length
      ? `${out.settled} trades found in ${hashes.length} transactions, each with both signed orders`
      : 'nobody traded in this market',
  );
  const mine = (i.receipts ?? []).filter((r) => r.roundId === info.roundId),
    no: string[] = [];
  for (const r of mine) {
    const at = `your order at entry ${r.entry}`;
    if (r.network !== info.networkId || r.contract !== info.contract || !receiptOk(info.receiptKey, r))
      no.push(`${at}: the receipt is not signed by this server`);
    else if (rec.hashes[r.entry - 1] !== r.entryHash)
      no.push(`${at}: the record does not hold what the receipt promised`);
    else if (accepted.get(r.entry) !== r.orderHash) no.push(`${at}: another order stands in its place`);
    else if (r.fills.some((x) => !(atEntry.get(r.entry) ?? []).includes(x)))
      no.push(`${at}: a promised trade is missing`);
  }
  if (mine.length)
    step('Your receipts fit the record', no, `${mine.length} of ${mine.length} receipts of this device fit`);
  out.ok = steps.every((x) => x.ok);
  return out;
}
