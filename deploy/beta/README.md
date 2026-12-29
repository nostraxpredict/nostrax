# Settings of the server

Build the page (`npm run web`), then start with `npm start` or the `Dockerfile` in this folder (build it from the root of the repository). Everything comes from environment variables. Never put a real key into a file of this repository.

| Variable | Meaning |
|---|---|
| `DATABASE_URL` | Postgres |
| `PM_RPC_URL` | Stellar Testnet RPC, used as backup |
| `RPC_MAIN` | main RPC, by default the public Testnet address; `off` = use only `PM_RPC_URL` |
| `BETA_WORLD` | JSON: `{"contract":"C...","oracle":"C...","asset":{"code":"TUSDC","issuer":"G..."},"markets":[{"key":"btc-sol","series":1,"firstStartS":...,"pair":["BTC","SOL"],"oracle":"C..."}]}`. The first market comes from `scripts/beta-setup.ts`, the others from `scripts/beta-markets.ts` |
| `BETA_KEYS` | JSON with the secret keys of the Testnet accounts `payer`, `sponsor`, `faucet`, `bot` (first market), `bot-{key}` (one per further market), `sub1`, `sub2`, `sub3`; for sports and politics also `bot-sports`, `bot-politics`, `resolver`. The admin key is not needed by the server: keep it elsewhere |
| `BETA_BOT_SEED` | trading key of the bot, written by the setup script |
| `PRIVY_APP_ID`, `PRIVY_VERIFICATION_KEY` | from the Privy dashboard. The App Secret is not needed |
| `BETA_TEST_LOGIN_KEY` | only for automatic tests: public key of a test login. Leave it out on a public server |
| `CREATE_DATABASE` | `1` = create the database of `DATABASE_URL` if it does not exist |
| `JOURNAL_DIR`, `WEB_DIR`, `PORT` | folder of the order journals (must survive restarts), folder of the built page (default `/app/web/dist`), web port |
| `EVENTS` | `sports,politics` switches these markets on; empty = crypto only |
| `PREDICT_API_KEY`, `PREDICT_API_BASE` | read access to Predict.fun for sports and politics |
| `EVENT_SPORT`, `PIN_SPORTS`, `PIN_POLITICS` | league (default `NBA`); number of a certain market to list instead of the automatic choice |
| `BOT`, `BOT_SIZE`, `BOT_ROUND_LOSS`, `BOT_MAX_DAY_LOSS`, `BOT_HALF_SPREAD` | market maker: on/off, offer size, loss limits in dollars, half of the spread |
| `GRANT_USD`, `MAX_NEW_PER_DAY`, `MAX_NEW_PER_IP_DAY`, `LEADERBOARD_MIN_ROUNDS`, `CLOSE_LEAD_S`, `WEB_ORIGINS` | limits, optional |

`scripts/beta-setup.ts` creates new Testnet accounts, a contract, the series and test dollars. It needs the Stellar CLI and the built contract. We ran it once for our own beta, with other file paths; the version here has not been run from zero.
