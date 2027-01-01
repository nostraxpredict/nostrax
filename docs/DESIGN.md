# Design decisions

Short reasons behind the main choices. Codes such as `D-092`, `F-66` or `Phase 4.4` in code comments refer to our internal work log and can be ignored.

| Decision | Reason |
|---|---|
| **Compare two coins** as the main market | The question stays interesting in falling and flat markets, and one market needs only two well-known prices. |
| **"Up or down" as a comparison with the dollar** (`contracts/updown_oracle`) | The main contract compares two assets. A small contract without an owner passes the oracle's prices on and answers "one dollar" for USD, so the main contract did not have to change. |
| **Sports and politics are kept apart** (`src/beta/events.ts`) | No oracle on Stellar knows these results. Our server takes them from an outside data service, checks them and records them with a key of ours, and the page says so. The contract refuses that key for every crypto round. Switched on since 29 December 2026; the first real NBA game was paid out completely on 30 December 2026. |
| **Averages over five minutes and ten exchanges** at the start and at the end | A single price can be pushed for a second. Moving a five-minute average over ten exchanges is much harder. |
| **Percentages compared with whole numbers** (`finalize_round`) | No rounding: the same prices always give the same winner, on every computer. |
| **The contract reads the oracle itself** (`create_oracle_series`, `finalize_round`) | Nobody has to trust us for a result. Our server only asks for the decision; a stranger can do the same. Rounds of such a series refuse the result key and the admin. |
| **Rounds start and end on Reflector's five-minute marks** | The contract asks for the price of exactly these two moments, so there is no choice of price or time. |
| **The page repeats the oracle's calculation** (`src/oracle/window.ts`) | Reflector publishes only every five minutes. Its collector is open source, so the page can show the same number while it builds up: finished minutes exactly, the running one estimated from Binance. In our check of past prices all 132 were identical (`evidence/oracle/reflector-rebuild-1.log`). |
| **Matching off-chain, settlement on-chain** | An order is answered at once, while the contract still checks both signatures, the prices, the balances and the fee of every trade. |
| **Trades settled in batches** (`settle_batch`) | Many trades share one transaction, which saves fees and time. |
| **Separate trading key** | One-tap trading without a wallet pop-up for each order. The key cannot withdraw. |
| **Rounds by rule** (`create_series`) | A round needs no setup transaction. Its id is computed from the series and its number; storage is used only after the first trade. |
| **Temporary storage for rounds** | Much cheaper than permanent storage. Rounds are paid automatically within minutes; the storage is kept for 30 days. |
| **Automatic payout** (`redeem_for`) | Winners do not have to claim. The money can only go to the balance of the share owner. |
| **Cancel after one hour without a result** | If the oracle has no price, anyone can close the round and it pays 50/50. |
| **Unknown is never treated as failed** (`src/onchain/sdkTransport.ts`) | If the network does not answer after a transaction was sent, the server asks the chain before it does anything else, so a trade cannot be settled twice. |
| **Two network connections** (`src/onchain/failoverRpc.ts`) | The public Stellar connection is used first, a second provider takes over by itself. |
| **The bot has no special rights** (`src/beta/bot.ts`) | It uses the same order service, limits and checks as every user, and its result is public. |
| **Receipts and a public checker instead of an own chain** (`src/check/`, `web/check/`) | Every order is answered with a signed promise of its place in the record. After a round anyone can run the same matching program over the record, in the browser. That makes cheating visible without giving up speed. |
| **A notebook for old prices** (`contracts/price_notebook`) | Reflector answers only about a day back. The start price of a 1-day round is copied on-chain in time, by anybody, and only the oracle's own number can be stored. |
| **The user signs every move of money** (`src/beta/funds.ts`) | The server prepares a deposit or withdrawal and pays the fee; only the wallet can approve it. An amount on its way out is locked first, so it cannot be traded at the same time. |
| **A private copy gets its own contract** (`scripts/local-start.ts`) | The contract accepts batches only from approved accounts. Sharing our keys would let anyone disturb the public beta; the same program under a new address shows everything just as well. |
