# Settings of a public server

For a private copy on your own computer you need none of this: `docker compose up` in the main folder.

Build the page (`npm run web`), then start with `npm start` or the `Dockerfile` in this folder (build it from the root of the repository). Everything comes from environment variables. Never put a real key into a file of this repository.

| Variable | Meaning |
|---|---|
| `DATABASE_URL` | Postgres |
| `PM_RPC_URL` | Stellar Testnet RPC, used as backup |
| `RPC_MAIN` | main RPC, by default the public Testnet address; `off` = use only `PM_RPC_URL` |
| `BETA_WORLD` | JSON: `{"contract":"C...","oracle":"C...","asset":{"code":"TUSDC","issuer":"G..."},"markets":[{"key":"btc-sol","series":1,"firstStartS":...,"pair":["BTC","SOL"],"oracle":"C..."}]}`. `lengthS` (default 300) is the length of a round; `notebook` next to `oracle` is needed for 1-day rounds |
| `BETA_KEYS` | JSON with the secret keys of the Testnet accounts `payer`, `sponsor`, `faucet`, `bot` (first market), `bot-{key}` (one per further market), `sub1`, `sub2`, `sub3`; for sports and politics also `bot-sports`, `bot-politics`, `resolver`. The admin key is not needed by the server: keep it elsewhere |
| `BETA_BOT_SEED` | trading key of the bot, made with `newKey()` in `src/clob/message.ts` |
| `PRIVY_APP_ID`, `PRIVY_VERIFICATION_KEY` | from the Privy dashboard. The App Secret is not needed |
| `BETA_TEST_LOGIN_KEY` | only for automatic tests: public key of a test login. Leave it out on a public server |
| `LOCAL_LOGIN_KEY` | login without a password, only for a private copy; the server refuses to start with this and Privy together |
| `CREATE_DATABASE` | `1` = create the database of `DATABASE_URL` if it does not exist |
| `JOURNAL_DIR`, `WEB_DIR`, `PORT` | folder of the order journals (must survive restarts), folder of the built page (default `/app/web/dist`), web port |
| `EVENTS` | `sports,politics` switches these markets on; empty = crypto only |
| `PREDICT_API_KEY`, `PREDICT_API_BASE` | read access to Predict.fun for sports and politics |
| `TREND`, `TREND_SPORTS`, `TREND_POLITICS`, `TREND_PARTS` | `1` = list what is trending; how many games, questions and dates per question |
| `EVENT_SPORT`, `PIN_SPORTS`, `PIN_POLITICS` | league (default `NBA`); number of a certain market to list instead of the automatic choice |
| `BOT`, `BOT_SIZE`, `BOT_ROUND_LOSS`, `BOT_MAX_DAY_LOSS`, `BOT_HALF_SPREAD` | market maker: on/off, offer size, loss limits in dollars, half of the spread |
| `GRANT_USD`, `MAX_NEW_PER_DAY`, `MAX_NEW_PER_IP_DAY`, `LEADERBOARD_MIN_ROUNDS`, `CLOSE_LEAD_S`, `WEB_ORIGINS` | limits, optional |

How the Testnet side is made (accounts, contracts, series, test dollars): `scripts/local-start.ts` does it for a private copy and is the best example; our own beta was set up with the same calls.
