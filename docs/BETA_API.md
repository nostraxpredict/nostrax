# Nostrax beta: connecting the web page

Testnet only, test dollars only. Web address of the server: `https://beta-app-production-cf44cd55.up.railway.app` (the page is served from the same address, so `BASE` can be empty).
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
| `price` (2 per second) | `BTC`, `SOL`, `returns.BTC`, `returns.SOL` (0.0012 = +0.12%), `live` (false: show "prices delayed") |
| `book` | `bids`, `asks` (price of "BTC wins"; the SOL side is 1 - price), `chance.BTC`, `chance.SOL` |
| `round`, `result` | a new round opened, a round was decided: reload `/api/rounds` |
| `trade` | public trades |
| `order`, `fill` | only the logged-in user's own; `SETTLED` = final on Stellar |
| `connected`, `disconnected` | connection state |

| Address | Content |
|---|---|
| `GET /api/market` | current and next two rounds with book, chart of the current round, volume, last trades |
| `GET /api/rounds/{id}/chart` | chart of any round, one point every 2 s: `t`, `BTC`, `SOL` (returns), `chance` (BTC wins, 0..1 or null). The line is the expected final average as known so far (an estimate while the round runs); a finished round ends at the official result of the oracle. Missing odds of old rounds come from the real trades; `null` = nobody had traded yet |
| `GET /api/rounds?limit=24` | finished rounds: winner, returns, volume |
| `GET /api/rounds/{id}/proof` | the oracle prices of a result and the calculation; `resultTx` in `/api/rounds` is the Stellar transaction in which the contract decided |
| `GET /api/leaderboard?period=day\|week\|all` | rank, username, pnl, rounds, wins, traded |
| `GET /api/me`, `/api/me/trades`, `/api/me/results` | balance, positions (with average price `avgBTC`/`avgSOL`), open orders; trade history; result per round with what was `bought` (shares and average price per side) |
| `GET /api/me/profile?period=day\|week\|month\|all` | portfolio page: join date, profit, biggest win, rounds, traded amount and the profit line of the period |
| `GET /api/bot` | result of the market maker and the platform fees, kept apart |
| `GET /api/config` | settings, `rule` (the text of the official rule), `closeLeadS` |

Amounts are decimal strings in dollars or shares. `status` of a round: `UPCOMING`, `LIVE`, `CLOSING` (last minute, no new orders), `ENDED`.

## 4. Trade

```ts
// 1-Tap $25 on BTC
const q = quoteBuy(book, 'BTC', 25);       // { shares, avgPrice, limit, fee, payout } or null = no offers right now
await api.order({ roundId: r.id, endS: r.endS, outcome: 'BTC', side: 'BUY', price: q.limit, shares: q.shares });
// sell before the end
const s = quoteSell(book, 'BTC', shares);
await api.order({ roundId: r.id, endS: r.endS, outcome: 'BTC', side: 'SELL', price: s.limit, shares });
// limit order that waits in the book, and cancelling it
const o = await api.order({ roundId: r.id, endS: r.endS, outcome: 'SOL', side: 'BUY', price: 0.45, shares: 20, tif: 'GTC' });
await api.cancel(r.id, o.hash);
```

Answer `status`: `FILLED`, `CANCELLED` (price moved: quote again), `PARTIAL`, `RESTING`. A share pays $1 if its coin wins, $0.50 on an exact tie. Payout is automatic.
Errors are `ApiError` with `code` and a readable `message`: `INSUFFICIENT_FUNDS`, `SOFT_CLOSE`, `BELOW_MIN_ORDER_VALUE` ($1), `RATE_LIMITED`, `CONGESTED`, `UNAUTHENTICATED`.

## 5. What the page must say

- "Test version. Simulated dollars, no real money."
- The `rule` text from `/api/config`. The running numbers are a "Live estimate, Reflector decides": the contract takes the result from the Reflector oracle, so a very close round can end differently from the last estimate.
