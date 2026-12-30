// Live data and actions of the page. Everything shown comes from the Nostrax server; nothing here decides a result.
// The exported "let" values are replaced when news arrives, then every open view is redrawn (see useDemo).
import { useEffect, useReducer, useState } from "react";
import { ApiError, Nostrax, quoteBuy, quoteSell, type Level as ApiLevel } from "./nostrax";
import { auth, onAuth } from "./auth";

/** the two sides of a market; their names are in `market.names` */
export type Coin = "YES" | "NO";
export type Market = { key: string; title: string; question: string; names: [string, string]; rule: string; /** the two coins of a 5-minute market */ pair?: [string, string]; /** sports and politics: one market instead of rounds */ kind?: "rounds" | "event"; group?: "sports" | "politics"; id?: string; /** new trades are possible */ open?: boolean; /** a game that has started and is not paid out yet */ playing?: boolean; /** a game that started within the last day */ recent?: boolean; listed?: boolean; endS?: number };
/** the score of a game, in the order of the two sides */
/** what the server says about a sports or politics market: `inGame` = trades are possible while the game is played, `hold` = how long an order waits right now (ms) */
export type Play = { open: boolean; game: Score | null; payoutFrom: number | null; starts: number | null; inGame: boolean; hold: number };
export type Score = { live: boolean; finished: boolean; period: string | null; score: [number, number] | null };
export type Status = "UPCOMING" | "LIVE" | "CLOSING" | "ENDED";
export type Winner = Coin | "TIE";
export type Point = { time: number; YES: number; NO: number; YESchance: number | null; NOchance: number | null };
export type Round = {
  id: string;
  start: number;
  end: number;
  volume: number;
  winner: Winner | null;
  chart: Point[];
  returns: Record<Coin, number> | null;
  startPrice?: number | null;
  /** the Stellar transaction in which the contract decided the round; none if nobody traded */
  resultTx?: string | null;
  /** sports and politics only: what the server says about trading */
  event?: Play;
};
export type Level = { price: number; shares: number };
export type Order = Level & { coin: Coin; side: string; id: string; roundId: string; market: string; start: number };
export type Trade = { id: string; coin: Coin; side: string; price: number; shares: number; at: number };
export type PastTrade = Trade & { market: string; start: number; total: number; tx: string | null };
export type Held = { id: string; market: string; start: number; YES: number; NO: number; avg: Record<Coin, number | null>; end: number };
export type Result = { id: string; market: string; start: number; profit: number; winner: Winner; coins: { coin: Coin; shares: number; avg: number | null }[] };
export const ranges = ["1D", "1W", "1M", "ALL"] as const;
export type Range = (typeof ranges)[number];
export type Stats = { range: Range; from: number; joined: number; profit: number; best: number; rounds: number; traded: number; line: { time: number; profit: number }[] };
export type Ranking = { rank: number; username: string; profit: number; rounds: number; wins: number; traded: number };
type ApiBook = { bids: ApiLevel[]; asks: ApiLevel[] };

// ---- fixed texts and display settings
export const coins: Coin[] = ["YES", "NO"];
export const duration = "5m",
  lengthLabel = "5 min",
  tap = "1-Tap";
export const presets = [5, 25, 100],
  initialAmount = 10,
  initialLimit = 50;
export const modes = [tap, "Market", "Limit"],
  sides = ["Buy", "Sell"];
export const disclaimer = "Test version. Simulated dollars, no real money.";
export const steps = ["Create account", "Add $1,000 test money", "Ready"];
export const closingMessage = "Trading closed for the last minute.";
export const feeLabel = "Max 1¢ per share";
export const usernameHint = "3 to 20 letters, numbers or _";
export const periods = ["Today", "This week", "All time"];
const periodKeys: Record<string, string> = { Today: "day", "This week": "week", "All time": "all" };
export const money = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD" });
/** `n` is a fraction: 0.0012 = 0.12%. Three decimals, because 5-minute differences are small. */
export const pct = (n: number) => (n > 0 ? "+" : "") + (n * 100).toFixed(3) + "%";
export const cents = (n: number) => (Math.round(n * 1000) / 10).toString() + "¢";
export const count = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 2 });
export const time = (ms: number) => new Date(ms).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
export const stamp = (r: { start: number; end: number }) => time(r.start) + " – " + time(r.end);
export function ago(at: number) {
  const s = Math.max(0, Math.round((serverNow() - at) / 1000));
  return s < 5 ? "Just now" : s < 60 ? s + "s ago" : s < 3600 ? Math.floor(s / 60) + "m ago" : time(at);
}

// ---- markets
/** shown until the server has sent its list */
export let markets: Market[] = [
  { key: "btc-sol", title: "BTC vs SOL", question: "Will BTC outperform Solana?", names: ["BTC", "SOL"], pair: ["BTC", "SOL"], rule: "" },
  { key: "btc", title: "BTC Up or Down", question: "Will Bitcoin be higher at the end of the round?", names: ["Up", "Down"], pair: ["BTC", "USD"], rule: "" },
  { key: "eth", title: "ETH Up or Down", question: "Will Ethereum be higher at the end of the round?", names: ["Up", "Down"], pair: ["ETH", "USD"], rule: "" },
];
const pathNow = () => location.pathname.replace(/(.)\/+$/, "$1");
export const pathOf = (key: string) => "/" + key;
export let market: Market = markets.find((m) => pathOf(m.key) === pathNow()) ?? markets[0]!;
/** the markets of the menu, with the games being played; finished games are only kept for the names in the portfolio and on the NBA page */
export const menu = () => markets.filter((m) => !isEvent(m) || m.open || m.playing || m.key === market.key);
/** the games of the last day, newest first */
export const recentGames = () => markets.filter((m) => m.recent).sort((a, b) => (b.endS ?? 0) - (a.endS ?? 0));
const marketOf = (key: string) => markets.find((m) => m.key === key) ?? market;
export const titleOf = (key: string) => marketOf(key).title;
export const isEvent = (m = market) => m.kind === "event";
/** the coins of a 5-minute market; nothing for sports and politics */
export const pair = (m = market): string[] => m.pair ?? [];
export const updown = (m = market) => pair(m)[1] === "USD";
/** the side is named like an answer ("Up", "Yes"), not like a contestant who wins */
const answer = (m: Market) => updown(m) || m.names[0] === "Yes";
export const name = (c: Coin, key = market.key) => marketOf(key).names[c === "YES" ? 0 : 1];
/** "BTC wins", or just "Up" */
export const outcome = (c: Coin, key = market.key) => name(c, key) + (answer(marketOf(key)) ? "" : " wins");
export const won = (w: Winner, key = market.key) => (w === "TIE" ? "Tie" : name(w, key) + (answer(marketOf(key)) ? "" : " won"));
const pictures: Record<string, string> = { BTC: "/BTC.png", ETH: "/ETH.svg", SOL: "/SOL.png" };
/** the coins a market is about */
export const icons = (m = market) => (isEvent(m) ? ["/454.png"] : pair(m).filter((x) => x !== "USD").map((x) => pictures[x] ?? "/454.png"));
export const icon = (c: Coin, key = market.key) => pictures[pair(marketOf(key))[c === "YES" || updown(marketOf(key)) ? 0 : 1] ?? ""] ?? "/454.png";

// ---- live values
const api = new Nostrax("", () => auth.token());
const span = 300_000;
let offset = 0;
const serverNow = () => Date.now() + offset;
let closeLead = 30_000;
export let appId: string | null = null;
export let contract = "";
export let live: Record<Coin, { price: number | null; chance: number | null }> & { delayed: boolean } = {
  YES: { price: null, chance: null },
  NO: { price: null, chance: null },
  delayed: true,
};
const nothing = (start: number): Round => ({
  id: "",
  start,
  end: start + span,
  volume: 0,
  winner: null,
  chart: [],
  returns: null,
});
export let current: Round = nothing(Math.floor(Date.now() / span) * span);
export let tabs: Round[] = [current];
export let future: Round[] = [];
export let past: Round[] = [];
export let trades: Trade[] = [];
let raw: ApiBook | null = null;
/** newest offers of every running round, for the portfolio */
const books = new Map<string, ApiBook>();
export let book: Record<Coin, { bids: Level[]; asks: Level[] }> = {
  YES: { bids: [], asks: [] },
  NO: { bids: [], asks: [] },
};
export let maintenance = "";
export let leaderboard: Record<string, Ranking[] | undefined> = {};
export let minRounds = 10;
export type Profile = {
  username: string;
  balance: number;
  positions: Record<Coin, number>;
  held: Held[];
  stats: Stats | null;
  openOrders: Order[];
  history: PastTrade[];
  results: Result[];
};
const emptyProfile: Profile = {
  username: "",
  balance: 0,
  positions: { YES: 0, NO: 0 },
  held: [],
  stats: null,
  openOrders: [],
  history: [],
  results: [],
};
let profile = emptyProfile;
type Account = "unknown" | "none" | "name" | "setup" | "ready";
/** how far the logged-in user is */
let account: Account = "unknown";
let walletAddress: string | null = null;
let note = "";

const views = new Set<() => void>();
const redraw = () => views.forEach((f) => f());

// ---- reading the server
const n = (x: unknown) => Number(x ?? 0) || 0;
const flip = (l: ApiLevel[]): Level[] => l.map((x) => ({ price: 1 - x.price, shares: n(x.shares) }));
const plain = (l: ApiLevel[]): Level[] => l.map((x) => ({ price: x.price, shares: n(x.shares) }));
let bookAt = 0,
  retry: ReturnType<typeof setTimeout> | undefined;
/** The market maker replaces its prices many times a minute: a side that is empty for a moment is not shown as "no offers". */
function setBook(b: (ApiBook & { chance?: Record<Coin, number> | null }) | null, fresh = false) {
  clearTimeout(retry);
  const full = !!b?.bids.length && !!b.asks.length;
  if (!full && !fresh && raw && Date.now() - bookAt < 1500) {
    retry = setTimeout(() => {
      setBook(b, true);
      redraw();
    }, 1500);
    return;
  }
  bookAt = Date.now();
  raw = b;
  const bids = b?.bids ?? [],
    asks = b?.asks ?? [];
  book = { YES: { bids: plain(bids), asks: plain(asks) }, NO: { bids: flip(asks), asks: flip(bids) } };
  if (b?.chance)
    live = {
      ...live,
      YES: { ...live.YES, chance: b.chance.YES },
      NO: { ...live.NO, chance: b.chance.NO },
    };
}
const percent = (v: number | null) => (v === null ? null : v * 100);
type ApiPoint = { t: number; YES: number; NO: number; chance: number | null };
const points = (l: ApiPoint[]): Point[] =>
  l.map((p) => ({
    time: p.t * 1000,
    YES: p.YES,
    NO: p.NO,
    YESchance: p.chance == null ? null : p.chance * 100,
    NOchance: p.chance == null ? null : 100 - p.chance * 100,
  }));
type ApiPrice = { roundId: string; prices: Record<Coin, number | null>; live: boolean; returns: Record<Coin, number> | null };
function setPrice(at: number, p: ApiPrice) {
  offset = at - Date.now();
  live = {
    YES: { ...live.YES, price: p.prices.YES },
    NO: { ...live.NO, price: p.prices.NO },
    delayed: !p.live,
  };
  if (p.roundId !== current.id) return;
  current.returns = p.returns;
  const last = current.chart.at(-1);
  if (p.returns && (!last || at - last.time >= 2000))
    current.chart = [
      ...current.chart,
      { time: at, YES: p.returns.YES, NO: p.returns.NO, YESchance: percent(live.YES.chance), NOchance: percent(live.NO.chance) },
    ];
}
type ApiEvent = { open: boolean; winner: Winner | null; game?: Score | null; payoutFromS?: number; startsS?: number; inGame?: boolean; holdMs?: number };
const gameOf = (e: ApiEvent): Play => ({ open: e.open, game: e.game ?? null, payoutFrom: e.payoutFromS ? e.payoutFromS * 1000 : null, starts: e.startsS ? e.startsS * 1000 : null, inGame: !!e.inGame, hold: e.holdMs ?? 0 });
/** the game has begun */
export const started = (r: { end: number } & Partial<Play>) => serverNow() >= (r.starts ?? r.end);
async function loadMarket() {
  const key = market.key,
    m = await api.get("/api/market?market=" + key);
  if (key !== market.key) return; // another market was opened meanwhile
  offset = m.now - Date.now();
  const list: Round[] = m.rounds.map((r: { id: string; startS: number; endS: number; startPrices: Record<Coin, number> | null }) => ({
    ...nothing(r.startS * 1000),
    end: r.endS * 1000,
    id: r.id,
    ...(m.event ? { event: gameOf(m.event), winner: m.event.winner } : {}),
    startPrice: r.startPrices?.YES ?? null,
  }));
  const fresh = list[0]!.id !== current.id;
  list[0]!.volume = n(m.volume);
  list[0]!.chart = points(m.chart);
  current = list[0]!;
  tabs = list;
  future = list.slice(1);
  setBook(m.rounds[0].book, fresh);
  setPrice(m.now, m.price);
  trades = m.trades
    .filter((t: { roundId: string }) => t.roundId === current.id)
    .slice(0, 8)
    .map(trade);
}
// ---- the cards of the home page
export type Card = Play & { id: string; start: number; end: number; winner: Winner | null; volume: number; ask: Record<Coin, number | null>; chance: Record<Coin, number | null>; returns: Record<Coin, number> | null; startPrice: number | null; chart: Point[] };
const cards = new Map<string, Card>();
type CardBook = ApiBook & { chance?: Record<Coin, number> | null };
const asksOf = (b: CardBook | null) => ({ YES: b?.asks[0]?.price ?? null, NO: b?.bids[0] ? 1 - b.bids[0].price : null });
async function loadCard(key: string) {
  const m = await api.get("/api/market?market=" + key),
    r = m.rounds[0];
  offset = m.now - Date.now();
  cards.set(key, {
    id: r.id,
    start: r.startS * 1000,
    end: r.endS * 1000,
    ...(m.event ? gameOf(m.event) : { open: true, game: null, payoutFrom: null, starts: null, inGame: false, hold: 0 }),
    winner: m.event?.winner ?? null,
    volume: n(m.volume),
    ask: asksOf(r.book),
    chance: r.book?.chance ?? { YES: null, NO: null },
    returns: m.price.roundId === r.id ? m.price.returns : null,
    startPrice: r.startPrices?.YES ?? null,
    chart: points(m.chart),
  });
}
/** one market that does not answer must not empty the others */
const loadCards = () => Promise.allSettled([...new Set([...menu(), ...(pageNow() === "NBA" ? recentGames() : [])])].map((m) => loadCard(m.key)));
const cardsSoon = soon(loadCards, 150);
/** every page that shows prices of several markets */
const isHome = () => !["Portfolio", "Leaderboard"].includes(pageNow());
/** "4:22", "9h 12m" or "110d" */
export const countdown = (s: number) =>
  s >= 2 * 86_400 ? Math.floor(s / 86_400) + "d" : s >= 3600 ? Math.floor(s / 3600) + "h " + Math.floor((s % 3600) / 60) + "m" : Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
/** the two teams of a game as the title names them: "Magic vs. Hornets" */
export const teamNames = (m: Market): [string, string] => {
  const t = m.title.split(/ vs\.? /i);
  return t.length === 2 ? [t[0]!, t[1]!] : m.names;
};
const periodNames: Record<string, string> = { HT: "Halftime", HALFTIME: "Halftime", VFT: "Final", FT: "Final" };
/** where a game stands after its start; `r` is a card or the shown market */
export function gameState(r: Play & { end: number; volume: number; winner: Winner | null }) {
  const g = r.game,
    over = !!r.winner || !!g?.finished,
    waiting = !over && !g?.live && !g?.score,
    p = g?.period?.toUpperCase() ?? "";
  return {
    score: g?.score ?? null,
    live: !over && !waiting,
    label: over ? "Final" : waiting ? (started(r) ? "Started" : "Starting") : "Live" + (p ? " · " + (periodNames[p] ?? g!.period) : ""),
    note: r.winner ? "Paid out" : r.open ? "Trading is open" : over && !r.volume ? "Nobody traded this game" : r.payoutFrom && r.volume ? (serverNow() < r.payoutFrom ? "Pays out after " + time(r.payoutFrom) : over ? "Payout is on its way" : "Pays out after the game") : r.inGame ? "Trading is closed" : "Trading closed at the start",
  };
}
/** what a card shows right now */
export function cardOf(m: Market) {
  const c = cards.get(m.key);
  if (!c) return null;
  const left = Math.max(0, Math.ceil(((c.starts ?? c.end) - serverNow()) / 1000)),
    closing = isEvent(m) ? !c.open : left * 1000 <= closeLead,
    d = c.returns ? c.returns.YES - c.returns.NO : null;
  return {
    ...c,
    closing,
    clock: countdown(left),
    leader: d === null ? "" : !d ? "Tied" : updown(m) ? (d > 0 ? "Currently up" : "Currently down") : name(d > 0 ? "YES" : "NO", m.key) + " leading",
  };
}
// ---- bookmarks, kept in this browser only
const read = <T,>(k: string, or: T): T => {
  try {
    return JSON.parse(localStorage.getItem(k) ?? "") as T;
  } catch {
    return or;
  }
};
const write = (k: string, v: unknown) => {
  try {
    localStorage.setItem(k, JSON.stringify(v));
  } catch {
    /* private window: kept until the page is closed */
  }
};
let saved = read<string[]>("nostraxSaved", []);
export const isSaved = (key: string) => saved.includes(key);
export function toggleSaved(key: string) {
  saved = isSaved(key) ? saved.filter((k) => k !== key) : [...saved, key];
  write("nostraxSaved", saved);
  redraw();
}
let taps = read<number[]>("nostraxTaps", []);
/** the three amounts of 1-Tap */
export const tapAmounts = () => (taps.length === 3 && taps.every((v) => Number.isInteger(v) && v >= 2) ? taps : presets);
export function setTaps(v: number[]) {
  taps = v;
  write("nostraxTaps", v);
  redraw();
}
let tradeNo = 0;
const trade = (t: { outcome: Coin; side?: string; price: number; qty: string; at: number }): Trade => ({
  id: "t" + tradeNo++,
  coin: t.outcome,
  side: t.side === "SELL" ? "Sell" : "Buy",
  price: t.price,
  shares: n(t.qty),
  at: t.at,
});
async function loadPast() {
  if (isEvent()) return;
  const old = new Map(past.map((r) => [r.id, r])),
    key = market.key;
  const { rounds } = await api.get("/api/rounds?limit=24&market=" + key);
  if (key !== market.key) return;
  past = rounds
    .map((r: { id: string; startS: number; volume: string; winner: Winner | null; returns: Record<Coin, number>; resultTx: string | null }) => ({
      ...nothing(r.startS * 1000),
      id: r.id,
      volume: n(r.volume),
      winner: r.winner,
      returns: r.returns,
      resultTx: r.resultTx,
      chart: old.get(r.id)?.chart ?? [],
    }))
    .reverse();
}
/** rounds whose chart was asked for and answered */
const asked = new Set<string>();
export const loadingChart = (r: Round) => !r.chart.length && !asked.has(r.id);
async function loadChart(r: Round) {
  if (r.chart.length || !r.id) return;
  try {
    r.chart = points((await api.get(`/api/rounds/${r.id}/chart`)).chart);
  } finally {
    asked.add(r.id);
  }
}
async function loadMe() {
  if (!auth.userId) return;
  const { me } = await api.get("/api/me");
  walletAddress = me.address;
  account = !me.username ? "name" : me.ready ? "ready" : "setup";
  const positions = (me.positions ?? []) as { roundId: string; market: string; startS: number; endS: number; shares: Record<Coin, string>; avg: Record<Coin, number | null> }[];
  const mine = positions.find((p) => p.roundId === current.id);
  profile = {
    ...profile,
    username: me.username ?? "",
    balance: n(me.balance?.available),
    positions: { YES: n(mine?.shares.YES), NO: n(mine?.shares.NO) },
    held: positions.map((p) => ({
      id: p.roundId,
      market: p.market,
      start: p.startS * 1000,
      end: p.endS * 1000,
      YES: n(p.shares.YES),
      NO: n(p.shares.NO),
      avg: p.avg,
    })),
    openOrders: (me.orders ?? []).map(
      (o: { hash: string; roundId: string; market: string; startS: number; outcome: Coin; side: string; price: number; remaining: string }) => ({
        id: o.hash,
        roundId: o.roundId,
        market: o.market,
        start: o.startS * 1000,
        coin: o.outcome,
        side: o.side === "SELL" ? "Sell" : "Buy",
        price: o.price,
        shares: n(o.remaining),
      }),
    ),
  };
}
async function loadHistory() {
  if (account !== "ready") return;
  const [t, r] = await Promise.all([api.get("/api/me/trades?limit=100"), api.get("/api/me/results?limit=100")]);
  profile = {
    ...profile,
    history: t.rows.map(
      (x: { fillId: string; market: string; outcome: Coin; side: string; shares: string; cash: string; fee: string; at: number; startS: number; state: string; tx: string | null }) => {
        const shares = n(x.shares),
          buy = x.side === "BUY";
        return {
          id: x.fillId,
          market: x.market,
          coin: x.outcome,
          side: buy ? "Buy" : "Sell",
          shares,
          price: shares ? (Math.abs(n(x.cash)) + (buy ? -n(x.fee) : n(x.fee))) / shares : 0,
          at: x.at,
          start: x.startS * 1000,
          total: Math.abs(n(x.cash)),
          tx: x.state === "SETTLED" ? x.tx : null,
        };
      },
    ),
    results: r.rows.map(
      (x: { roundId: string; market: string; startS: number; pnl: string; winner: Winner; bought: Record<Coin, { shares: string; avg: number | null }> }) => ({
        id: x.roundId,
        market: x.market,
        start: x.startS * 1000,
        profit: n(x.pnl),
        winner: x.winner,
        coins: coins
          .map((coin) => ({ coin, shares: n(x.bought[coin].shares), avg: x.bought[coin].avg }))
          .filter((c) => c.shares > 0),
      }),
    ),
  };
}
const rangeKeys: Record<Range, string> = { "1D": "day", "1W": "week", "1M": "month", ALL: "all" };
let statsWanted: Range = "1D";
export async function loadStats(range: Range) {
  statsWanted = range;
  const r = await api.get("/api/me/profile?period=" + rangeKeys[range]);
  if (range !== statsWanted) return;
  const stats: Stats = {
    range,
    from: r.fromS * 1000,
    joined: r.joinedAt,
    profit: n(r.pnl),
    best: n(r.biggestWin),
    rounds: r.rounds,
    traded: n(r.traded),
    line: r.line.map((p: { t: number; pnl: string }) => ({ time: p.t * 1000, profit: n(p.pnl) })),
  };
  profile = { ...profile, stats };
  redraw();
}
/** Shares of unfinished rounds, valued at what they could be sold for now. A round that has ended waits for its result and has no price. */
export function openPositions() {
  return profile.held.flatMap((h) =>
    coins
      .filter((c) => h[c] > 0)
      .map((coin) => {
        const m = marketOf(h.market),
          running = serverNow() < h.end && (!isEvent(m) || !!m.open),
          best = h.id === current.id ? raw : books.get(h.id),
          price = running ? (quoteSell(best ?? null, coin, 1)?.best ?? null) : null;
        return { id: h.id + coin, market: h.market, coin, start: h.start, shares: h[coin], avg: h.avg[coin], running, price, value: price === null ? null : price * h[coin] };
      }),
  );
}
export const nowMs = () => serverNow();
export const address = () => walletAddress ?? "";
/** Time today, with the day for anything older. */
/** "Jan 2, 7:30 PM" */
export const day = (ms: number) => new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric" }) + ", " + time(ms);
export const eventNote = "The result is recorded on Stellar by our server. It is not decided by an oracle.";
export const when = (ms: number) =>
  (new Date(ms).toDateString() === new Date(serverNow()).toDateString() ? "" : new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric" }) + ", ") + time(ms);
export const month = (ms: number) => new Date(ms).toLocaleDateString("en-US", { month: "short", year: "numeric" });
export async function loadBoard(period: string) {
  const r = await api.get("/api/leaderboard?period=" + periodKeys[period]);
  minRounds = r.minRounds;
  leaderboard = {
    ...leaderboard,
    [period]: r.rows.map(
      (x: { username: string; pnl: string; rounds: number; wins: number; traded: string }, i: number) => ({
        rank: i + 1,
        username: x.username,
        profit: n(x.pnl),
        rounds: x.rounds,
        wins: x.wins,
        traded: n(x.traded),
      }),
    ),
  };
  redraw();
}

// ---- keeping everything fresh
const quiet = (f: () => Promise<unknown>) => () =>
  void f()
    .then(redraw)
    .catch(() => {});
function soon(f: () => Promise<unknown>, ms: number) {
  let t: ReturnType<typeof setTimeout> | undefined;
  return () => {
    t ??= setTimeout(() => {
      t = undefined;
      quiet(f)();
    }, ms);
  };
}
const meSoon = soon(loadMe, 250),
  historySoon = soon(loadHistory, 600),
  marketSoon = soon(loadMarket, 100),
  pastSoon = soon(loadPast, 300);
let lost: ReturnType<typeof setTimeout> | undefined;
const pausedText = "Short update in progress. Trading resumes shortly. Your balance is safe.";
async function finished(roundId: string) {
  await Promise.all([loadPast(), isEvent() ? loadMarket() : null]);
  if (account !== "ready") return;
  await Promise.all([loadMe(), loadHistory()]);
  const own = profile.results.find((x) => x.id === roundId);
  if (own)
    note = `${titleOf(own.market)}${isEvent(marketOf(own.market)) ? "" : `, ${time(own.start)} round`}: ${won(own.winner, own.market)}. Your result: ${own.profit >= 0 ? "+" : ""}${money(own.profit)}`;
}
function listen() {
  api.stream((event, data) => {
    if (event === "connected") {
      clearTimeout(lost);
      lost = undefined;
      maintenance = "";
      marketSoon();
      pastSoon();
      meSoon();
      if (isHome()) cardsSoon();
    } else if (event === "disconnected") lost ??= setTimeout(() => ((maintenance = pausedText), redraw()), 4000);
    else if (event === "price") {
      const p = data.markets[market.key];
      if (p) setPrice(data.at, p);
      for (const [key, c] of cards) {
        const q = data.markets[key] as ApiPrice | undefined;
        if (!q || q.roundId !== c.id) continue;
        c.returns = q.returns;
        const last = c.chart.at(-1);
        if (q.returns && (!last || data.at - last.time >= 2000))
          c.chart = [...c.chart, { time: data.at, YES: q.returns.YES, NO: q.returns.NO, YESchance: percent(c.chance.YES), NOchance: percent(c.chance.NO) }];
      }
    }
    else if (event === "book") {
      if (!data) return;
      books.set(data.roundId, data);
      if (books.size > 60) books.delete(books.keys().next().value!);
      if (data.roundId === current.id) setBook(data);
      for (const c of cards.values())
        if (c.id === data.roundId) {
          const a = asksOf(data); // a side that is empty for a moment keeps its price until the next full load
          c.ask = { YES: a.YES ?? c.ask.YES, NO: a.NO ?? c.ask.NO };
          if (data.chance) c.chance = data.chance;
        }
    } else if (event === "round") {
      if (data.market === market.key) marketSoon();
      if (isHome()) cardsSoon();
    } else if (event === "markets")
      void loadMarkets().then(() => {
        if (pageNow() === "NBA") showGame();
        if (isHome()) cardsSoon();
        redraw();
      }, () => {});
    else if (event === "result") void finished(data.roundId).then(redraw, () => {});
    else if (event === "trade") {
      for (const c of cards.values()) if (c.id === data.roundId) c.volume += data.price * n(data.qty);
      if (data.roundId === current.id) {
        trades = [trade(data), ...trades].slice(0, 8);
        current.volume += data.price * n(data.qty);
      }
    } else if (event === "order") meSoon();
    else if (event === "fill") {
      meSoon();
      historySoon();
    }
    redraw();
  });
}
async function loadMarkets() {
  const c = await api.get("/api/config");
  markets = c.markets as Market[];
  market = marketOf(market.key);
  return c;
}
let begun = false;
export function begin() {
  if (begun) return;
  begun = true;
  const settings = async () => {
    try {
      const c = await api.init();
      appId = c.privyAppId;
      contract = c.contract;
      markets = c.markets as Market[];
      market = marketOf(market.key);
      const wanted = pageNow() === "Market" && markets.find((m) => pathOf(m.key) === pathNow());
      if (pageNow() === "NBA") showGame();
      if (wanted) show(wanted); // a sports or politics address is only known now
      closeLead = c.closeLeadS * 1000;
      if (isHome()) cardsSoon();
      redraw();
    } catch {
      maintenance = pausedText;
      redraw();
      setTimeout(settings, 3000);
    }
  };
  void settings();
  listen();
  setInterval(() => {
    if (!isEvent() && serverNow() >= current.end) marketSoon();
    if (isHome() && menu().some((m) => !isEvent(m) && serverNow() >= (cards.get(m.key)?.end ?? Infinity))) cardsSoon();
  }, 1000);
  setInterval(() => {
    marketSoon();
    if (markets.some((m) => m.playing)) quiet(loadMarkets)();
    if (isHome()) cardsSoon();
  }, 15_000);
  let seen: string | null = null;
  onAuth(() => {
    if (auth.userId === seen) return redraw();
    seen = auth.userId;
    if (!seen) {
      api.lock();
      account = "none";
      profile = emptyProfile;
    } else
      void loadMe()
        .then(async () => {
          await loadHistory();
          redraw();
          if (account === "ready") await unlock();
        })
        .catch(() => {});
    listen();
    redraw();
  });
}

// ---- actions
async function unlock() {
  if (!api.key) await api.unlock(await auth.wallet(walletAddress));
}
const first = (
    "Swift Bright Lucky Bold Calm Clever Golden Silver Rapid Brave Sunny Cosmic Lunar Solar Quiet Mighty Amber Arctic Azure Breezy Bronze Coral Crimson Crystal " +
    "Daring Dusty Electric Emerald Epic Fearless Frosty Gentle Happy Hidden Humble Icy Indigo Ivory Jade Jolly Keen Lively Loyal Magic Mellow Misty Neon Nimble " +
    "Noble Polar Proud Royal Ruby Rustic Sharp Shiny Smooth Snowy Steady Stormy Velvet Vivid Wild Witty"
  ).split(" "),
  second = (
    "Falcon Tiger Otter Panda Comet Rocket Wolf Eagle Dolphin Lynx Fox Koala Raven Bison Shark Heron Badger Beaver Canyon Cheetah Cobra Condor Coyote Crane " +
    "Dragon Ember Finch Forest Gecko Glacier Hawk Hornet Jaguar Lemur Leopard Lion Mammoth Meteor Moose Nebula Ocean Orca Owl Panther Parrot Pelican Penguin Phoenix " +
    "Planet Puma Rabbit Rhino River Robin Salmon Sparrow Squid Stallion Summit Thunder Turtle Viper Walrus Zebra"
  ).split(" ");
const pick = (n: number) => crypto.getRandomValues(new Uint32Array(1))[0]! % n;
/** A free name to start with, never made from the email. The user can replace it. */
export async function suggestName(): Promise<string> {
  let name = "";
  for (let i = 0; i < 8; i++) {
    // two words; a third one when several were taken
    do name = (i > 3 ? first[pick(first.length)]! : "") + first[pick(first.length)]! + second[pick(second.length)]!;
    while (name.length > 20);
    try {
      await validate(name);
      return name;
    } catch {
      /* taken: try the next one */
    }
  }
  return name;
}
export async function validate(name: string) {
  if (!/^[A-Za-z0-9_]{3,20}$/.test(name)) throw Error(usernameHint);
  const r = await api.get("/api/username?name=" + encodeURIComponent(name));
  if (r.problem) throw Error(r.problem);
  if (!r.free) throw Error("Name taken. Try another username.");
}
const texts: Record<string, string> = {
  NAME_TAKEN: "Name taken. Try another username.",
  INSUFFICIENT_FUNDS: "Not enough balance.",
  SOFT_CLOSE: closingMessage,
  BELOW_MIN_ORDER_VALUE: "The minimum order is $1.",
  RATE_LIMITED: "Too many requests. Please wait a moment.",
  CONGESTED: "Very busy right now. Please try again in a moment.",
  HALTED: pausedText,
  UNAUTHENTICATED: "Please log in again.",
  BAD_ANSWER: pausedText,
};
function readable(e: unknown) {
  if (e instanceof ApiError) return texts[e.code] ?? e.message;
  if (e instanceof TypeError) return "No connection. Please check your internet and try again.";
  return e instanceof Error ? e.message : "Unable to complete request. Please try again.";
}
/** Until when the signed order is valid (seconds). An order for a market that runs for weeks must not stay valid that long. */
const validUntil = (forS: number) => (isEvent() ? Math.min(current.end / 1000, Math.floor(serverNow() / 1000) + forS) : current.end / 1000);
/** Sends an order that is filled now or not at all; returns the filled shares. */
async function now(coin: Coin, side: "BUY" | "SELL", price: number, shares: number) {
  await unlock();
  const r = await api.order({ roundId: current.id, endS: validUntil(600), outcome: coin, side, price, shares });
  const filled = shares - n(r.remaining);
  if (filled < 0.005) throw Error("The price just moved. Please try again.");
  return filled;
}
export type Ticket = {
  price: number | undefined;
  shares: number;
  fee: number;
  total: number;
  error: string;
  submit: () => Promise<string>;
};
/** the market a ticket was made for must still be open when it is sent */
export function ticket(coin: Coin, side: string, mode: string, amount: number, limit: number): Ticket {
  const sale = side === "Sell",
    isLimit = mode === "Limit",
    balance = profile.balance,
    ok = Number.isFinite(amount) && amount > 0;
  const feeOf = (p: number, s: number) => 0.02 * Math.min(p, 1 - p) * s;
  if (isLimit) {
    const price = limit / 100,
      total = ok ? price * amount : 0;
    const error = !Number.isInteger(limit) || limit < 1 || limit > 99
      ? "Enter a price from 1 to 99¢."
      : !ok
        ? "Enter an amount."
        : total < 1
          ? "The minimum order is $1."
          : total + amount * 0.01 > balance
            ? "Not enough balance."
            : "";
    return {
      price,
      shares: ok ? amount : 0,
      fee: 0,
      total,
      error,
      submit: async () => {
        await unlock();
        const r = await api.order({ roundId: current.id, endS: validUntil(7 * 86_400), outcome: coin, side: "BUY", price, shares: amount, tif: "GTC" });
        return r.status === "FILLED" ? `Bought ${count(amount)} ${name(coin)} shares.` : "Limit order placed. See Portfolio.";
      },
    };
  }
  if (sale) {
    const q = quoteSell(raw, coin, ok ? amount : 1),
      price = q?.best,
      shares = ok ? amount : 0,
      fee = feeOf(price ?? 0, shares);
    const error = !price
      ? "No offers right now"
      : !ok
        ? "Enter an amount."
        : shares > profile.positions[coin] + 1e-7
          ? "Not enough shares."
          : shares * q!.limit < 1
            ? "The minimum order is $1."
            : "";
    return {
      price,
      shares,
      fee,
      total: shares * (price ?? 0) - fee,
      error,
      submit: async () => `Sold ${count(await now(coin, "SELL", q!.limit, shares))} ${name(coin)} shares.`,
    };
  }
  let q = quoteBuy(raw, coin, ok ? amount : 1);
  // The server keeps the highest possible cost aside: spending the whole balance needs a slightly smaller order.
  const most = q ? q.shares * (q.limit + 0.01) : 0;
  if (q && ok && amount <= balance + 1e-6 && most > balance) q = quoteBuy(raw, coin, amount * (balance / most) * 0.999);
  const total = q && ok ? q.shares * q.avgPrice + q.fee : 0;
  const error = !q
    ? "No offers right now"
    : !ok
      ? "Enter an amount."
      : amount > balance + 1e-6
        ? "Not enough balance."
        : amount < 1.05
          ? "The minimum order is $1.05."
          : "";
  return {
    price: q?.avgPrice,
    shares: q && ok ? q.shares : 0,
    fee: q && ok ? q.fee : 0,
    total,
    error,
    submit: async () => `Bought ${count(await now(coin, "BUY", q!.limit, q!.shares))} ${name(coin)} shares.`,
  };
}

// ---- rounds and clock
export function useDemoClock() {
  const [, tick] = useReducer((x: number) => x + 1, 0);
  useEffect(() => {
    const id = setInterval(tick, 250);
    return () => clearInterval(id);
  }, []);
  const left = Math.max(0, Math.ceil((current.end - serverNow()) / 1000));
  return { clock: countdown(left), left };
}
export function statusOf(r: Round): Status {
  const t = serverNow();
  if (isEvent()) return r.winner ? "ENDED" : r.event && !r.event.open ? "CLOSING" : "LIVE";
  return t < r.start ? "UPCOMING" : t < r.end - closeLead ? "LIVE" : t < r.end ? "CLOSING" : "ENDED";
}
let picked: Round | null = null;
/** The chosen round, or the running one when nothing is chosen. */
export function roundAt(start: number | null): Round {
  if (start === null) return current;
  const r = [current, ...future, ...past].find((x) => x.start === start);
  if (r) picked = r;
  return r ?? (picked?.start === start ? picked : current);
}
export function useChart(r: Round) {
  useEffect(() => {
    if (r !== current && r.start < current.start) quiet(() => loadChart(r))();
  }, [r.id]);
}
export function viewRound(r: Round) {
  const status = statusOf(r),
    closed = status === "ENDED",
    upcoming = status === "UPCOMING";
  const block =
    maintenance ||
    (!current.id
      ? "Loading…"
      : upcoming
        ? "Upcoming round"
        : closed
          ? isEvent() ? "Market finished" : "Round finished"
          : status === "CLOSING"
            ? isEvent() ? "Trading has ended. Waiting for the result." : closingMessage
            : live.delayed
              ? "Prices delayed"
              : "");
  return {
    ...r,
    status,
    closed,
    upcoming,
    block,
    profit: profile.results.find((v) => v.id === r.id)?.profit ?? null,
  };
}
export type View = ReturnType<typeof viewRound>;
export function leader(r: View) {
  if (!r.returns) return blank;
  const d = r.returns.YES - r.returns.NO;
  return !d ? "Tied" : updown() ? (d > 0 ? "Currently up" : "Currently down") : name(d > 0 ? "YES" : "NO") + " leading";
}

export const txLink = (tx: string) => "https://stellar.expert/explorer/testnet/tx/" + tx;
export const estimateNote = "Live estimate, Reflector decides",
  resultNote = "Final prices from Reflector";
export const depth = (coin: Coin, s: number) => ({
  "--depth": (100 * s) / Math.max(1, ...[...book[coin].bids, ...book[coin].asks].map((l) => l.shares)) + "%",
});
export const rows = 4;
export const quote = (c: Coin, s: string) => book[c][s === "Sell" ? "bids" : "asks"][0]?.price;
export const formatted = (v: number) => v.toFixed(2);
export const initialCoin: Coin = "YES",
  firstPeriod = periods[0]!,
  defaultMode = modes[1]!;
export const blank = "—";
export const zero = 0,
  unit = 1,
  maxLimit = 99;
export const readyStep = steps[2]!;

// ---- pages, each with its own address
const pages = { "/": "Markets", "/crypto": "Crypto", "/nba": "NBA", "/politics": "Politics", "/watchlist": "Watchlist", "/portfolio": "Portfolio", "/leaderboard": "Leaderboard" } as const;
export type PageName = (typeof pages)[keyof typeof pages] | "Market";
const homeTitle = document.title;
const pageNow = (): PageName => pages[pathNow() as keyof typeof pages] ?? "Market";
const isAccount = (p: PageName) => p === "Portfolio" || p === "Leaderboard";
/** where the back button of the portfolio and the leaderboard leads */
export let cameFrom: PageName = isAccount(pageNow()) ? "Markets" : pageNow();
/** the NBA page trades the next game on the page itself */
export const game = () => menu().find((m) => m.group === "sports" && m.open && !m.playing);
const showGame = () => {
  const m = game();
  if (m) show(m);
};
/** Makes another market the shown one; everything that belongs to the old one is cleared. */
function show(m: Market) {
  if (m.key === market.key) return;
  market = m;
  current = nothing(Math.floor(serverNow() / span) * span);
  tabs = [current];
  future = [];
  past = [];
  trades = [];
  picked = null;
  profile = { ...profile, positions: { YES: 0, NO: 0 } };
  live = { YES: { price: null, chance: null }, NO: { price: null, chance: null }, delayed: true };
  setBook(null, true);
  redraw();
  quiet(async () => {
    await loadMarket();
    await Promise.all([loadPast(), loadMe()]);
  })();
}

// ---- the page's own state
export function useDemo() {
  const [, draw] = useReducer((v: number) => v + 1, 0);
  const [screen, popup] = useState(""),
    [pending, busy] = useState(""),
    [error, fail] = useState(""),
    [notice, say] = useState(""),
    [step, progress] = useState("");
  useEffect(() => {
    views.add(draw);
    begin();
    return () => void views.delete(draw);
  }, []);
  const [page, turn] = useState<PageName>(pageNow);
  useEffect(() => {
    const back = () => {
      if (pageNow() === "NBA") showGame();
      if (pageNow() === "Market") show(markets.find((m) => pathOf(m.key) === pathNow()) ?? markets[0]!);
      turn(pageNow());
      popup("");
    };
    addEventListener("popstate", back);
    return () => removeEventListener("popstate", back);
  }, []);
  useEffect(() => {
    if (!isAccount(page)) {
      cameFrom = page;
      cardsSoon();
    }
  }, [page]);
  useEffect(() => {
    document.title = page === "Markets" ? homeTitle : page !== "Market" ? page + " · Nostrax" : market.title + (isEvent() ? "" : ", 5 minutes") + " · Nostrax";
    if (page === "Portfolio") quiet(async () => (await loadMe(), await loadHistory()))();
  }, [page, account, market.key]);
  function go(to: PageName, key = market.key) {
    if (pending) return;
    open("");
    const path = to === "Market" ? pathOf(key) : Object.entries(pages).find(([, p]) => p === to)![0];
    if (to === "Market") show(marketOf(key));
    if (to === "NBA") showGame();
    if (path === pathNow()) return;
    history.pushState(null, "", path);
    turn(to);
    scrollTo(0, 0);
  }
  function open(s: string) {
    if (pending) return;
    popup(s);
    fail("");
    say("");
    note = "";
  }
  async function run(label: string, job: () => Promise<void>) {
    if (pending) return;
    fail("");
    say("");
    note = "";
    busy(label);
    try {
      await job();
    } catch (e) {
      fail(readable(e));
    } finally {
      busy("");
      meSoon();
    }
  }
  async function setup() {
    progress("");
    popup("Account setup");
    await api.onboard(await auth.wallet(walletAddress), auth.userId!, (s) => {
      if (s === "DEPOSIT") progress(steps[0]!);
    });
    await loadMe();
    progress(readyStep);
  }
  const start = () => {
    if (isAccount(page)) go("Markets"); // Google sends the user back to the address where the login began: a page with markets
    return login();
  };
  const login = () =>
    run("Logging in…", async () => {
      await auth.login();
      for (let i = 0; i < 50 && !auth.userId; i++) await new Promise((r) => setTimeout(r, 100));
      if (!auth.userId) throw Error("Login did not work. Please try again.");
      await loadMe();
      if (account === "name") popup("Username");
      else if (account === "setup") {
        busy("Creating account… this takes about 30 seconds.");
        await setup();
      } else await unlock();
    });
  const finish = (name: string) =>
    run("Checking username…", async () => {
      await validate(name);
      await api.post("/api/username", { username: name });
      account = "setup";
      busy("Creating account… this takes about 30 seconds.");
      await setup();
    });
  const rename = (name: string) =>
    run("Saving…", async () => {
      if (!/^[A-Za-z0-9_]{3,20}$/.test(name)) throw Error(usernameHint);
      await api.post("/api/username", { username: name, change: true });
      await loadMe();
      popup("");
      say("Username changed.");
    });
  const again = () => run("Creating account… this takes about 30 seconds.", setup);
  const leave = () =>
    run("Logging out…", async () => {
      await auth.logout();
      popup("");
    });
  const cancel = (o: Order) =>
    run("Canceling…", async () => {
      await unlock();
      await api.cancel(o.roundId, o.id);
      await loadMe();
      say("Order canceled.");
    });
  const submit = (t: Ticket) =>
    run(current.event?.hold ? `Submitting… ${current.event.hold / 1000} seconds during a game` : "Submitting…", async () => {
      if (t.error) throw Error(t.error);
      const done = await t.submit();
      await loadMe().catch(() => {});
      say(done);
    });
  return {
    profile,
    ticketFor: ticket,
    signed: account === "ready",
    checking: account === "unknown",
    page,
    go,
    username: profile.username,
    orders: profile.openOrders,
    screen,
    open,
    pending,
    error,
    notice: notice || note,
    step,
    start,
    finish,
    rename,
    again,
    leave,
    cancel,
    submit,
    clear: () => {
      say("");
      fail("");
      note = "";
    },
  };
}
export type Demo = ReturnType<typeof useDemo>;
export function share() {
  return navigator.clipboard.writeText(location.origin + location.pathname);
}
