# Design decisions

Short reasons behind the main choices. Codes such as `D-092`, `F-66` or `Phase 4.4` in code comments refer to our internal work log and can be ignored.

| Decision | Reason |
|---|---|
| **Compare two coins** instead of "up or down" | The question stays interesting in falling and flat markets, and one market needs only two well-known prices. |
| **Average of 60 one-second prices** at the start and at the end | A single price can be pushed for a second. Moving a one-minute average is much harder. |
| **Percentages compared with whole numbers** (`src/oracle/battle.ts`) | No rounding: the same prices always give the same winner, on every computer. |
| **Binance decides, Reflector checks** | Binance has one-second prices. Reflector is an independent source on Stellar. If they do not agree, the result is held and nothing is paid. |
| **Matching off-chain, settlement on-chain** | An order is answered at once, while the contract still checks both signatures, the prices, the balances and the fee of every trade. |
| **Trades settled in batches** (`settle_batch`) | Many trades share one transaction, which saves fees and time. |
| **Separate trading key** | One-tap trading without a wallet pop-up for each order. The key cannot withdraw. |
| **Rounds by rule** (`create_series`) | A round needs no setup transaction. Its id is computed from the series and its number; storage is used only after the first trade. |
| **Temporary storage for rounds** | Much cheaper than permanent storage. Rounds are paid automatically within minutes; the storage is kept for 30 days. |
| **Automatic payout** (`redeem_for`) | Winners do not have to claim. The money can only go to the balance of the share owner. |
| **Cancel after one hour without a result** | If the operator disappears, anyone can cancel the round and it pays 50/50. |
| **Unknown is never treated as failed** (`src/onchain/sdkTransport.ts`) | If the network does not answer after a transaction was sent, the server asks the chain before it does anything else, so a trade cannot be settled twice. |
| **Two network connections** (`src/onchain/failoverRpc.ts`) | The public Stellar connection is used first, a second provider takes over by itself. |
| **The bot has no special rights** (`src/beta/bot.ts`) | It uses the same order service, limits and checks as every user, and its result is public. |
