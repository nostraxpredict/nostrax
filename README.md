# Nostrax: five-minute prediction markets on Stellar

What happens in the next five minutes? Pick a side, tap $5, $25 or $100, sell whenever you like or wait for the result.

| Market | Question | Wins |
|---|---|---|
| **BTC vs SOL** | Which coin does better? | the coin with the higher percentage return, also when both fall |
| **BTC Up or Down** | Is Bitcoin higher at the end? | Up if the price is higher than at the start, Down if it is lower |
| **ETH Up or Down** | Is Ethereum higher at the end? | the same |

Exactly equal pays 50/50. A new round of each of these markets starts every five minutes.

Next to them there is always one **NBA game** and one **politics question**, which run for hours or months. Their results do **not** come from an oracle: our server takes them from Predict.fun and records them with our own key (see "Known limits").

**Try it:** https://beta-app-production-cf44cd55.up.railway.app (Stellar **Testnet**, test dollars, no real money). The home page shows every market as a card with live prices; tap a side to open it.

Log in with an email address or Google. You get a username (a ready-made one, or your own), a Stellar account and 1,000 test dollars in about 30 seconds. There is no wallet to install, no seed phrase and no network fee to pay.

## Who it is for

People who follow crypto prices and want a quick, clear question instead of a trading terminal. Usual prediction markets take days to settle and depend on somebody's judgement. Here a crypto round lasts five minutes, the rule is a formula, and the result is decided by a contract that anyone can read.

## What makes it different

| | |
|---|---|
| **Relative question** | "Which one does better" works in rising, falling and flat markets. Up or down is there for those who prefer it simple. |
| **No last-second price games** | The result compares two averages: the five minutes before the start and the five minutes before the end, over ten exchanges. One sudden price at the end changes little. |
| **Decided on-chain by an oracle** | The contract itself reads the prices of the [Reflector](https://reflector.network) oracle on Stellar and picks the winner. We have no key that could set or change the result of such a round. Anyone can trigger the decision. |
| **Real order book** | Buyers and sellers set the price. Orders are matched off-chain in memory and settled on Stellar in batches, usually within seconds. |
| **Shares are always backed** | One share of each side together is always worth exactly $1, and that dollar is held by the contract. |
| **Limited trading key** | Your browser signs orders with a key that can only trade. Withdrawals need the wallet itself and can only go to that same wallet. |
| **Rounds without setup cost** | A series is registered once. Its rounds exist by rule, and nothing is stored on-chain until the first trade. |

## How a round works

1. The next rounds are always open for viewing; the running one is open for trading.
2. You buy one side, for example "BTC wins" or "Up". A price of 62¢ means the market gives it about a 62% chance. A winning share pays $1.
3. New orders stop one minute before the end.
4. About half a minute after the end Reflector publishes its price. Then `finalize_round` is called, by our server or by anybody else: the contract reads the prices at the start and the end, picks the winner and stores the result.
5. Winners are paid into their trading balance automatically.

Fee: 2% × the smaller of price and (1 − price), per share, so never more than 1¢. Only the side that takes an existing offer pays it.

## Architecture

```
Browser (React)                Server (Node.js, one process)                Stellar Testnet (Soroban)
 Privy login + wallet   --->    accounts, order checks                       pm_exchange_v70 contract
 trading key signs orders --->  order book + journal  -- batches of fills -> checks both signatures, moves
 live prices, chart     <---    market-making bot (same rules as users)      shares and dollars
                                asks for the result, pays out -------------> finalize_round  <--- Reflector oracle
                                                                             redeem_for
                                Postgres: users, trades, proofs, charts
```

| Folder | Content |
|---|---|
| `contracts/updown_oracle/` | small helper for "up or down": passes Reflector's prices on unchanged and answers "one dollar" for USD, so that the main contract can compare a coin with a dollar. No owner, cannot be changed |
| `contracts/pm_exchange_v70/` | the contract in use, with its tests |
| `src/beta/` | the server: rounds, accounts, bot, web API |
| `src/clob/`, `src/orderentry/` | order book, signed orders, settlement queue |
| `src/oracle/` | live estimate of the oracle price (`window.ts`), oracle access (`feeds.ts`), Reflector's own open-source price collector (`reflector-connector/`) |
| `src/rounds/` | results and automatic payout |
| `web/app/`, `web/client/` | web page and browser client |
| `docs/BETA_API.md`, `docs/DESIGN.md` | API guide; the main design decisions with their reasons |

## Check it on Stellar Testnet

| What | Where |
|---|---|
| Contract | [`CBY3ZDDB2QQKLXFPROUOU4LK7IA3LZPAYLZQ4XETTWWMFSOVCKWCFNH5`](https://stellar.expert/explorer/testnet/contract/CBY3ZDDB2QQKLXFPROUOU4LK7IA3LZPAYLZQ4XETTWWMFSOVCKWCFNH5) |
| Contract set up (`init`) | [`85dc0635…`](https://stellar.expert/explorer/testnet/tx/85dc0635f4b5dd8a4b0f64b872db65a50b85771d71ccd3d7697a9c401c4701ab) |
| Two trades settled in one batch (`settle_batch`) | [`b648f158…`](https://stellar.expert/explorer/testnet/tx/b648f15893e7b603b8cc3004bf44ddc9a28e187751ec8595cfbda3e64a648bad) |
| The contract reads Reflector and decides a round (`finalize_round`) | [`2adf751d…`](https://stellar.expert/explorer/testnet/tx/2adf751d688fb68eb98f0fb2ec019f1bcfdd6a244a43e69cbb0a21ec2eb91b9c) |
| Automatic payout of that round, 5 seconds later (`redeem_for`) | [`888f7605…`](https://stellar.expert/explorer/testnet/tx/888f7605a2a307eeb6edb30dae405c78d76e3520243937852b5c3e2916c940ed) |
| All decisions and payouts | [the account that sends them](https://stellar.expert/explorer/testnet/account/GA6VL37SLKTPCBTRH7LAEFR5QCVO7SJ6XOFDHWIMMV6Y6IPKU45NHQSL). It has no special right: anyone can send `finalize_round` |
| Helper contract for "up or down" | [`CB7EPGF5…`](https://stellar.expert/explorer/testnet/contract/CB7EPGF5W6F3HNUK7ZWW5QCTDLWQU4ICUN6JJ5AN53SURRAYPJ76YABJ) |
| Reflector oracle used | [`CCYOZJCO…`](https://stellar.expert/explorer/testnet/contract/CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63) |

Live data without logging in: [`/api/rounds`](https://beta-app-production-cf44cd55.up.railway.app/api/rounds), `/api/rounds/{id}/proof`, [`/api/bot`](https://beta-app-production-cf44cd55.up.railway.app/api/bot) (the bot's own result, kept public).

## Run it

Needs Node.js 22+. For the contract: Rust with the `wasm32v1-none` target and the Stellar CLI.

```bash
npm install
npm test                                    # server, order book, price rule (no keys, no database)
cargo test -p pm-exchange-v70 --release     # contract
cargo test -p updown-oracle --release       # helper contract
stellar contract build --package pm-exchange-v70

cd web/app && npm install && npm run dev    # the page on your computer, with live data from the public beta
```

The local page is for looking around; log in on the public address. Database tests: `TEST_DATABASE_URL=postgres://... npm run test:db` (an empty Postgres database; its tables are deleted). Running your own copy of the server needs your own Testnet keys, contract and Privy app: `scripts/beta-setup.ts` creates the Testnet side and `deploy/beta/README.md` lists every setting.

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
- **For sports and politics you trust us and Predict.fun.** We read no oracle for these results. Our server takes them from Predict.fun, checks them and records them with a key of ours, and the page of each market says so. Switched on since 29 December 2026; until now the payout of such a market has only been proven with a simulated game, not with a real one. The contract refuses that key for every crypto round; we tried it on Testnet ([round used](https://stellar.expert/explorer/testnet/tx/e7e3a4d8391e03adbf72c2ad8a8d5c4ed45f9624cce88fe913748a24336afdc2), `evidence/beta/event-live-2-simulated-game.log`, game times simulated).
- **Selling needs a buyer.** Most offers come from our bot. When a round is almost decided, nobody may want the losing side any more.
- **Matching is off-chain on one server.** We cannot trade without your signed order, but we could refuse or delay orders. During an update the beta is offline for about 20 seconds and open limit orders are dropped.
- **No withdraw button yet.** The contract supports withdrawal by the user alone (30-second notice), but the page does not offer it.
- **Not audited.** Testnet only.

## Tests

| Test | Result |
|---|---|
| Server tests | 387 unit and 14 database tests pass |
| Contract tests | 104 of 104 and 2 of 2 (helper contract) pass |
| Trial with real accounts on Testnet, from sign-up to payout | BTC vs SOL: 39 of 39 checks (`evidence/beta/e2e-oracle-1.log`); BTC Up or Down: 40 of 40 (`evidence/beta/e2e-btc-updown-1.log`) |
| Attack test on Testnet with the real oracle (forced result, early closing, hidden prices) | 21 of 21, every attempt refused (`evidence/oracle/v70-live-2.log`) |
| One hour with 5 automated traders | passed: every balance equals the blockchain (`evidence/beta/soak-oracle-1h.log`) |
| Live estimate against the oracle result, 12 rounds | same winner in 12 of 12 (`evidence/oracle/live-estimate-2.log`) |
| Browser test of the public page | BTC vs SOL: 43 of 43 checks (`evidence/beta/page-test-19-live-btc-sol.log`); BTC Up or Down: 44 of 44 (`evidence/beta/page-test-20-live-btc.log`); with the NBA game 49 of 49 (`evidence/beta/page-test-21-live-sports.log`) and the politics question 49 of 49 (`evidence/beta/page-test-22-live-politics.log`); with the home page 55 of 55 (`evidence/beta/page-test-23-live-home.log`); earlier runs with a failure are kept next to it |

## About this repository

Work on Nostrax started on 20 December 2026. We developed in a private repository; this one holds the part that runs the beta, without earlier contract versions, benchmarks and internal notes. The code is the code of the running beta.

## License

[MIT](LICENSE). Not covered: the Figtree font (`web/app/public/Figtree-OFL.txt`, SIL Open Font License) and the coin logos, which belong to their owners.
