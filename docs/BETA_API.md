# Nostrax beta: connecting the web page

Testnet only, test dollars only. Web address of the server: `https://beta-app-production-cf44cd55.up.railway.app` (the page is served from the same address, so `BASE` can be empty).
Every market has two sides, always called `YES` and `NO` here. Their names ("BTC" and "SOL", "Up" and "Down", two teams) are in `/api/config`, `markets[].names`.
Everything the page needs is in `web/client/nostrax.ts` (needs `@noble/ed25519` 3.3.0 and `@noble/hashes` 2.5.1).

## 1. Connect

```tsx
import { usePrivy } from '@privy-io/react-auth';
import { useCreateWallet, useSignRawHash } from '@privy-io/react-auth/extended-chains';
import { Nostrax, quoteBuy, quoteSell } from './nostrax';

const { user, getAccessToken } = usePrivy();
const { createWallet } = useCreateWallet();
const { signRawHash } = useSignRawHash();

const api = new Nostrax('', async () => (user ? await getAccessToken() : null));
await api.init();                                                   // settings, fees, rules, Privy App ID

// after login: find or create the user's Stellar wallet
const { wallet } = await createWallet({ chainType: 'stellar' });
const w = { address: wallet.address, signHash: async (hash) => (await signRawHash({ address: wallet.address, chainType: 'stellar', hash })).signature };
```

## 2. Sign up (once)

1. `GET /api/me`: `username: null` means a new user. Check a name with `GET /api/username?name=...`, save it with `POST /api/username {username}`. Rename later with `{username, change: true}`: once per 24 hours (`RENAMED_TODAY`).
2. `await api.onboard(w, user.id, step => ...)`. Steps shown to the user: `LINK`, `FUND` (account opened, 1,000 test dollars), `DEPOSIT`, `DONE`. Safe to repeat after an interruption.

Returning users: `await api.unlock(w)` before the first order. The trading key stays in the browser; it can trade but cannot withdraw. `api.lock()` on log-out.

## 3. Live data

`api.stream((event, data) => ...)`

| Event | Content |
|---|---|
| `price` (2 per second) | `at`, `markets.{key}`: `roundId`, `prices.YES/NO`, `returns.YES/NO` (0.0012 = +0.12%), `live` (false: show "prices delayed") |
| `book` | `roundId`, `bids`, `asks` (price of the `YES` side; the `NO` side is 1 - price), `chance.YES`, `chance.NO` |
| `round`, `result` | a new round opened, a round was decided: reload `/api/rounds` |
| `markets` | a sports or politics market was added or finished: reload `/api/config` |
| `trade` | public trades |
| `order`, `fill` | only the logged-in user's own; `SETTLED` = final on Stellar |
| `connected`, `disconnected` | connection state |

| Address | Content |
|---|---|
| `GET /api/market?market={key}` | without `market`: the first one. Rounds: current and next two rounds with book, chart of the current round, volume, last trades |
| `GET /api/rounds/{id}/chart` | chart of any round, one point every 2 s: `t`, `YES`, `NO` (returns), `chance` (of the `YES` side, 0..1 or null). The line is the expected final average as known so far (an estimate while the round runs); a finished round ends at the official result of the oracle. Missing odds of old rounds come from the real trades; `null` = nobody had traded yet |
| `GET /api/market?market={key}` for sports and politics | one entry in `rounds`; `event.open` (new trades possible), `event.winner` once it is paid; no prices. NBA after the start: `event.game` (`live`, `finished`, `period`, `score` in the order of the two sides; null = not known; for display only, it decides nothing) and `event.payoutFromS` (earliest time of the payout). In `/api/config` a started game has `playing` until it is paid out and `recent` for a day. `event.startsS` = start of the game; `event.inGame` true = trading goes on during the game (`endS` is then only the latest possible end; it closes when the game is over); `event.holdMs` = how long an order that would trade at once is held right now. Waiting orders are removed when such a game starts; post-only orders and cancels are never held |
| `GET /api/rounds?market={key}&limit=24` | finished rounds: winner, returns, volume |
| `GET /api/rounds/{id}/proof` | the oracle prices of a result and the calculation; `resultTx` in `/api/rounds` is the Stellar transaction in which the contract decided |
| `GET /api/leaderboard?period=day\|week\|all` | rank, username, pnl, rounds, wins, traded |
| `GET /api/me`, `/api/me/trades`, `/api/me/results` | balance, positions (`market`, `shares.YES/NO`, average price `avg.YES/NO`), open orders; trade history; result per round with what was `bought` (shares and average price per side) |
| `GET /api/funds` | dollars in the wallet, what can be withdrawn now, and the waiting withdrawal (`amount`, `readyS`) |
| `POST /api/funds/start {move, amount}` then `POST /api/funds/sign {id, signature}` | `move`: `DEPOSIT`, `WITHDRAW` (announce), `FINISH` (30 s later), `CANCEL`; the wallet signs the returned `hash` (D-103) |
| `GET /api/me/profile?period=day\|week\|month\|all` | portfolio page: join date, profit, biggest win, rounds, traded amount and the profit line of the period |
| `GET /api/bot` | result of the market maker and the platform fees, kept apart |
| `GET /api/config` | settings, `closeLeadS`, `markets`: `key`, `kind` (`rounds` or `event`), `title`, `question`, `names`, `rule` (the official rule), `pair`, for events `group`, `open`, `endS` |

| `GET /api/rounds/{id}/record`, `/record.jsonl` | the public record of a finished market: settings and trades with their transactions; every order entry, each sealed to the one before it. `409 NOT_FINISHED` before the market is paid. Check it: `/check.html?round={id}` or `npx tsx scripts/check-round.ts {address} {id} [receipts.json]` |

An accepted order is answered with `receipt`: `roundId`, `orderHash`, `entry` (its number in the record), `entryHash`, `fills`, `at`, `sig`; signed (ed25519) with `config.receiptKey`, text in `src/check/receipt.ts`.

Amounts are decimal strings in dollars or shares. `status` of a round: `UPCOMING`, `LIVE`, `CLOSING` (last minute, no new orders), `ENDED`.

## 4. Trade

```ts
// 1-Tap $25 on the first side
const q = quoteBuy(book, 'YES', 25);       // { shares, avgPrice, limit, fee, payout } or null = no offers right now
await api.order({ roundId: r.id, endS: r.endS, outcome: 'YES', side: 'BUY', price: q.limit, shares: q.shares });
// sell before the end
const s = quoteSell(book, 'YES', shares);
await api.order({ roundId: r.id, endS: r.endS, outcome: 'YES', side: 'SELL', price: s.limit, shares });
// limit order that waits in the book, and cancelling it
const o = await api.order({ roundId: r.id, endS: r.endS, outcome: 'NO', side: 'BUY', price: 0.45, shares: 20, tif: 'GTC' });
await api.cancel(r.id, o.hash);
```

Answer `status`: `FILLED`, `CANCELLED` (price moved: quote again), `PARTIAL`, `RESTING`. `endS` is until when the signed order is valid: for a market that runs for weeks use a few minutes. A share pays $1 if its side wins, $0.50 on an exact tie. Payout is automatic.
Errors are `ApiError` with `code` and a readable `message`: `INSUFFICIENT_FUNDS`, `SOFT_CLOSE`, `BELOW_MIN_ORDER_VALUE` ($1), `RATE_LIMITED`, `CONGESTED`, `UNAUTHENTICATED`.

## 5. What the page must say

- "Test version. Simulated dollars, no real money."
- The `rule` text of the market from `/api/config`. For sports and politics it says that our server records the result with our key and that it does not come from an oracle. The running numbers are a "Live estimate, Reflector decides": the contract takes the result from the Reflector oracle, so a very close round can end differently from the last estimate.
