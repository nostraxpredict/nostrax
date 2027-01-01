# Instructions for AI agents and automated reviewers

Nostrax: prediction markets on Stellar Testnet. What it is, what is simulated and what is unfinished: `README.md`.

## How to run
One command, no keys, no settings: `docker compose up`, then wait for the line `Nostrax is ready` (first start: image build plus about three minutes on Testnet) and open http://localhost:8080.

Without a browser:
- `curl http://localhost:8080/api/health` answers `"ok":true` when the server runs; during the first start it answers 503 with `"code":"SETUP"` and the progress.
- `curl http://localhost:8080/api/config` lists the contract and the markets, `curl "http://localhost:8080/api/market?market=btc"` prices and order book.
- Full API with an example client: `docs/BETA_API.md`.

In a browser: **Log in** needs no email in this copy; choose a username, wait about 30 seconds for the account, open a market, buy a side. Orders close 30 seconds before the end of a round: wait for the next one.

## Tests
- `npm install && npm test`
- `cargo test -p pm-exchange-v70 -p updown-oracle -p price-notebook --release`

## Rules for changes
- Stellar Testnet only. Never commit keys; the local copy keeps its own in a Docker volume.
- All amounts on-chain are integers (USDC style, 7 decimals; payout scale 1,000,000).
- Orders go through `src/orderentry/service.ts` only; the bot has no special path.
- The checker (`src/check/`) runs the real matching program again: changing matching rules breaks old records.
