# Nostrax: BTC vs SOL, a five-minute prediction market on Stellar

Which coin does better in the next five minutes, Bitcoin or Solana? Pick one, tap $5, $25 or $100, sell whenever you like or wait for the result. The coin with the higher percentage return wins, also when both fall. An exact tie pays 50/50.

**Try it:** https://beta-app-production-cf44cd55.up.railway.app (Stellar **Testnet**, test dollars, no real money)

Log in with an email address or Google. You get a username (a ready-made one, or your own), a Stellar account and 1,000 test dollars in about 30 seconds. There is no wallet to install, no seed phrase and no network fee to pay.

## Who it is for

People who follow crypto prices and want a quick, clear question instead of a trading terminal. Usual prediction markets take days to settle and depend on somebody's judgement. Here a round lasts five minutes, the rule is a formula, and the evidence for every result can be downloaded.

## What makes it different

| | |
|---|---|
| **Relative question** | "Which one does better" works in rising, falling and flat markets. |
| **No last-second price games** | The result uses the average of 60 one-second prices before the start and before the end, not one single price. The chart shows this final minute as it builds up. |
| **Checkable results** | Prices come from Binance and are checked against [Reflector](https://reflector.network) on Stellar. If they disagree, nothing is paid until it is clear. Every result has a proof with all the prices used ("View price proof"). |
| **Real order book** | Buyers and sellers set the price. Orders are matched off-chain in memory and settled on Stellar in batches, usually within seconds. |
| **Shares are always backed** | One BTC share plus one SOL share is always worth exactly $1, and that dollar is held by the contract. |
| **Limited trading key** | Your browser signs orders with a key that can only trade. Withdrawals need the wallet itself and can only go to that same wallet. |
| **Rounds without setup cost** | A series is registered once. Its rounds exist by rule, and nothing is stored on-chain until the first trade. |

## How a round works

1. The next rounds are always open for viewing; the running one is open for trading.
2. You buy "BTC wins" or "SOL wins". A price of 62¢ means the market gives it about a 62% chance. A winning share pays $1.
3. New orders stop 30 seconds before the end.
4. After the end the server collects the prices, checks them against Reflector, stores the proof and sends the result to the contract.
5. Winners are paid into their trading balance automatically.

Fee: 2% × the smaller of price and (1 − price), per share, so never more than 1¢. Only the side that takes an existing offer pays it.

## Architecture

```
Browser (React)                Server (Node.js, one process)                Stellar Testnet (Soroban)
 Privy login + wallet   --->    accounts, order checks                       pm_exchange_v69 contract
 trading key signs orders --->  order book + journal  -- batches of fills -> checks both signatures, moves
 live prices, chart     <---    market-making bot (same rules as users)      shares and dollars
                                results: Binance average + Reflector ------> resolve_rounds, redeem_for
                                Postgres: users, trades, proofs, charts
```

| Folder | Content |
|---|---|
| `contracts/pm_exchange_v69/` | the contract in use, with its tests |
| `src/beta/` | the server: rounds, accounts, bot, web API |
| `src/clob/`, `src/orderentry/` | order book, signed orders, settlement queue |
| `src/oracle/` | price rule and proofs (`battle.ts` is BTC vs SOL) |
| `src/rounds/` | results and automatic payout |
| `web/app/`, `web/client/` | web page and browser client |
| `docs/BETA_API.md`, `docs/DESIGN.md` | API guide; the main design decisions with their reasons |

## Check it on Stellar Testnet

| What | Where |
|---|---|
| Contract | [`CAZ7YBIAGBVAHNYVTDQDOZARC3NWLDFQVJ5YZIP2JTIL32OWVOV57I4I`](https://stellar.expert/explorer/testnet/contract/CAZ7YBIAGBVAHNYVTDQDOZARC3NWLDFQVJ5YZIP2JTIL32OWVOV57I4I) |
| Contract set up | [`d6f7b6e5…`](https://stellar.expert/explorer/testnet/tx/d6f7b6e5f7d11e90d43fd84138af1b63b7ac52585c71bcb4f64a05545d9ec749) |
| Trades settled in one batch | [`bc7cec05…`](https://stellar.expert/explorer/testnet/tx/bc7cec05aaef9b7b2d143ec4b32833b90b3f3071f54c0666c5b09ec2b2d7288c) |
| Result of a round | [`eaf39c95…`](https://stellar.expert/explorer/testnet/tx/eaf39c958298f88ba235e67c3b4c14ef63837456a9eb23a692e9da619328b2ce) |
| Automatic payout | [`84b72b50…`](https://stellar.expert/explorer/testnet/tx/84b72b50312198f05b439e8aa485bd94b7647a7a2292cb01784361781ff76c73) |
| All results | [result account](https://stellar.expert/explorer/testnet/account/GCRC42U4O6FOEKOTJI62ZXFPIGTF2KESYAISANK3YINGRNNVVRQEENLJ), one transaction per traded round |

Live data without logging in: [`/api/rounds`](https://beta-app-production-cf44cd55.up.railway.app/api/rounds), `/api/rounds/{id}/proof`, [`/api/bot`](https://beta-app-production-cf44cd55.up.railway.app/api/bot) (the bot's own result, kept public).

## Run it

Needs Node.js 22+. For the contract: Rust with the `wasm32v1-none` target and the Stellar CLI.

```bash
npm install
npm test                                    # server, order book, price rule (no keys, no database)
cargo test -p pm-exchange-v69 --release     # contract
stellar contract build --package pm-exchange-v69

cd web/app && npm install && npm run dev    # the page on your computer, with live data from the public beta
```

The local page is for looking around; log in on the public address. Database tests: `TEST_DATABASE_URL=postgres://... npm run test:db` (an empty Postgres database; its tables are deleted). Running your own copy of the server needs your own Testnet keys, contract and Privy app: `scripts/beta-setup.ts` creates the Testnet side and `deploy/beta/README.md` lists every setting.

## What is simulated, and what is not

| Real | Simulated or limited |
|---|---|
| Contract, signatures, settlement, results and payouts on Stellar Testnet | The dollars: `TUSDC` is our own test token without value, not Circle's USDC |
| Live Binance prices and Reflector check | Most trading so far comes from our market-making bot and our automated test traders. Test traders and the bot are left out of the leaderboard |
| Email and Google login, a separate Stellar account per user | Network fees are paid by us |

## Known limits

- **You trust the operator for results.** The contract accepts the result from our result key. The proof lets anyone check it afterwards, but the contract does not verify it. If no result arrives within an hour, anyone can cancel the round on-chain, and it pays 50/50.
- **Matching is off-chain on one server.** We cannot trade without your signed order, but we could refuse or delay orders. During an update the beta is offline for about 20 seconds and open limit orders are dropped.
- **No withdraw button yet.** The contract supports withdrawal by the user alone (30-second notice), but the page does not offer it.
- **Not audited.** Testnet only.

## Tests

| Test | Result |
|---|---|
| Server tests | 362 unit and 12 database tests pass |
| Contract tests | 93 of 93 pass |
| Trial with real accounts on Testnet | 29 of 29 checks (`evidence/beta/e2e-live-1.log`) |
| Browser test of the public page | 38 of 38 checks (`evidence/beta/page-test-12-public-rpc.log`); earlier runs with a failure are kept next to it |

## About this repository

Work on Nostrax started on 20 December 2026. We developed in a private repository; this one holds the part that runs the beta, without earlier contract versions, benchmarks and internal notes. The code is the code of the running beta.

## License

[MIT](LICENSE). Not covered: the Figtree font (`web/app/public/Figtree-OFL.txt`, SIL Open Font License) and the coin logos, which belong to their owners.
