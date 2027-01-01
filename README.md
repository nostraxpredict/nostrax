# Nostrax: prediction markets on Stellar

Will Bitcoin be higher in five minutes? Which coin does better, BTC or SOL? Who wins tonight's game? Pick a side, tap an amount, sell whenever you like or wait for the result.

**Try it now:** https://beta-app-production-cf44cd55.up.railway.app (Stellar **Testnet**, test dollars, no real money). Log in with an email address or Google: you get a username, a Stellar account and 1,000 test dollars in about 30 seconds. There is no wallet to install, no seed phrase and no network fee to pay.

**Run it yourself:** `docker compose up`, see [How to run](#how-to-run). No key, no account and no setting is needed.

[![Tests](https://github.com/nostraxpredict/nostrax/actions/workflows/tests.yml/badge.svg)](https://github.com/nostraxpredict/nostrax/actions/workflows/tests.yml)

## What is new here

1. **A market on which coin does better.** BTC vs SOL compares two coins in percent, so the question works in rising, falling and flat markets.
2. **The contract decides, not us.** At the end of a round the contract itself reads the prices of the [Reflector](https://reflector.network) oracle on Stellar and picks the winner. No key of ours can set or change the result of a crypto round, and anyone can trigger the decision.
3. **You can check the exchange itself.** Orders are matched off-chain for speed, so every order gets a receipt signed by our server. After a round its whole record is public, and [/check.html](https://beta-app-production-cf44cd55.up.railway.app/check.html) runs the matching again in your own browser.
4. **Rounds that cost nothing until somebody trades.** A series is registered once; its rounds exist by rule. That makes a new market every five minutes affordable on Stellar.

## Who it is for

People who follow crypto prices and want a quick, clear question instead of a trading terminal. They do not need to know what a wallet or a network fee is: email login, one tap to trade, and the result a few minutes later. Usual prediction markets often take days to settle and depend on somebody's judgement; here the rule of a crypto round is a formula.

We have not measured demand yet: so far the trades come almost only from our bot and our own tests (see [What is simulated](#what-is-simulated-and-what-is-not)).

## A short tour (one round takes five minutes)

1. Open the [live page](https://beta-app-production-cf44cd55.up.railway.app) and log in with an email address. The account and the test dollars take about 30 seconds.
2. Open **BTC vs SOL** or **BTC Up or Down**. If the round is about to end, wait for the next one.
3. Tap an amount on one side. You can sell again right away, or wait for the result.
4. After the round the payout is in your balance. Your portfolio shows the trade with its transaction on Stellar.
5. Open [/check.html](https://beta-app-production-cf44cd55.up.railway.app/check.html) and check a finished round yourself.

No login wanted? [Check it on Stellar Testnet](#check-it-on-stellar-testnet) lists the contract and real transactions.

## Markets

| Market | Question | Who decides |
|---|---|---|
| **BTC vs SOL**, 5 minutes | Which coin does better, in percent? | the contract, from the prices of the Reflector oracle |
| **BTC** and **ETH Up or Down**, 5 minutes, 1 hour, 1 day | Is the price higher at the end than at the start? | the same |
| **Sports and politics** (about 90 markets, chosen by what is trending) | Who wins? Does it happen by this date? | our server, **not** an oracle (see [Known limits](#known-limits)) |

In the crypto markets a new round starts as soon as the last one ends. Exactly equal pays 50/50.

## How it protects you

| | |
|---|---|
| **No last-second price games** | The result compares two averages: the five minutes before the start and the five minutes before the end, over ten exchanges. One sudden price at the end changes little. |
| **Real order book** | Buyers and sellers set the price. Trades are settled on Stellar in batches, usually about 11 seconds later. |
| **Shares are always backed** | One share of each side together is always worth exactly $1, and that dollar is held by the contract. |
| **Limited trading key** | Your browser signs orders with a key that can only trade. Withdrawals need the wallet itself and can only go to that same wallet. |
| **Your money stays yours** | Deposit and withdraw on the portfolio page. Every move is signed by your own wallet; we can neither start nor stop a withdrawal. |

## How a round works

1. The next rounds are always open for viewing; the running one is open for trading.
2. You buy one side, for example "BTC wins" or "Up". A price of 62¢ means the market gives it about a 62% chance. A winning share pays $1.
3. New orders stop 30 seconds before the end, so that every trade can still be settled in time. In our test with 466 trades in the last minute all were settled, the slowest after 23 seconds (`evidence/beta/stop-30s-1-testnet.log`).
4. About half a minute after the end Reflector publishes its price. Then `finalize_round` is called, by our server or by anybody else: the contract reads the prices at the start and the end, picks the winner and stores the result.
5. Winners are paid into their trading balance automatically.

Fee: 2% × the smaller of price and (1 − price), per share, so never more than 1¢. Only the side that takes an existing offer pays it.

## How to run

### One command: your own complete copy

You need [Docker](https://docs.docker.com/get-docker/) and an internet connection.

```bash
git clone https://github.com/nostraxpredict/nostrax.git
cd nostrax
docker compose up
```

Wait for `Nostrax is ready`, then open **http://localhost:8080**, press **Log in**, choose a username and trade.

- **First start:** a few minutes to build the image, then about three minutes in which the program makes its own accounts and puts **its own copy of our contract** on Stellar Testnet. The page shows how far it is. Later starts take seconds.
- **Login:** the copy has a simple test login without email. Your browser makes a Stellar wallet for you and keeps it.
- **Why not our contract?** It accepts trades only from our server's accounts, and we do not share those keys. Your copy is the same program: the start prints its sha256, which is the one of our live contract.
- **Included:** BTC vs SOL, BTC and ETH up or down for 5 minutes and 1 hour, the market-making bot, deposits, withdrawals, automatic payout and the public checker. **Not included:** sports and politics (they need a data key of ours), 1-day rounds, and the Privy login.

| What | How |
|---|---|
| Stop, start again with the same data | Ctrl+C, `docker compose up` |
| Start from zero | `docker compose down -v`, then `docker compose up` |
| Another port | `PORT=9000 docker compose up` (PowerShell: `$env:PORT=9000; docker compose up`) |
| Environment variables | none are required. Optional: `PORT`. A server with the real login and all markets: `deploy/beta/README.md` |

### Run the tests

They also run on GitHub after every change ([results](https://github.com/nostraxpredict/nostrax/actions)). On your computer: needs Node.js 22 or newer; for the contracts also Rust with the `wasm32v1-none` target.

```bash
npm install && npm test                      # server, order book, price rule; no keys, no database
cargo test -p pm-exchange-v70 --release      # main contract
cargo test -p updown-oracle -p price-notebook --release   # helper contracts
```

Database tests: `TEST_DATABASE_URL=postgres://... npm run test:db` (an empty Postgres database; its tables are deleted). Contract files for the chain: `stellar contract build --package pm-exchange-v70`.

### Only the page, with our live data

`cd web/app && npm install && npm run dev` shows the page on your computer with the data of the public beta. It is for looking around: log in on the public address.

## Architecture

```
Browser (React)                Server (Node.js, one process)                Stellar Testnet (Soroban)
 Privy login + wallet   --->    accounts, order checks                       pm_exchange_v70 contract
 trading key signs orders --->  order book + journal  -- batches of fills -> checks both signatures, moves
 live prices, chart     <---    market-making bot (same rules as users)      shares and dollars
 keeps signed receipts          asks for the result, pays out -------------> finalize_round  <--- Reflector oracle
                                                                             redeem_for
                                Postgres: users, trades, proofs, charts
```

| Folder | Content |
|---|---|
| `contracts/pm_exchange_v70/` | the contract in use, with its tests |
| `contracts/updown_oracle/` | small helper for "up or down": passes Reflector's prices on unchanged and answers "one dollar" for USD, so that the main contract can compare a coin with a dollar. No owner, cannot be changed |
| `contracts/price_notebook/` | copies a Reflector price into storage that lasts, because Reflector answers only about a day back and a 1-day round needs its start price. Anyone can ask for a copy; nobody can write a price |
| `src/beta/` | the server: rounds, accounts, bot, web API |
| `src/clob/`, `src/orderentry/` | order book, signed orders, settlement queue |
| `src/check/`, `web/check/` | receipts and the public checker |
| `src/oracle/` | live estimate of the oracle price (`window.ts`), oracle access (`feeds.ts`), Reflector's own open-source price collector (`reflector-connector/`) |
| `src/rounds/` | results and automatic payout |
| `web/app/`, `web/client/` | web page and browser client |
| `scripts/local-start.ts`, `Dockerfile` | the private copy for your computer |
| `docs/BETA_API.md`, `docs/DESIGN.md` | API guide; the main design decisions with their reasons |

## Check it on Stellar Testnet

| What | Where |
|---|---|
| Main contract | [`CBY3ZDDB2QQKLXFPROUOU4LK7IA3LZPAYLZQ4XETTWWMFSOVCKWCFNH5`](https://stellar.expert/explorer/testnet/contract/CBY3ZDDB2QQKLXFPROUOU4LK7IA3LZPAYLZQ4XETTWWMFSOVCKWCFNH5) |
| Its program (sha256), the same file as `deploy/local/wasm/pm_exchange_v70.wasm` | `6ee60e517c13956d83e8f7c8575fdd8de0a03b04a432bd4913d956eaa8862587` |
| Contract set up (`init`) | [`85dc0635…`](https://stellar.expert/explorer/testnet/tx/85dc0635f4b5dd8a4b0f64b872db65a50b85771d71ccd3d7697a9c401c4701ab) |
| Two trades settled in one batch (`settle_batch`) | [`b648f158…`](https://stellar.expert/explorer/testnet/tx/b648f15893e7b603b8cc3004bf44ddc9a28e187751ec8595cfbda3e64a648bad) |
| The contract reads Reflector and decides a round (`finalize_round`) | [`2adf751d…`](https://stellar.expert/explorer/testnet/tx/2adf751d688fb68eb98f0fb2ec019f1bcfdd6a244a43e69cbb0a21ec2eb91b9c) |
| Automatic payout of that round, 5 seconds later (`redeem_for`) | [`888f7605…`](https://stellar.expert/explorer/testnet/tx/888f7605a2a307eeb6edb30dae405c78d76e3520243937852b5c3e2916c940ed) |
| A 1-day round decided (`finalize_round`, BTC, 31 December) | [`0685fc4c…`](https://stellar.expert/explorer/testnet/tx/0685fc4cbea89cec24b0a180e00013801e2773cb9074bdee56552f5f38194e3d) |
| All decisions and payouts | [the account that sends them](https://stellar.expert/explorer/testnet/account/GA6VL37SLKTPCBTRH7LAEFR5QCVO7SJ6XOFDHWIMMV6Y6IPKU45NHQSL). It has no special right: anyone can send `finalize_round` |
| Helper contract for "up or down" | [`CB7EPGF5…`](https://stellar.expert/explorer/testnet/contract/CB7EPGF5W6F3HNUK7ZWW5QCTDLWQU4ICUN6JJ5AN53SURRAYPJ76YABJ) |
| Price notebook for the 1-day rounds | [`CAL2BPGM…`](https://stellar.expert/explorer/testnet/contract/CAL2BPGMVSQ6EXX2KSVWXWJY4MZ545WGHAZBKNALLXCBPB4A2WSWLQVQ) |
| Reflector oracle used | [`CCYOZJCO…`](https://stellar.expert/explorer/testnet/contract/CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63) |

A round in which nobody traded is decided on our server only and has no transaction: nothing has to be paid, and the result can be recalculated from the public prices.

Live data without logging in: [`/api/rounds`](https://beta-app-production-cf44cd55.up.railway.app/api/rounds), `/api/rounds/{id}/proof`, [`/api/bot`](https://beta-app-production-cf44cd55.up.railway.app/api/bot) (the bot's own result, kept public).

## What is simulated, and what is not

| Real | Simulated or limited |
|---|---|
| Contract, signatures, settlement, results and payouts on Stellar Testnet | The dollars: `TUSDC` is our own test token without value, not Circle's USDC |
| Live prices from ten exchanges, results from the Reflector oracle on Testnet | Most trading so far comes from our market-making bot and our automated test traders. Test traders and the bot are left out of the leaderboard |
| Email and Google login, a separate Stellar account per user | Network fees are paid by us |

## Known limits

- **You trust the oracle.** The result is only as good as Reflector's prices, which a group of independent organizations publishes together. If Reflector has no price for an hour, anyone can close the round and it pays 50/50.
- **The number on the page is an estimate until the end.** During a round the page repeats Reflector's calculation with live data ("Live estimate, Reflector decides"). In a very close round the final price can turn out differently.
- **Not everything is decentralized.** The page, the order matching and the market-making bot run on our server.
- **For sports and politics you trust us.** We read no oracle for these results. Our server takes them from an outside data service, checks them and records them with a key of ours, and the page of each market says so. The first real game (Magic vs. Hornets, 30 December) was decided and paid out completely, 639.62 of 639.62 test dollars (`evidence/beta/first-real-game-magic-hornets.log`). The contract refuses that key for every crypto round; we tried it on Testnet ([round used](https://stellar.expert/explorer/testnet/tx/e7e3a4d8391e03adbf72c2ad8a8d5c4ed45f9624cce88fe913748a24336afdc2), `evidence/beta/event-live-2-simulated-game.log`, game times simulated).
- **Selling needs a buyer.** Most offers come from our bot. When a round is almost decided, nobody may want the losing side any more.
- **Matching is off-chain on one server.** We cannot trade without your signed order, but we could refuse or delay orders. During an update the beta is offline for about three minutes and open limit orders are dropped. The receipts and the public record show afterwards whether the matching was right; they do not force us to accept an order.
- **A withdrawal takes about 45 seconds.** The contract waits 30 seconds, so that trades on their way can finish.
- **The page shows two connected amounts.** Dollars in your wallet must be deposited before you can trade with them.
- **Not audited.** Testnet only. This is a work in progress; no real money is involved.

## Tests

| Test | Result |
|---|---|
| Server tests | 442 unit and 18 database tests pass |
| Contract tests | 104 + 2 + 6, all pass (main, oracle helper, notebook) |
| The one-command start, from zero on an empty machine | twice from zero on an empty Linux server, each time sign-up, trade, withdrawal, deposit, payout and checker in a browser: 13 of 13 checks; after a restart the same account and money, 5 of 5 (`evidence/beta/local-copy-*.log`). That was the image of this `Dockerfile`; `docker compose up` itself runs from zero on a Linux machine of GitHub (workflow "One-command start", passed on 2027-01-01); not run on Windows or Mac |
| Trial with real accounts on Testnet, from sign-up to payout | BTC vs SOL: 39 of 39 checks (`evidence/beta/e2e-oracle-1.log`); BTC Up or Down: 40 of 40 (`evidence/beta/e2e-btc-updown-1.log`) |
| Attack test on Testnet with the real oracle (forced result, early closing, hidden prices) | 21 of 21, every attempt refused (`evidence/oracle/v70-live-2.log`) |
| One hour with 5 automated traders | passed: every balance equals the blockchain (`evidence/beta/soak-oracle-1h.log`) |
| Live estimate against the oracle result, 12 rounds | same winner in 12 of 12 (`evidence/oracle/live-estimate-2.log`) |
| Browser test of the public page | 129 of 129 checks as a visitor, desktop and phone size (`evidence/beta/deposit-3-live-guest.log`). Trading with real Testnet orders: 69 of 69 and 70 of 70 (`page-test-25-…`, `page-test-26-…`, before the newest design) |
| Deposit and withdraw in the browser, real Testnet transactions | 20 of 20 (`evidence/beta/deposit-1-test-copy.log`). Not tested automatically: the same with a Privy wallet |

Logs of failed runs are kept in `evidence/` too.

## About this repository

Work on Nostrax started on 20 December 2026. We develop in a private repository; this one holds the complete source of what runs: contracts, server, page and their tests. Left out are earlier contract versions, benchmarks, internal notes, our own install scripts and tests that contain records of the outside data services.

## License

[MIT](LICENSE). Not covered: the Figtree font (`web/app/public/Figtree-OFL.txt`, SIL Open Font License) and the coin logos, which belong to their owners.
