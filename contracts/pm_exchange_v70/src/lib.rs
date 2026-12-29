#![no_std]
//! pm_exchange v7.0 = v6.9 + ORACLE SERIES: rounds that only a price oracle on Stellar (Reflector) can decide. For them the resolver key has no power at all: anyone calls `finalize_round`, the contract reads
//! the four prices itself and computes the winner. Everything else is v6.9. Original header: pm_exchange v6.5 (crate pm-exchange-v65; Phase 4.4.1 integrated candidate, NOT promoted) = v6 + v6.1 timelocked user-only withdrawals + v6.3 temporary fill state + v6.4 fee curve min(p,1-p) with order domain PMORDER3. Original header: pm_exchange v4 (crate pm-exchange) = pm_market v3 + signed-order settlement (see docs/PHASE_3_SPECIFICATION.md). Original v3 header follows.
//! pm_market v3 — fully-collateralized binary markets with immutable parameters. Versioned successor to
//! `market_registry` (v1, no collateral) and pm_market v2 (deployed on Testnet; kept for evidence). v3 only changes storage-rent (TTL)
//! handling: instance storage is now extended on use, market TTL scales with `void_after`, and `bump_user` extends a user's entries.
//!
//! Money model: users `deposit` the collateral token into an internal balance; `split` locks `n` collateral and
//! issues `n` Yes (outcome 0) + `n` No (outcome 1); `merge` reverses it; after finalization a share redeems
//! `payout/PAYOUT_SCALE` collateral, rounded DOWN once per redeemer (dust < 1 unit per redeemer). Invariants (property-tested):
//!   I1 token.balance(contract) == sum(user balances) + sum over markets (locked - paid)
//!   I2 while Active: yes_supply == no_supply == sets == locked
//!   I3 paid <= locked always; rounding dust stays locked, never paid.
//! Powers: ADMIN can only `create_market` (and rotate itself, two-step). There is NO cancel, NO dispute, NO way to
//! alter parameters or payout rules, and NO path to any balance. RESOLVER can finalize once (`resolve`) after the
//! floor time, or void with the payout committed at creation; it cannot touch balances. ANYONE can void an
//! unresolved market after `void_after`, so collateral can never be trapped. Resolver changes are timelocked.

use soroban_sdk::xdr::ToXdr;
use soroban_sdk::{panic_with_error, contract, contractclient, contracterror, contractevent, contractimpl, contracttype, token, Address, Bytes, BytesN, Env, Symbol, Vec};

pub const VERSION: u32 = 70;
/// The oracle writes one price every 5 minutes; rounds of an oracle series must start and end on such a mark.
pub const ORACLE_STEP_S: u64 = 300;
/// Notice period of a withdrawal (seconds), from v6.1. Public (event + view); execution needs only the USER's signature and always pays the user's own wallet.
pub const WITHDRAW_DELAY_SECS: u64 = 30;
/// Trading-fee ceiling a market can be created with (basis points of the min(p, 1-p) curve). The fee exponent is fixed at 1.
pub const MAX_FEE_BPS: u32 = 1_000;
/// Fills larger than this are refused so the fee arithmetic can never overflow i128 (1e18 base units).
pub const MAX_FILL_QTY: i128 = 1_000_000_000_000_000_000;
/// Hard cap on fills per atomic batch. The real limit is the network resource budget (measured on Testnet, see docs/PHASE_3_1_EVIDENCE.md).
pub const MAX_BATCH: u32 = 40; // the network event budget would allow about 57; 40 is what was measured live
pub const MAX_SUBMITTERS: u32 = 32;
/// Users per automatic payout call (each needs up to 3 written entries).
pub const MAX_PAYOUT_USERS: u32 = 40;
pub const PAYOUT_SCALE: i128 = 1_000_000;
const DAY: u32 = 17_280;
const TTL_THRESHOLD: u32 = 30 * DAY;
const TTL_EXTEND_TO: u32 = 90 * DAY;
/// Stay safely below the network cap (Testnet max_entry_ttl = 3,110,400 ledgers = 180 days); a larger request is rejected by the host.
const TTL_CAP: u32 = 170 * DAY;
const LEDGER_SECS: u64 = 5;
/// v6.7 series: a round is identified by its id alone: prefix (12 bytes) | series (u32 BE) | keep_days (1 byte) | slots (1 byte) | round length in minutes if slots > 0 (u16 BE) | 4 zero bytes | start (u64 BE, unix seconds). Nothing is stored for a round until its first trade.
const ROUND_PREFIX: [u8; 12] = *b"PMUPDOWNRND1";
/// v6.8 listed markets (sports, politics): the id is a fingerprint of the market's rules: prefix (8) | keep_days (1) | void day, days since 1970, rounded up (u16 BE) | first 21 bytes of sha256(rules).
/// Showing such a market costs nothing; `open_market` (or `settle_batch_open`) stores it when the first trade arrives, and only if the presented rules give exactly this id.
const LISTED_PREFIX: [u8; 8] = *b"PMLISTED";
pub const MAX_OPEN_PER_CALL: u32 = 10;
/// Longest time between the cutoff and the permissionless void of a listed market.
pub const MAX_LISTED_VOID_DELAY_S: u64 = 60 * 86_400;
/// v6.9: the same for markets with PERMANENT storage (politics), whose own rules may name a last date long after trading ends.
pub const MAX_LISTED_VOID_DELAY_PERMANENT_S: u64 = 400 * 86_400;
/// v6.8 reused storage ("lockers"): a series may give its rounds a fixed set of 2..32 slots. A slot is taken over by a new round only when the round in it is final AND nobody can have a claim left.
pub const MAX_SLOTS: u32 = 32;
/// Rounds are short-lived: their entries are kept 30 days (Mainnet's minimum for a new persistent entry is already 120 days). An expired persistent entry is archived and can be restored, never deleted.
const ROUND_TTL_THRESHOLD: u32 = 15 * DAY;
const ROUND_TTL: u32 = 30 * DAY;
pub const MAX_OPEN_AHEAD_S: u64 = 7 * 86_400;
/// `void_after` of a round is at most 7 days after its end, well inside ROUND_TTL.
pub const MAX_VOID_DELAY_S: u64 = 7 * 86_400;
pub const MIN_VOID_DELAY_S: u64 = 3_600;
/// TEMPORARY round storage (`Series.keep_days` > 0): about 8x less rent on Mainnet, but an entry whose time runs out is DELETED, not archived. Therefore every touch keeps the round and the touched
/// share entries alive until at least `keep_days` after the latest possible void deadline, and anyone may extend them (`bump_market`, `bump_user`) or finish and pay out the round (`void_expired`, `redeem_for`).
pub const MIN_KEEP_DAYS: u32 = 30;
pub const MAX_KEEP_DAYS: u32 = 90;
/// Longest round and longest void delay allowed with temporary storage; the lifetime is computed from the round id with these bounds, without reading the series.
pub const TEMP_MAX_SPAN_S: u64 = 86_400;
/// Rounds finalized per `resolve_rounds` call.
pub const MAX_ROUND_RESULTS: u32 = 20;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    MarketExists = 3,
    UnknownMarket = 4,
    BadTiming = 5,
    BadAmount = 6,
    InsufficientBalance = 7,
    InsufficientShares = 8,
    NotActive = 9,
    TradingClosed = 10,
    TooEarly = 11,
    BadPayout = 12,
    NotFinalized = 13,
    NothingToRedeem = 14,
    BadOutcome = 15,
    DuplicateMetadata = 16,
    NoPendingChange = 17,
    TimelockActive = 18,
    NotPendingAdmin = 19,
    NoTradingKey = 20,
    KeyTaken = 21,
    OrderExpired = 22,
    OrderCancelled = 23,
    Overfill = 24,
    AlreadySettled = 25,
    PriceLimit = 26,
    SelfTrade = 27,
    BadOrder = 28,
    NotSubmitter = 29,
    BadBatch = 30,
    FeeCap = 31,
    BadFee = 32,
    NoFees = 33,
    /// v6.3: the order/market horizon is further away than the maximum storage lifetime, so its fill state could not be guaranteed to outlive the order.
    HorizonTooFar = 34,
    /// v6.7: this market id is reserved for rounds of a series.
    ReservedId = 35,
    BadSeries = 36,
    BadRules = 37,
    /// v7.0: this round is decided by the oracle, not by the resolver.
    OracleDecides = 38,
    /// v7.0: the oracle has not published (or no longer has) one of the four prices.
    NoPrice = 39,
    BadOracle = 40,
}

#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Status {
    Active = 1,
    Resolved = 2,
    Void = 3,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Market {
    pub metadata_hash: BytesN<32>,
    pub market_type: u32,
    pub cutoff: u64,
    pub resolve_not_before: u64,
    pub void_after: u64,
    pub void_payout: Vec<u32>,
    pub status: Status,
    pub payout: Option<Vec<u32>>,
    pub sets: i128,
    pub locked: i128,
    pub paid: i128,
    /// Fee parameters are fixed at creation (immutable like every other market parameter): changing fees means new markets, never retroactive for existing ones.
    pub taker_fee_bps: u32,
    pub maker_fee_bps: u32,
}

#[contracttype]
#[derive(Clone)]
pub struct PendingResolver {
    pub addr: Address,
    pub effective_at: u64,
}

#[contracttype]
enum Key {
    Admin,
    PendingAdmin,
    Resolver,
    PendingResolver,
    Matcher,
    PendingMatcher,
    Submitters,
    PendingSubmitter,
    TimelockSecs,
    Token,
    Market(BytesN<32>),
    Hash(BytesN<32>),
    Bal(Address),
    Shares(BytesN<32>, Address, u32),
    TradingKey(Address),
    KeyOwner(BytesN<32>),
    Filled(BytesN<32>),
    Cancelled(BytesN<32>),
    MinNonce(Address),
    Used(BytesN<32>),
    Fees,
    /// v6.7: fees collected in ONE market and not yet swept into `Fees`.
    MarketFees(BytesN<32>),
    WReq(Address),
    Series(u32),
    Round(BytesN<32>),
    /// (series, slot): the round living in it.
    Slot(u32, u32),
    /// (series, slot, user): the user's shares in the round that lives (or lived) in the slot.
    SlotShares(u32, u32, Address),
    Listed(BytesN<32>),
    /// v7.0: how the rounds of this series are decided (missing = by the resolver, as before).
    Oracle(u32),
}

/// v7.0: rounds of this series compare two coins by the prices of this oracle contract. YES = `yes` had the higher return, NO = `no`, equal = 50/50. Immutable.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OracleRule {
    pub oracle: Address,
    pub yes: Symbol,
    pub no: Symbol,
}
/// Interface of the oracle (SEP-40, as published by Reflector).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}
#[contractclient(name = "OracleClient")]
pub trait PriceOracle {
    fn price(env: Env, asset: Asset, timestamp: u64) -> Option<PriceData>;
    fn resolution(env: Env) -> u32;
}
/// The four prices a round was decided with, so that everybody can repeat the calculation.
#[contractevent]
pub struct DecidedByOracle {
    #[topic]
    pub id: BytesN<32>,
    pub yes_start: i128,
    pub yes_end: i128,
    pub no_start: i128,
    pub no_end: i128,
}

/// A recurring market (v6.7): e.g. "BTC up or down, every 5 minutes". Everything except `last_start` is immutable, because the rounds derive their rules from it.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Series {
    pub metadata_hash: BytesN<32>,
    pub market_type: u32,
    pub first_start: u64,
    pub length_s: u64,
    /// A round can be traded from this long before it starts.
    pub open_ahead_s: u64,
    /// Trading stops this long before the round ends (0 = at the end).
    pub close_before_s: u64,
    pub void_delay_s: u64,
    pub taker_fee_bps: u32,
    pub maker_fee_bps: u32,
    /// No round starting later can be opened. Can only be lowered, and never affects a round that is already open.
    pub last_start: u64,
    /// 0 = permanent storage (archived when unpaid rent runs out, can be restored). 30..90 = temporary storage kept that many days after the round's last deadline, then deleted.
    pub keep_days: u32,
    /// 0 = every round gets its own entries. 2..32 = rounds and their holders reuse this many slots (needs temporary storage and whole minutes).
    pub slots: u32,
}
/// Stored state of a round that has been traded: (status, payout of YES, locked collateral, paid, unswept fees, shares redeemed). Rules come from the series.
#[contracttype]
#[derive(Clone)]
struct RoundState(u32, u32, i128, i128, i128, i128);
/// (start of the round in the slot, its state)
#[contracttype]
#[derive(Clone)]
struct SlotState(u64, RoundState);
/// (start of the round these shares belong to, YES, NO)
#[contracttype]
#[derive(Clone)]
struct SlotHolding(u64, i128, i128);
/// Rules of a listed market. Its id is their fingerprint, so nobody (not even the admin) can open it with other rules.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ListedRules {
    pub metadata_hash: BytesN<32>,
    pub market_type: u32,
    pub cutoff: u64,
    /// Earliest result. v6.9: may lie BEFORE the cutoff for events that can be decided at any time ("resigns by March 31"): the result then ends trading at once. It is part of the fingerprint, so everybody can see
    /// whether a market can be decided early, and it can never be changed.
    pub resolve_not_before: u64,
    pub void_after: u64,
    pub void_payout_yes: u32,
    pub taker_fee_bps: u32,
    pub maker_fee_bps: u32,
    /// Storage as in `Series`: 0 = permanent, 30..90 = temporary, kept this many days after the void day.
    pub keep_days: u32,
}
/// Stored state of an opened listed market: (status, payout of YES, locked, paid, unswept fees, cutoff, resolve_not_before, void_after, void payout of YES, taker fee, maker fee).
#[contracttype]
#[derive(Clone)]
struct ListedState(u32, u32, i128, i128, i128, u64, u64, u64, u32, u32, u32);
/// Result of one round: `payout_yes` in millionths (1_000_000 = up, 0 = down, 500_000 = exact tie).
#[contracttype]
#[derive(Clone)]
pub struct RoundResult {
    pub id: BytesN<32>,
    pub payout_yes: u32,
}

/// What the user signs. side: 0 = Buy, 1 = Sell. price is micro-collateral per share (1..PAYOUT_SCALE-1).
#[contracttype]
#[derive(Clone)]
pub struct Order {
    pub market_id: BytesN<32>,
    pub maker: Address,
    pub outcome: u32,
    pub side: u32,
    pub price: u64,
    pub qty: i128,
    pub expiry: u64,
    pub nonce: u64,
    /// Maximum CUMULATIVE trading fee (collateral units) this order authorizes across all of its fills. 0 = the order can never be charged a fee.
    pub max_fee: i128,
    /// bit 0: maker-only. A maker-only order can never be designated the taker, so it can never pay a taker fee.
    pub flags: u32,
}
#[contracttype]
#[derive(Clone)]
pub struct SignedOrder {
    pub order: Order,
    pub sig: BytesN<64>,
}

/// One fill inside an atomic batch. kind: 0 = trade (a = buy, b = sell), 1 = mint (a = buy yes, b = buy no), 2 = merge (a = sell yes, b = sell no).
#[contracttype]
#[derive(Clone)]
pub struct BatchFill {
    pub fill_id: BytesN<32>,
    pub kind: u32,
    pub a: SignedOrder,
    pub b: SignedOrder,
    pub qty: i128,
    pub price: u64,
    /// Which order of the pair is the TAKER (the one that crossed the book): 0 = a, 1 = b. Only the taker pays the taker fee.
    pub taker: u32,
}

#[contractevent]
pub struct Fill {
    #[topic]
    pub id: BytesN<32>,
    pub fill_id: BytesN<32>,
    pub kind: u32,
    pub qty: i128,
    pub price: u64,
    pub fees: i128,
}

#[contractevent]
pub struct MarketCreated {
    #[topic]
    pub id: BytesN<32>,
    pub metadata_hash: BytesN<32>,
}
#[contractevent]
pub struct MarketResolved {
    #[topic]
    pub id: BytesN<32>,
    pub payout: Vec<u32>,
}
/// One user's claim credited to that user's internal balance by `redeem_for`.
#[contractevent]
pub struct PaidOut {
    #[topic]
    pub user: Address,
    pub id: BytesN<32>,
    pub amount: i128,
}
#[contractevent]
pub struct MarketVoided {
    #[topic]
    pub id: BytesN<32>,
    pub by_resolver: bool,
}

#[contract]
pub struct PmMarket;

fn inst<T: soroban_sdk::TryFromVal<Env, soroban_sdk::Val>>(env: &Env, k: &Key) -> Result<T, Error> {
    // v2 never extended instance storage (admin/resolver/token): if it lapsed the whole contract would be unusable.
    env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    env.storage().instance().get(k).ok_or(Error::NotInitialized)
}
fn tok(env: &Env) -> Result<token::Client<'_>, Error> {
    let a: Address = inst(env, &Key::Token)?;
    Ok(token::Client::new(env, &a))
}
fn bump(env: &Env, k: &Key) {
    env.storage().persistent().extend_ttl(k, TTL_THRESHOLD, TTL_EXTEND_TO);
}
/// Target TTL for entries tied to a market: long enough to outlive `void_after` by 30 days, never below 90 days, never above the cap.
fn ttl_for(env: &Env, m: &Market) -> u32 {
    let left = m.void_after.saturating_sub(env.ledger().timestamp()) / LEDGER_SECS;
    let want = left.saturating_add((30 * DAY) as u64);
    let want = if want > TTL_CAP as u64 { TTL_CAP } else { want as u32 };
    if want < TTL_EXTEND_TO { TTL_EXTEND_TO } else { want }
}
fn bump_to(env: &Env, k: &Key, to: u32) {
    env.storage().persistent().extend_ttl(k, TTL_THRESHOLD, to);
}
fn get_bal(env: &Env, u: &Address) -> i128 {
    let k = Key::Bal(u.clone());
    let v = env.storage().persistent().get(&k).unwrap_or(0);
    if env.storage().persistent().has(&k) { bump(env, &k); }
    v
}
fn set_bal(env: &Env, u: &Address, v: i128) {
    let k = Key::Bal(u.clone());
    env.storage().persistent().set(&k, &v);
    bump(env, &k);
}
fn get_holding(env: &Env, id: &BytesN<32>, u: &Address) -> Option<(Key, SlotHolding)> {
    slot_get(env, id)?;
    let (series, n, start) = slot_of(id)?;
    let k = Key::SlotShares(series, n, u.clone());
    let x: Option<SlotHolding> = env.storage().temporary().get(&k);
    match x {
        Some(h) if h.0 == start => {
            if let Some(ttl) = temp_ttl(env, id) { extend_temp(env, &k, ttl); }
            Some((k, h))
        }
        // Shares of an earlier round of this slot. That round left the slot only after all its claims were settled, so what is still written here is worth nothing and is not a share of THIS round.
        _ => Some((k, SlotHolding(start, 0, 0))),
    }
}
fn get_sh(env: &Env, id: &BytesN<32>, u: &Address, o: u32) -> i128 {
    if let Some((_, h)) = get_holding(env, id, u) {
        return if o == 0 { h.1 } else { h.2 };
    }
    let k = Key::Shares(id.clone(), u.clone(), o);
    if let Some(ttl) = temp_ttl(env, id) {
        let v: Option<i128> = env.storage().temporary().get(&k);
        if v.is_some() { extend_temp(env, &k, ttl); }
        return v.unwrap_or(0);
    }
    let v = env.storage().persistent().get(&k).unwrap_or(0);
    if env.storage().persistent().has(&k) { bump_sh(env, id, &k); }
    v
}
fn set_sh(env: &Env, id: &BytesN<32>, u: &Address, o: u32, v: i128) {
    if let (Some((k, h)), Some(ttl)) = (get_holding(env, id, u), temp_ttl(env, id)) {
        if v == 0 && (if o == 0 { h.1 } else { h.2 }) == 0 {
            return; // no shares before, none now: do not pay for an entry that says zero
        }
        env.storage().temporary().set(&k, &(if o == 0 { SlotHolding(h.0, v, h.2) } else { SlotHolding(h.0, h.1, v) }));
        extend_temp(env, &k, ttl);
        return;
    }
    if slot_of(id).is_some() && get_round(env, id).is_none() {
        panic_with_error!(env, Error::UnknownMarket); // unreachable: `ensure_open` runs first; fail closed instead of writing shares to a place that is not decided yet
    }
    let k = Key::Shares(id.clone(), u.clone(), o);
    let exists = if temp_ttl(env, id).is_some() { env.storage().temporary().has(&k) } else { env.storage().persistent().has(&k) };
    if v == 0 && !exists {
        return; // a missing entry already means zero (e.g. the side a user never held, at payout)
    }
    if let Some(ttl) = temp_ttl(env, id) {
        env.storage().temporary().set(&k, &v);
        extend_temp(env, &k, ttl);
        return;
    }
    env.storage().persistent().set(&k, &v);
    bump_sh(env, id, &k);
}
fn bump_sh(env: &Env, id: &BytesN<32>, k: &Key) {
    if has_reserved_prefix(id) { env.storage().persistent().extend_ttl(k, ROUND_TTL_THRESHOLD, ROUND_TTL); } else { bump(env, k); }
}
/// (series, start) if the id is a round id. The 12-byte prefix is reserved: `create_market` refuses it, so an id can never mean two things.
fn parse_round(id: &BytesN<32>) -> Option<(u32, u64)> {
    let a = id.to_array();
    if a[..12] != ROUND_PREFIX {
        return None;
    }
    let mut n = [0u8; 4];
    n.copy_from_slice(&a[12..16]);
    let mut t = [0u8; 8];
    t.copy_from_slice(&a[24..32]);
    Some((u32::from_be_bytes(n), u64::from_be_bytes(t)))
}
fn is_listed(id: &BytesN<32>) -> bool {
    id.to_array()[..8] == LISTED_PREFIX
}
fn has_reserved_prefix(id: &BytesN<32>) -> bool {
    parse_round(id).is_some() || is_listed(id)
}
/// (series, slot number, start) if the id is a round of a series with reused storage. Everything needed is part of the id, and `load_round` checks it against the series.
fn slot_of(id: &BytesN<32>) -> Option<(u32, u32, u64)> {
    let (series, start) = parse_round(id)?;
    let a = id.to_array();
    let (slots, len) = (a[17] as u64, u16::from_be_bytes([a[18], a[19]]) as u64 * 60);
    if slots == 0 || len == 0 {
        return None;
    }
    Some((series, ((start / len) % slots) as u32, start))
}
/// Lifetime (ledgers) of temporary entries of this market, or None if it uses permanent storage. The storage class is part of the id, so every read and write agrees on it.
fn temp_ttl(env: &Env, id: &BytesN<32>) -> Option<u32> {
    let a = id.to_array();
    let (days, until) = match parse_round(id) {
        Some((_, start)) => (a[16] as u32, core::cmp::max(start, env.ledger().timestamp()).saturating_add(2 * TEMP_MAX_SPAN_S)),
        None if is_listed(id) => (a[8] as u32, u16::from_be_bytes([a[9], a[10]]) as u64 * 86_400),
        None => return None,
    };
    if days == 0 {
        return None;
    }
    let want = (until.saturating_sub(env.ledger().timestamp()) / LEDGER_SECS).saturating_add((days * DAY) as u64);
    Some(if want > TTL_CAP as u64 { TTL_CAP } else { want as u32 })
}
fn extend_temp(env: &Env, k: &Key, ttl: u32) {
    env.storage().temporary().extend_ttl(k, ttl - DAY, ttl); // at most once a day per entry
}
fn get_series(env: &Env, n: u32) -> Result<Series, Error> {
    let k = Key::Series(n);
    let x: Series = env.storage().persistent().get(&k).ok_or(Error::UnknownMarket)?;
    bump(env, &k);
    Ok(x)
}
/// The round's state if it lives in its slot.
fn slot_get(env: &Env, id: &BytesN<32>) -> Option<RoundState> {
    let (series, n, start) = slot_of(id)?;
    let k = Key::Slot(series, n);
    let x: SlotState = env.storage().temporary().get(&k)?;
    if x.0 != start {
        return None;
    }
    if let Some(ttl) = temp_ttl(env, id) { extend_temp(env, &k, ttl); }
    Some(x.1)
}
fn get_round(env: &Env, id: &BytesN<32>) -> Option<RoundState> {
    if let Some(r) = slot_get(env, id) {
        return Some(r);
    }
    let k = Key::Round(id.clone());
    if let Some(ttl) = temp_ttl(env, id) {
        let r: Option<RoundState> = env.storage().temporary().get(&k);
        if r.is_some() { extend_temp(env, &k, ttl); }
        return r;
    }
    let r: Option<RoundState> = env.storage().persistent().get(&k);
    if r.is_some() { env.storage().persistent().extend_ttl(&k, ROUND_TTL_THRESHOLD, ROUND_TTL); }
    r
}
/// Writes the state of a round where it lives: in its slot if it holds it, otherwise in its own entry.
fn put_round(env: &Env, id: &BytesN<32>, r: &RoundState) {
    if slot_get(env, id).is_some() {
        if let (Some((series, n, start)), Some(ttl)) = (slot_of(id), temp_ttl(env, id)) {
            let k = Key::Slot(series, n);
            env.storage().temporary().set(&k, &SlotState(start, r.clone()));
            extend_temp(env, &k, ttl);
            return;
        }
    }
    let k = Key::Round(id.clone());
    if let Some(ttl) = temp_ttl(env, id) {
        env.storage().temporary().set(&k, r);
        extend_temp(env, &k, ttl);
        return;
    }
    env.storage().persistent().set(&k, r);
    env.storage().persistent().extend_ttl(&k, ROUND_TTL_THRESHOLD, ROUND_TTL);
}
/// A final round whose slot may be taken over: every claim is settled. Either the whole collateral has been paid (all claims together equal the collateral, so a remaining holder can only hold worthless shares),
/// or every share has been redeemed (then only rounding dust is left).
fn slot_is_free(r: &RoundState) -> bool {
    r.0 != Status::Active as u32 && (r.2 == r.3 || r.5 == 2 * r.2)
}
/// First trade of a round: decides ONCE where it lives, for good. A busy slot never blocks trading: the round then gets its own entry, as without reuse.
/// Unswept fees and rounding dust of the slot's old round are carried into the new round's fees, so every unit in the contract stays accounted for.
fn open_round(env: &Env, id: &BytesN<32>, metadata_hash: BytesN<32>) -> RoundState {
    let mut st = RoundState(Status::Active as u32, 0, 0, 0, 0, 0);
    MarketCreated { id: id.clone(), metadata_hash }.publish(env); // the round appears in the same event stream as every other market
    if let (Some((series, n, start)), Some(ttl)) = (slot_of(id), temp_ttl(env, id)) {
        let k = Key::Slot(series, n);
        let old: Option<SlotState> = env.storage().temporary().get(&k);
        let free = match &old {
            None => true,
            Some(o) => slot_is_free(&o.1),
        };
        if free {
            if let Some(o) = old { st.4 = o.1.4 + (o.1.2 - o.1.3); }
            env.storage().temporary().set(&k, &SlotState(start, st.clone()));
            extend_temp(env, &k, ttl);
            return st;
        }
    }
    put_round(env, id, &st);
    st
}
/// Must run before any share of a round is written: the place of the shares follows the place of the round.
fn ensure_open(env: &Env, id: &BytesN<32>, m: &Market) {
    if parse_round(id).is_some() && get_round(env, id).is_none() {
        open_round(env, id, m.metadata_hash.clone());
    }
}
fn note_redeemed(env: &Env, id: &BytesN<32>, shares: i128) {
    if shares > 0 && slot_of(id).is_some() {
        if let Some(r) = get_round(env, id) { put_round(env, id, &RoundState(r.0, r.1, r.2, r.3, r.4, r.5 + shares)); }
    }
}
fn get_listed(env: &Env, id: &BytesN<32>) -> Option<ListedState> {
    let k = Key::Listed(id.clone());
    if let Some(ttl) = temp_ttl(env, id) {
        let r: Option<ListedState> = env.storage().temporary().get(&k);
        if r.is_some() { extend_temp(env, &k, ttl); }
        return r;
    }
    let r: Option<ListedState> = env.storage().persistent().get(&k);
    if r.is_some() { env.storage().persistent().extend_ttl(&k, ROUND_TTL_THRESHOLD, ROUND_TTL); }
    r
}
fn put_listed(env: &Env, id: &BytesN<32>, r: &ListedState) {
    let k = Key::Listed(id.clone());
    if let Some(ttl) = temp_ttl(env, id) {
        env.storage().temporary().set(&k, r);
        extend_temp(env, &k, ttl);
        return;
    }
    env.storage().persistent().set(&k, r);
    // Rent is prepaid in short steps (every use extends it). A market nobody touches for longer is ARCHIVED, never deleted: the next transaction that needs it restores it.
    env.storage().persistent().extend_ttl(&k, ROUND_TTL_THRESHOLD, ROUND_TTL);
}
fn listed_market(env: &Env, id: &BytesN<32>, r: &ListedState) -> Market {
    let one = PAYOUT_SCALE as u32;
    let status = if r.0 == Status::Active as u32 { Status::Active } else if r.0 == Status::Resolved as u32 { Status::Resolved } else { Status::Void };
    let payout = if status == Status::Active { None } else { Some(Vec::from_array(env, [r.1, one - r.1])) };
    // The id itself commits to all rules including the metadata, so it stands in for the metadata hash (the event of the opening carries the real one).
    Market { metadata_hash: id.clone(), market_type: 0, cutoff: r.5, resolve_not_before: r.6, void_after: r.7, void_payout: Vec::from_array(env, [r.8, one - r.8]), status, payout, sets: r.2, locked: r.2, paid: r.3, taker_fee_bps: r.9, maker_fee_bps: r.10 }
}
fn listed_id_of(env: &Env, x: &ListedRules) -> Result<BytesN<32>, Error> {
    use soroban_sdk::xdr::ToXdr;
    let day = x.void_after.checked_add(86_399).ok_or(Error::BadRules)? / 86_400;
    if day > u16::MAX as u64 || x.keep_days > MAX_KEEP_DAYS {
        return Err(Error::BadRules);
    }
    let h = env.crypto().sha256(&x.clone().to_xdr(env)).to_array();
    let mut a = [0u8; 32];
    a[..8].copy_from_slice(&LISTED_PREFIX);
    a[8] = x.keep_days as u8;
    a[9..11].copy_from_slice(&(day as u16).to_be_bytes());
    a[11..].copy_from_slice(&h[..21]);
    Ok(BytesN::from_array(env, &a))
}
/// Opens a listed market from its rules. Anyone may do it (the caller pays the storage): the id leaves no choice about the content. Opening twice changes nothing.
fn open_listed(env: &Env, x: &ListedRules) -> Result<BytesN<32>, Error> {
    let id = listed_id_of(env, x)?;
    if get_listed(env, &id).is_some() {
        return Ok(id);
    }
    let now = env.ledger().timestamp();
    if x.taker_fee_bps > MAX_FEE_BPS || x.maker_fee_bps > MAX_FEE_BPS {
        return Err(Error::BadFee);
    }
    let max_delay = if x.keep_days == 0 { MAX_LISTED_VOID_DELAY_PERMANENT_S } else { MAX_LISTED_VOID_DELAY_S };
    if !(now < x.cutoff && x.cutoff < x.void_after && x.resolve_not_before < x.void_after) || x.void_after - x.cutoff > max_delay {
        return Err(Error::BadTiming);
    }
    if x.void_payout_yes as i128 > PAYOUT_SCALE || (x.keep_days != 0 && x.keep_days < MIN_KEEP_DAYS) {
        return Err(Error::BadRules);
    }
    // Temporary storage must be able to outlive the last deadline by keep_days; a market too far in the future needs permanent storage.
    if x.keep_days != 0 && (x.void_after - now + 86_400) / LEDGER_SECS + (x.keep_days * DAY) as u64 > TTL_CAP as u64 {
        return Err(Error::HorizonTooFar);
    }
    put_listed(env, &id, &ListedState(Status::Active as u32, 0, 0, 0, 0, x.cutoff, x.resolve_not_before, x.void_after, x.void_payout_yes, x.taker_fee_bps, x.maker_fee_bps));
    MarketCreated { id: id.clone(), metadata_hash: x.metadata_hash.clone() }.publish(env);
    Ok(id)
}
fn load_round(env: &Env, id: &BytesN<32>, n: u32, start: u64) -> Result<Market, Error> {
    let x = get_series(env, n)?;
    let a = id.to_array();
    if a[16] as u32 != x.keep_days || a[17] as u32 != x.slots || a[18..20] != (if x.slots > 0 { (x.length_s / 60) as u16 } else { 0 }).to_be_bytes() || a[20..24] != [0u8; 4] || start < x.first_start || (start - x.first_start) % x.length_s != 0 {
        return Err(Error::UnknownMarket);
    }
    let end = start.checked_add(x.length_s).ok_or(Error::UnknownMarket)?;
    let void_after = end.checked_add(x.void_delay_s).ok_or(Error::UnknownMarket)?;
    let cutoff = end - x.close_before_s;
    let r = match get_round(env, id) {
        Some(r) => r,
        None => {
            // Not traded yet: it exists by rule, but only while it may still be opened. After its cutoff an untraded round simply never existed, so nothing is ever written for it.
            let now = env.ledger().timestamp();
            if start > x.last_start || start > now.saturating_add(x.open_ahead_s) || now >= cutoff {
                return Err(Error::UnknownMarket);
            }
            RoundState(Status::Active as u32, 0, 0, 0, 0, 0)
        }
    };
    let half = (PAYOUT_SCALE / 2) as u32;
    let status = if r.0 == Status::Active as u32 { Status::Active } else if r.0 == Status::Resolved as u32 { Status::Resolved } else { Status::Void };
    let payout = if status == Status::Active { None } else { Some(Vec::from_array(env, [r.1, PAYOUT_SCALE as u32 - r.1])) };
    Ok(Market { metadata_hash: x.metadata_hash, market_type: x.market_type, cutoff, resolve_not_before: end, void_after, void_payout: Vec::from_array(env, [half, half]), status, payout, sets: r.2, locked: r.2, paid: r.3, taker_fee_bps: x.taker_fee_bps, maker_fee_bps: x.maker_fee_bps })
}
fn load(env: &Env, id: &BytesN<32>) -> Result<Market, Error> {
    if let Some((n, start)) = parse_round(id) {
        return load_round(env, id, n, start);
    }
    if is_listed(id) {
        let r = get_listed(env, id).ok_or(Error::UnknownMarket)?;
        return Ok(listed_market(env, id, &r));
    }
    let k = Key::Market(id.clone());
    let m: Market = env.storage().persistent().get(&k).ok_or(Error::UnknownMarket)?;
    bump_to(env, &k, ttl_for(env, &m));
    Ok(m)
}
fn save(env: &Env, id: &BytesN<32>, m: &Market) {
    // `sets` and `locked` always move together, so one number is stored. The unswept fees live in the same entry and are carried over, whatever `m` was loaded from.
    let py = match &m.payout { Some(p) => p.get(0).unwrap(), None => 0 };
    if is_listed(id) {
        if let Some(r) = get_listed(env, id) { put_listed(env, id, &ListedState(m.status as u32, py, m.locked, m.paid, r.4, r.5, r.6, r.7, r.8, r.9, r.10)); }
        return;
    }
    if has_reserved_prefix(id) {
        let r = match get_round(env, id) { Some(r) => r, None => open_round(env, id, m.metadata_hash.clone()) };
        put_round(env, id, &RoundState(m.status as u32, py, m.locked, m.paid, r.4, r.5));
        return;
    }
    let k = Key::Market(id.clone());
    env.storage().persistent().set(&k, m);
    bump_to(env, &k, ttl_for(env, m));
}
/// Fees booked in one market or round and not yet swept.
fn market_fees(env: &Env, id: &BytesN<32>) -> i128 {
    if is_listed(id) {
        return get_listed(env, id).map(|r| r.4).unwrap_or(0);
    }
    if has_reserved_prefix(id) {
        return get_round(env, id).map(|r| r.4).unwrap_or(0);
    }
    env.storage().persistent().get(&Key::MarketFees(id.clone())).unwrap_or(0)
}
/// Takes the booked fees out of a market's entry; the caller must put them into the pool.
fn clear_fees(env: &Env, id: &BytesN<32>) -> i128 {
    let f = market_fees(env, id);
    if f <= 0 {
        return 0;
    }
    if is_listed(id) {
        if let Some(r) = get_listed(env, id) { put_listed(env, id, &ListedState(r.0, r.1, r.2, r.3, 0, r.5, r.6, r.7, r.8, r.9, r.10)); }
    } else if let Some(r) = get_round(env, id) {
        put_round(env, id, &RoundState(r.0, r.1, r.2, r.3, 0, r.5));
    } else {
        let k = Key::MarketFees(id.clone());
        env.storage().persistent().set(&k, &0i128);
        bump(env, &k);
    }
    f
}
/// Moves booked fees into the withdrawable pool: bookkeeping between two fee entries, no token and no user balance is touched.
fn sweep_into_pool(env: &Env, f: i128) {
    if f > 0 {
        let k = Key::Fees;
        let cur: i128 = env.storage().persistent().get(&k).unwrap_or(0);
        env.storage().persistent().set(&k, &(cur + f));
        bump(env, &k);
    }
}
fn pos(a: i128) -> Result<(), Error> {
    if a > 0 { Ok(()) } else { Err(Error::BadAmount) }
}
fn check_payout(v: &Vec<u32>) -> Result<(), Error> {
    if v.len() != 2 {
        return Err(Error::BadPayout);
    }
    if v.get(0).unwrap() as i128 + v.get(1).unwrap() as i128 != PAYOUT_SCALE {
        return Err(Error::BadPayout);
    }
    Ok(())
}
fn issuing_open(env: &Env, m: &Market) -> Result<(), Error> {
    if m.status != Status::Active {
        return Err(Error::NotActive);
    }
    if env.ledger().timestamp() >= m.cutoff {
        return Err(Error::TradingClosed);
    }
    Ok(())
}
fn finalize_void(env: &Env, id: &BytesN<32>, m: &mut Market, by_resolver: bool) {
    m.payout = Some(m.void_payout.clone());
    m.status = Status::Void;
    save(env, id, m);
    MarketVoided { id: id.clone(), by_resolver }.publish(env);
}

fn oracle_rule_of(env: &Env, id: &BytesN<32>) -> Option<OracleRule> {
    let (n, _) = parse_round(id)?;
    let k = Key::Oracle(n);
    let r: Option<OracleRule> = env.storage().persistent().get(&k);
    if r.is_some() { bump(env, &k); }
    r
}
/// Every power of the resolver goes through this check.
fn not_oracle(env: &Env, id: &BytesN<32>) -> Result<(), Error> {
    if oracle_rule_of(env, id).is_some() { Err(Error::OracleDecides) } else { Ok(()) }
}
/// One price of exactly this moment. Anything else (missing, other time, not positive, the oracle call fails) is "no price", never a guess.
fn price_at(o: &OracleClient, coin: &Symbol, t: u64) -> Option<i128> {
    match o.try_price(&Asset::Other(coin.clone()), &t) {
        Ok(Ok(Some(p))) if p.timestamp == t && p.price > 0 => Some(p.price),
        _ => None,
    }
}
/// What one YES share pays by the oracle's prices: compares end/start of both coins by cross-multiplying, so nothing is rounded.
fn oracle_outcome(env: &Env, id: &BytesN<32>, x: &OracleRule, start: u64, end: u64) -> Option<u32> {
    let o = OracleClient::new(env, &x.oracle);
    let (ys, ye, ns, ne) = (price_at(&o, &x.yes, start)?, price_at(&o, &x.yes, end)?, price_at(&o, &x.no, start)?, price_at(&o, &x.no, end)?);
    let (y, n) = (ye.checked_mul(ns)?, ne.checked_mul(ys)?);
    DecidedByOracle { id: id.clone(), yes_start: ys, yes_end: ye, no_start: ns, no_end: ne }.publish(env);
    Some(if y > n { PAYOUT_SCALE as u32 } else if y < n { 0 } else { (PAYOUT_SCALE / 2) as u32 })
}
/// Writes the result of an open round (same state change as in `resolve_rounds`) and moves its fees into the pool.
fn finish_round(env: &Env, id: &BytesN<32>, payout_yes: u32) -> Result<(), Error> {
    let st = get_round(env, id).ok_or(Error::UnknownMarket)?;
    put_round(env, id, &RoundState(Status::Resolved as u32, payout_yes, st.2, st.3, 0, st.5));
    sweep_into_pool(env, st.4);
    MarketResolved { id: id.clone(), payout: Vec::from_array(env, [payout_yes, PAYOUT_SCALE as u32 - payout_yes]) }.publish(env);
    Ok(())
}

fn ceil_div(a: i128, b: i128) -> i128 { (a + b - 1) / b }
fn put_u64(b: &mut Bytes, v: u64) { b.extend_from_slice(&v.to_be_bytes()); }

/// The exact message a user signs; built by the contract so the matcher cannot substitute another.
fn order_message(env: &Env, o: &Order, key: &BytesN<32>) -> Bytes {
    let mut m = Bytes::new(env);
    m.extend_from_slice(b"PMORDER3");
    m.extend_from_slice(&env.ledger().network_id().to_array());
    m.append(&env.current_contract_address().to_xdr(env));
    m.extend_from_slice(&o.market_id.to_array());
    m.extend_from_slice(&key.to_array());
    m.extend_from_slice(&[o.outcome as u8, o.side as u8]);
    put_u64(&mut m, o.price);
    m.extend_from_slice(&o.qty.to_be_bytes());
    put_u64(&mut m, o.expiry);
    put_u64(&mut m, o.nonce);
    m.extend_from_slice(&o.max_fee.to_be_bytes());
    m.extend_from_slice(&o.flags.to_be_bytes());
    m
}
fn order_hash(env: &Env, so: &SignedOrder) -> Result<(BytesN<32>, Bytes, BytesN<32>), Error> {
    let key: BytesN<32> = env.storage().persistent().get(&Key::TradingKey(so.order.maker.clone())).ok_or(Error::NoTradingKey)?;
    let msg = order_message(env, &so.order, &key);
    let h = env.crypto().sha256(&msg).to_bytes();
    Ok((h, msg, key))
}
/// Full authorization of one signed order. Returns its hash.
fn authorize(env: &Env, so: &SignedOrder, market: &BytesN<32>) -> Result<BytesN<32>, Error> {
    let o = &so.order;
    if o.outcome > 1 || o.side > 1 || o.qty <= 0 || o.price == 0 || (o.price as i128) >= PAYOUT_SCALE || o.market_id != *market || o.max_fee < 0 || o.flags > 1 {
        return Err(Error::BadOrder);
    }
    if env.ledger().timestamp() >= o.expiry {
        return Err(Error::OrderExpired);
    }
    let min: u64 = env.storage().persistent().get(&Key::MinNonce(o.maker.clone())).unwrap_or(0);
    if o.nonce < min {
        return Err(Error::OrderCancelled);
    }
    let (h, msg, key) = order_hash(env, so)?;
    if env.storage().persistent().has(&Key::Cancelled(h.clone())) {
        return Err(Error::OrderCancelled);
    }
    env.crypto().ed25519_verify(&key, &msg, &so.sig); // traps on a bad signature
    Ok(h)
}
/// (filled quantity, cumulative fee paid) of an order, stored in ONE entry so fee tracking adds no storage entries per fill.
fn order_state(env: &Env, h: &BytesN<32>) -> (i128, i128) {
    env.storage().temporary().get(&Key::Filled(h.clone())).unwrap_or((0, 0))
}
fn filled_of(env: &Env, h: &BytesN<32>) -> i128 {
    order_state(env, h).0
}
/// Trading fee for `qty` shares at `price` (v6.4, D-074): rate_bps/10000 * min(p, 1-p) * qty, rounded UP per fill (the platform is never under-paid; the user's
/// signed max_fee bounds what can be charged). All integer arithmetic; qty is bounded by MAX_FILL_QTY so nothing can overflow. Splitting an order into more fills
/// can only RAISE the total (sum of ceilings >= ceiling of the sum), never lower it.
fn fee_amount(rate_bps: u32, price: u64, qty: i128) -> i128 {
    if rate_bps == 0 {
        return 0;
    }
    let p = price as i128;
    let m = if p < PAYOUT_SCALE - p { p } else { PAYOUT_SCALE - p };
    ceil_div(qty * m * rate_bps as i128, PAYOUT_SCALE * 10_000)
}
/// v6.7: every settlement of v6..v6.5 writes the single entry `Fees`, so all settlements of all markets are ONE dependent cluster and share one ledger's sequential instruction
/// limit (measured: 580M of 580M instructions, 145 fills per ledger). Fees are therefore booked per market; settlements of different markets with different accounts share no written entry.
fn add_fees(env: &Env, id: &BytesN<32>, f: i128) {
    if f > 0 {
        if is_listed(id) {
            if let Some(r) = get_listed(env, id) { put_listed(env, id, &ListedState(r.0, r.1, r.2, r.3, r.4 + f, r.5, r.6, r.7, r.8, r.9, r.10)); }
            return;
        }
        if has_reserved_prefix(id) {
            if let Some(r) = get_round(env, id) { put_round(env, id, &RoundState(r.0, r.1, r.2, r.3, r.4 + f, r.5)); } // always open here: `ensure_open` ran, or the seller holds shares
            return;
        }
        let k = Key::MarketFees(id.clone());
        let cur: i128 = env.storage().persistent().get(&k).unwrap_or(0);
        env.storage().persistent().set(&k, &(cur + f));
        bump(env, &k);
    }
}
/// v6.3 (EXPERIMENT, isolated): fill-state entries (Used, Filled) live in TEMPORARY storage for exactly as long as a replay could still be accepted.
/// A fill / further fill of an order is accepted only while `now < order.expiry` AND the market is before its cutoff (both are checked on every settlement), so the state
/// of an order/fill is needed until `min(order.expiry, market.cutoff)` and not one ledger longer. Temporary entries get the network minimum TTL for temporary storage
/// (Mainnet 1 day, Testnet 1 hour) instead of the persistent minimum (Mainnet 120 days, Testnet 7 days), they are deleted (not archived) when they expire, and they do not
/// add to the permanent ledger state. Safety margin: +25% of the remaining lifetime (ledger close times can be shorter than 5 s) + 1 hour.
/// If the horizon is further away than the maximum entry lifetime the settlement is refused (HorizonTooFar): the state could not be guaranteed to outlive the order.
fn fill_state_ttl(env: &Env, m: &Market, expiry: u64) -> Result<u32, Error> {
    let horizon = core::cmp::min(m.cutoff, expiry);
    let left = (horizon.saturating_sub(env.ledger().timestamp()) / LEDGER_SECS) as u32;
    let n = left.saturating_add(left / 4).saturating_add(720);
    if n > TTL_CAP {
        return Err(Error::HorizonTooFar);
    }
    Ok(n)
}
fn add_fill(env: &Env, h: &BytesN<32>, o: &Order, q: i128, fee: i128, m: &Market) -> Result<(), Error> {
    let (f, paid) = order_state(env, h);
    if f + q > o.qty {
        return Err(Error::Overfill);
    }
    if paid + fee > o.max_fee {
        return Err(Error::FeeCap);
    }
    let n = fill_state_ttl(env, m, o.expiry)?;
    let k = Key::Filled(h.clone());
    env.storage().temporary().set(&k, &(f + q, paid + fee));
    env.storage().temporary().extend_ttl(&k, n, n);
    Ok(())
}
fn use_fill_id(env: &Env, fill_id: &BytesN<32>, m: &Market, expiry: u64) -> Result<(), Error> {
    let k = Key::Used(fill_id.clone());
    if env.storage().temporary().has(&k) {
        return Err(Error::AlreadySettled);
    }
    let n = fill_state_ttl(env, m, expiry)?;
    env.storage().temporary().set(&k, &true);
    env.storage().temporary().extend_ttl(&k, n, n);
    Ok(())
}
fn matcher_auth(env: &Env) -> Result<(), Error> {
    let m: Address = inst(env, &Key::Matcher)?;
    m.require_auth();
    Ok(())
}

#[contractimpl]
impl PmMarket {
    pub fn version(_env: Env) -> u32 {
        VERSION
    }

    pub fn init(env: Env, admin: Address, resolver: Address, matcher: Address, collateral: Address, timelock_secs: u64) -> Result<(), Error> {
        if env.storage().instance().has(&Key::Admin) {
            return Err(Error::AlreadyInitialized);
        }
        admin.require_auth();
        env.storage().instance().set(&Key::Admin, &admin);
        env.storage().instance().set(&Key::Resolver, &resolver);
        env.storage().instance().set(&Key::Matcher, &matcher);
        env.storage().instance().set(&Key::Token, &collateral);
        env.storage().instance().set(&Key::TimelockSecs, &timelock_secs);
        Ok(())
    }

    /// Admin's only market power. Parameters and the void payout are immutable from here on.
    pub fn create_market(
        env: Env,
        id: BytesN<32>,
        metadata_hash: BytesN<32>,
        market_type: u32,
        cutoff: u64,
        resolve_not_before: u64,
        void_after: u64,
        void_payout: Vec<u32>,
        taker_fee_bps: u32,
        maker_fee_bps: u32,
    ) -> Result<(), Error> {
        let admin: Address = inst(&env, &Key::Admin)?;
        admin.require_auth();
        if has_reserved_prefix(&id) {
            return Err(Error::ReservedId);
        }
        check_payout(&void_payout)?;
        if taker_fee_bps > MAX_FEE_BPS || maker_fee_bps > MAX_FEE_BPS {
            return Err(Error::BadFee);
        }
        if !(env.ledger().timestamp() < cutoff && cutoff <= resolve_not_before && resolve_not_before < void_after) {
            return Err(Error::BadTiming);
        }
        if env.storage().persistent().has(&Key::Market(id.clone())) {
            return Err(Error::MarketExists);
        }
        let hk = Key::Hash(metadata_hash.clone());
        if env.storage().persistent().has(&hk) {
            return Err(Error::DuplicateMetadata);
        }
        env.storage().persistent().set(&hk, &id);
        bump(&env, &hk);
        save(&env, &id, &Market { metadata_hash: metadata_hash.clone(), market_type, cutoff, resolve_not_before, void_after, void_payout, status: Status::Active, payout: None, sets: 0, locked: 0, paid: 0, taker_fee_bps, maker_fee_bps });
        MarketCreated { id, metadata_hash }.publish(&env);
        Ok(())
    }

    /// v6.7: registers a recurring market ONCE. All its rounds then exist by rule and cost nothing until somebody trades them. The rules can never be changed afterwards.
    pub fn create_series(env: Env, series: u32, rules: Series) -> Result<(), Error> {
        let admin: Address = inst(&env, &Key::Admin)?;
        admin.require_auth();
        let k = Key::Series(series);
        if env.storage().persistent().has(&k) {
            return Err(Error::MarketExists);
        }
        if rules.taker_fee_bps > MAX_FEE_BPS || rules.maker_fee_bps > MAX_FEE_BPS {
            return Err(Error::BadFee);
        }
        if rules.length_s < 60 || rules.length_s > 366 * 86_400 || rules.close_before_s >= rules.length_s || rules.open_ahead_s > MAX_OPEN_AHEAD_S
            || rules.void_delay_s < MIN_VOID_DELAY_S || rules.void_delay_s > MAX_VOID_DELAY_S || rules.last_start < rules.first_start {
            return Err(Error::BadSeries);
        }
        if rules.keep_days != 0 && (rules.keep_days < MIN_KEEP_DAYS || rules.keep_days > MAX_KEEP_DAYS || rules.length_s > TEMP_MAX_SPAN_S || rules.void_delay_s > TEMP_MAX_SPAN_S) {
            return Err(Error::BadSeries);
        }
        if rules.slots != 0 && (rules.slots < 2 || rules.slots > MAX_SLOTS || rules.keep_days == 0 || rules.length_s % 60 != 0) {
            return Err(Error::BadSeries);
        }
        env.storage().persistent().set(&k, &rules);
        bump(&env, &k);
        Ok(())
    }
    /// v7.0: registers a series whose rounds are decided by an oracle contract and by nothing else. The admin cannot add, change or remove the rule of an existing series.
    pub fn create_oracle_series(env: Env, series: u32, rules: Series, rule: OracleRule) -> Result<(), Error> {
        if rules.first_start % ORACLE_STEP_S != 0 || rules.length_s % ORACLE_STEP_S != 0 || rule.yes == rule.no {
            return Err(Error::BadOracle);
        }
        match OracleClient::new(&env, &rule.oracle).try_resolution() {
            Ok(Ok(r)) if r as u64 == ORACLE_STEP_S => {}
            _ => return Err(Error::BadOracle),
        }
        Self::create_series(env.clone(), series, rules)?;
        let k = Key::Oracle(series);
        env.storage().persistent().set(&k, &rule);
        bump(&env, &k);
        Ok(())
    }
    pub fn oracle_rule(env: Env, series: u32) -> Option<OracleRule> {
        env.storage().persistent().get(&Key::Oracle(series))
    }
    /// v7.0: ANYONE finishes a traded round of an oracle series after its end. No key, no argument except the round: the contract reads the prices and decides. Returns what one YES share pays (millionths).
    /// Fails without any change while a price is missing; it can then simply be called again.
    pub fn finalize_round(env: Env, id: BytesN<32>) -> Result<u32, Error> {
        let x = oracle_rule_of(&env, &id).ok_or(Error::BadOracle)?;
        let (_, start) = parse_round(&id).ok_or(Error::UnknownMarket)?;
        let m = load(&env, &id)?;
        if m.status != Status::Active {
            return Err(Error::NotActive);
        }
        if env.ledger().timestamp() < m.resolve_not_before {
            return Err(Error::TooEarly);
        }
        let p = oracle_outcome(&env, &id, &x, start, m.resolve_not_before).ok_or(Error::NoPrice)?;
        finish_round(&env, &id, p)?;
        Ok(p)
    }
    /// Stops a series: no round starting after `last_start` can be opened any more. One way only (it can never be raised), and a round that already holds money is not affected.
    pub fn stop_series(env: Env, series: u32, last_start: u64) -> Result<(), Error> {
        let admin: Address = inst(&env, &Key::Admin)?;
        admin.require_auth();
        let mut x = get_series(&env, series)?;
        if last_start >= x.last_start {
            return Err(Error::BadSeries);
        }
        x.last_start = last_start;
        env.storage().persistent().set(&Key::Series(series), &x);
        Ok(())
    }
    pub fn series(env: Env, series: u32) -> Result<Series, Error> {
        get_series(&env, series)
    }
    /// The market id of a round of this series.
    pub fn round_id(env: Env, series: u32, start: u64) -> Result<BytesN<32>, Error> {
        let x = get_series(&env, series)?;
        let mut a = [0u8; 32];
        a[..12].copy_from_slice(&ROUND_PREFIX);
        a[12..16].copy_from_slice(&series.to_be_bytes());
        a[16] = x.keep_days as u8;
        a[17] = x.slots as u8;
        if x.slots > 0 { a[18..20].copy_from_slice(&((x.length_s / 60) as u16).to_be_bytes()); }
        a[24..].copy_from_slice(&start.to_be_bytes());
        Ok(BytesN::from_array(&env, &a))
    }
    /// The id of a listed market with these rules (nothing is stored).
    pub fn listed_id(env: Env, rules: ListedRules) -> Result<BytesN<32>, Error> {
        listed_id_of(&env, &rules)
    }
    /// Stores a listed market so that it can be traded. Anyone may call it and pays for it; the rules must give the id everybody trades on.
    pub fn open_market(env: Env, rules: ListedRules) -> Result<BytesN<32>, Error> {
        open_listed(&env, &rules)
    }
    /// `settle_batch` that first opens the listed markets whose first trade is in the batch, in the same transaction.
    pub fn settle_batch_open(env: Env, submitter: Address, rules: Vec<ListedRules>, fills: Vec<BatchFill>) -> Result<u32, Error> {
        if rules.len() > MAX_OPEN_PER_CALL {
            return Err(Error::BadBatch);
        }
        for x in rules.iter() {
            open_listed(&env, &x)?;
        }
        Self::settle_batch(env, submitter, fills)
    }
    /// Resolver: results of several rounds in ONE transaction (same powers as `resolve`, nothing more). Rounds nobody traded and rounds that already have a result are skipped, so a run can be
    /// repeated safely and can never change a result. Each finalized round's fees move into the fee pool here (no further trade is possible), which saves a separate collection per round.
    pub fn resolve_rounds(env: Env, results: Vec<RoundResult>) -> Result<u32, Error> {
        let r: Address = inst(&env, &Key::Resolver)?;
        r.require_auth();
        if results.is_empty() || results.len() > MAX_ROUND_RESULTS {
            return Err(Error::BadBatch);
        }
        let (mut done, mut fees) = (0u32, 0i128);
        for x in results.iter() {
            if !has_reserved_prefix(&x.id) {
                return Err(Error::BadBatch);
            }
            if x.payout_yes as i128 > PAYOUT_SCALE {
                return Err(Error::BadPayout);
            }
            if is_listed(&x.id) {
                let mut m = match load(&env, &x.id) { Ok(m) => m, Err(_) => continue };
                if m.status != Status::Active {
                    continue;
                }
                if env.ledger().timestamp() < m.resolve_not_before {
                    return Err(Error::TooEarly);
                }
                let payout = Vec::from_array(&env, [x.payout_yes, PAYOUT_SCALE as u32 - x.payout_yes]);
                m.payout = Some(payout.clone());
                m.status = Status::Resolved;
                save(&env, &x.id, &m);
                fees += clear_fees(&env, &x.id);
                MarketResolved { id: x.id.clone(), payout }.publish(&env);
                done += 1;
                continue;
            }
            let st = match get_round(&env, &x.id) { Some(st) => st, None => continue };
            if st.0 != Status::Active as u32 {
                continue;
            }
            not_oracle(&env, &x.id)?;
            let m = load(&env, &x.id)?;
            if env.ledger().timestamp() < m.resolve_not_before {
                return Err(Error::TooEarly);
            }
            fees += st.4;
            put_round(&env, &x.id, &RoundState(Status::Resolved as u32, x.payout_yes, st.2, st.3, 0, st.5));
            MarketResolved { id: x.id.clone(), payout: Vec::from_array(&env, [x.payout_yes, PAYOUT_SCALE as u32 - x.payout_yes]) }.publish(&env);
            done += 1;
        }
        sweep_into_pool(&env, fees);
        Ok(done)
    }

    pub fn deposit(env: Env, user: Address, amount: i128) -> Result<(), Error> {
        user.require_auth();
        pos(amount)?;
        tok(&env)?.transfer(&user, &env.current_contract_address(), &amount);
        set_bal(&env, &user, get_bal(&env, &user).checked_add(amount).ok_or(Error::BadAmount)?);
        Ok(())
    }

    // v6.5 (from v6.1): there is NO instant `withdraw`. Collateral leaves only through request_withdraw -> (WITHDRAW_DELAY_SECS) -> execute_withdraw, so the settlement
    // layer always has a public notice period to settle or invalidate every fill that depends on the balance. No operator or admin can approve, delay or block it.

    pub fn split(env: Env, user: Address, id: BytesN<32>, amount: i128) -> Result<(), Error> {
        user.require_auth();
        pos(amount)?;
        let mut m = load(&env, &id)?;
        issuing_open(&env, &m)?;
        ensure_open(&env, &id, &m);
        let b = get_bal(&env, &user);
        if b < amount {
            return Err(Error::InsufficientBalance);
        }
        set_bal(&env, &user, b - amount);
        set_sh(&env, &id, &user, 0, get_sh(&env, &id, &user, 0) + amount);
        set_sh(&env, &id, &user, 1, get_sh(&env, &id, &user, 1) + amount);
        m.sets += amount;
        m.locked += amount;
        save(&env, &id, &m);
        Ok(())
    }

    /// Allowed until finalization (including after cutoff): a complete set can always be unwound.
    pub fn merge(env: Env, user: Address, id: BytesN<32>, amount: i128) -> Result<(), Error> {
        user.require_auth();
        pos(amount)?;
        let mut m = load(&env, &id)?;
        if m.status != Status::Active {
            return Err(Error::NotActive);
        }
        let (y, n) = (get_sh(&env, &id, &user, 0), get_sh(&env, &id, &user, 1));
        if y < amount || n < amount {
            return Err(Error::InsufficientShares);
        }
        set_sh(&env, &id, &user, 0, y - amount);
        set_sh(&env, &id, &user, 1, n - amount);
        m.sets -= amount;
        m.locked -= amount;
        save(&env, &id, &m);
        set_bal(&env, &user, get_bal(&env, &user) + amount);
        Ok(())
    }

    pub fn transfer_shares(env: Env, from: Address, to: Address, id: BytesN<32>, outcome: u32, amount: i128) -> Result<(), Error> {
        from.require_auth();
        pos(amount)?;
        if outcome > 1 {
            return Err(Error::BadOutcome);
        }
        let m = load(&env, &id)?;
        issuing_open(&env, &m)?;
        let f = get_sh(&env, &id, &from, outcome);
        if f < amount {
            return Err(Error::InsufficientShares);
        }
        set_sh(&env, &id, &from, outcome, f - amount);
        set_sh(&env, &id, &to, outcome, get_sh(&env, &id, &to, outcome) + amount);
        Ok(())
    }

    pub fn resolve(env: Env, id: BytesN<32>, payout: Vec<u32>) -> Result<(), Error> {
        let r: Address = inst(&env, &Key::Resolver)?;
        r.require_auth();
        not_oracle(&env, &id)?;
        let mut m = load(&env, &id)?;
        if m.status != Status::Active {
            return Err(Error::NotActive);
        }
        if env.ledger().timestamp() < m.resolve_not_before {
            return Err(Error::TooEarly);
        }
        check_payout(&payout)?;
        m.payout = Some(payout.clone());
        m.status = Status::Resolved;
        save(&env, &id, &m);
        MarketResolved { id, payout }.publish(&env);
        Ok(())
    }

    /// Exceptional void by the resolver: ONLY the payout committed at creation, ONLY after the cutoff.
    pub fn void_by_resolver(env: Env, id: BytesN<32>) -> Result<(), Error> {
        let r: Address = inst(&env, &Key::Resolver)?;
        r.require_auth();
        not_oracle(&env, &id)?;
        let mut m = load(&env, &id)?;
        if m.status != Status::Active {
            return Err(Error::NotActive);
        }
        if env.ledger().timestamp() < m.cutoff {
            return Err(Error::TooEarly);
        }
        finalize_void(&env, &id, &mut m, true);
        Ok(())
    }

    /// Permissionless backstop: after `void_after` anyone can void an unresolved market.
    pub fn void_expired(env: Env, id: BytesN<32>) -> Result<(), Error> {
        let mut m = load(&env, &id)?;
        if m.status != Status::Active {
            return Err(Error::NotActive);
        }
        if env.ledger().timestamp() < m.void_after {
            return Err(Error::TooEarly);
        }
        // v7.0: a loser cannot turn a decided round into a 50/50 by waiting: while the oracle still has the prices, they decide.
        if let (Some(x), Some((_, start))) = (oracle_rule_of(&env, &id), parse_round(&id)) {
            if let Some(p) = oracle_outcome(&env, &id, &x, start, m.resolve_not_before) {
                return finish_round(&env, &id, p);
            }
        }
        finalize_void(&env, &id, &mut m, false);
        Ok(())
    }

    pub fn redeem(env: Env, user: Address, id: BytesN<32>) -> Result<i128, Error> {
        user.require_auth();
        let mut m = load(&env, &id)?;
        let payout = m.payout.clone().ok_or(Error::NotFinalized)?;
        let (y, n) = (get_sh(&env, &id, &user, 0), get_sh(&env, &id, &user, 1));
        if y == 0 && n == 0 {
            return Err(Error::NothingToRedeem);
        }
        // One floor over the combined claim (not one per outcome): a complete-set holder on an exact tie loses nothing.
        let amount = (y * (payout.get(0).unwrap() as i128) + n * (payout.get(1).unwrap() as i128)) / PAYOUT_SCALE;
        set_sh(&env, &id, &user, 0, 0);
        set_sh(&env, &id, &user, 1, 0);
        note_redeemed(&env, &id, y + n);
        m.paid += amount;
        if m.paid > m.locked {
            return Err(Error::InsufficientBalance); // unreachable by construction; fail closed
        }
        save(&env, &id, &m);
        set_bal(&env, &user, get_bal(&env, &user) + amount);
        Ok(amount)
    }
    /// Automatic payout (v6.7): anyone may trigger it for a FINALIZED market, and it can only move each listed user's own claim into that same user's own internal balance.
    /// Same arithmetic and same state change as `redeem`; no token leaves the contract, no recipient or amount can be chosen. Users without shares (or already paid) are skipped, so a payout run can be repeated safely.
    /// Returns the total credited.
    pub fn redeem_for(env: Env, id: BytesN<32>, users: Vec<Address>) -> Result<i128, Error> {
        if users.is_empty() || users.len() > MAX_PAYOUT_USERS {
            return Err(Error::BadBatch);
        }
        let mut m = load(&env, &id)?;
        let payout = m.payout.clone().ok_or(Error::NotFinalized)?;
        let (py, pn) = (payout.get(0).unwrap() as i128, payout.get(1).unwrap() as i128);
        let (mut total, mut shares) = (0i128, 0i128);
        for user in users.iter() {
            let (y, n) = (get_sh(&env, &id, &user, 0), get_sh(&env, &id, &user, 1));
            if y == 0 && n == 0 {
                continue;
            }
            let amount = (y * py + n * pn) / PAYOUT_SCALE;
            set_sh(&env, &id, &user, 0, 0);
            set_sh(&env, &id, &user, 1, 0);
            shares += y + n;
            m.paid += amount;
            if m.paid > m.locked {
                return Err(Error::InsufficientBalance); // unreachable by construction; fail closed (the whole call reverts)
            }
            if amount > 0 {
                set_bal(&env, &user, get_bal(&env, &user) + amount);
            }
            total += amount;
            PaidOut { user, id: id.clone(), amount }.publish(&env);
        }
        note_redeemed(&env, &id, shares);
        save(&env, &id, &m);
        Ok(total)
    }

    /// Permissionless TTL maintenance for a market entry.
    pub fn bump_market(env: Env, id: BytesN<32>) -> Result<(), Error> {
        let m = load(&env, &id)?;
        if !has_reserved_prefix(&id) { bump_to(&env, &Key::Hash(m.metadata_hash.clone()), ttl_for(&env, &m)); }
        env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
        Ok(())
    }

    /// Permissionless TTL maintenance for one user's entries in one market (balance and both share entries, only if they exist).
    /// Changes no value; anyone may pay the rent.
    pub fn bump_user(env: Env, user: Address, id: BytesN<32>) -> Result<(), Error> {
        let m = load(&env, &id)?;
        let to = ttl_for(&env, &m);
        let p = env.storage().persistent();
        let kb = Key::Bal(user.clone());
        if p.has(&kb) { bump_to(&env, &kb, to); }
        for o in 0..2u32 {
            if temp_ttl(&env, &id).is_some() { get_sh(&env, &id, &user, o); continue; } // reading extends
            let ks = Key::Shares(id.clone(), user.clone(), o);
            if p.has(&ks) { bump_to(&env, &ks, to); }
        }
        if !has_reserved_prefix(&id) { bump_to(&env, &Key::Hash(m.metadata_hash.clone()), to); }
        env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
        Ok(())
    }

    // ---- trading: keys, cancellation, settlement ----
    /// Binds an ed25519 trading key to the user (user auth). A key belongs to one user only; re-registering rotates it.
    pub fn register_key(env: Env, user: Address, key: BytesN<32>) -> Result<(), Error> {
        user.require_auth();
        inst::<Address>(&env, &Key::Admin)?;
        let ko = Key::KeyOwner(key.clone());
        if let Some(owner) = env.storage().persistent().get::<Key, Address>(&ko) {
            if owner != user {
                return Err(Error::KeyTaken);
            }
        }
        let kt = Key::TradingKey(user.clone());
        if let Some(old) = env.storage().persistent().get::<Key, BytesN<32>>(&kt) {
            env.storage().persistent().remove(&Key::KeyOwner(old));
        }
        env.storage().persistent().set(&kt, &key);
        bump(&env, &kt);
        env.storage().persistent().set(&ko, &user);
        bump(&env, &ko);
        Ok(())
    }
    pub fn trading_key(env: Env, user: Address) -> Option<BytesN<32>> {
        env.storage().persistent().get(&Key::TradingKey(user))
    }

    /// Cancels one order (maker auth). Takes effect immediately for every later settlement.
    pub fn cancel_order(env: Env, maker: Address, order: Order) -> Result<(), Error> {
        maker.require_auth();
        if order.maker != maker {
            return Err(Error::BadOrder);
        }
        let so = SignedOrder { order, sig: BytesN::from_array(&env, &[0u8; 64]) };
        let (h, _, _) = order_hash(&env, &so)?;
        let k = Key::Cancelled(h);
        env.storage().persistent().set(&k, &true);
        bump(&env, &k);
        Ok(())
    }
    /// Invalidates every order of the maker with nonce < n.
    pub fn cancel_all_before(env: Env, maker: Address, n: u64) -> Result<(), Error> {
        maker.require_auth();
        let k = Key::MinNonce(maker);
        let cur: u64 = env.storage().persistent().get(&k).unwrap_or(0);
        if n > cur {
            env.storage().persistent().set(&k, &n);
        }
        bump(&env, &k);
        Ok(())
    }
    pub fn filled(env: Env, order_hash: BytesN<32>) -> i128 {
        filled_of(&env, &order_hash)
    }
    pub fn order_hash(env: Env, order: Order) -> Result<BytesN<32>, Error> {
        let so = SignedOrder { order, sig: BytesN::from_array(&env, &[0u8; 64]) };
        Ok(order_hash(&env, &so)?.0)
    }
    /// Cumulative trading fee an order has paid so far.
    pub fn fee_paid(env: Env, order_hash: BytesN<32>) -> i128 {
        order_state(&env, &order_hash).1
    }
    /// Collected trading fees not yet withdrawn. Dedicated accounting: never part of any market's locked collateral or of any user balance.
    pub fn fee_pool(env: Env) -> i128 {
        env.storage().persistent().get(&Key::Fees).unwrap_or(0)
    }
    /// Fees booked in one market and not yet swept (v6.7). Total collected and not withdrawn = `fee_pool()` + the sum of `fee_pool_of` over all markets.
    pub fn fee_pool_of(env: Env, id: BytesN<32>) -> i128 {
        market_fees(&env, &id)
    }
    /// Admin moves one market's booked fees into the withdrawable pool. Pure bookkeeping between two fee entries: no token moves, no user balance or collateral is touched.
    pub fn collect_fees(env: Env, id: BytesN<32>) -> Result<i128, Error> {
        let admin: Address = inst(&env, &Key::Admin)?;
        admin.require_auth();
        let f = clear_fees(&env, &id);
        if f <= 0 {
            return Err(Error::NoFees);
        }
        sweep_into_pool(&env, f);
        Ok(f)
    }
    /// Admin withdraws collected fees (only up to the fee pool, so it can never reach user balances or the collateral backing outstanding shares).
    pub fn withdraw_fees(env: Env, to: Address, amount: i128) -> Result<(), Error> {
        let admin: Address = inst(&env, &Key::Admin)?;
        admin.require_auth();
        pos(amount)?;
        let k = Key::Fees;
        let cur: i128 = env.storage().persistent().get(&k).unwrap_or(0);
        if cur < amount {
            return Err(Error::NoFees);
        }
        env.storage().persistent().set(&k, &(cur - amount));
        bump(&env, &k);
        tok(&env)?.transfer(&env.current_contract_address(), &to, &amount);
        Ok(())
    }
    pub fn fill_used(env: Env, fill_id: BytesN<32>) -> bool {
        env.storage().temporary().has(&Key::Used(fill_id))
    }

    /// Same outcome: the buyer pays the seller ceil(qty*price/S) collateral for qty shares.
    pub fn settle_trade(env: Env, fill_id: BytesN<32>, buy: SignedOrder, sell: SignedOrder, qty: i128, price: u64, taker: u32) -> Result<i128, Error> {
        matcher_auth(&env)?;
        do_trade(env, fill_id, buy, sell, qty, price, taker)
    }

    /// Buy Yes x Buy No: a new complete set is minted for the pair. The Yes buyer pays ceil(qty*p/S), the No buyer the rest of qty.
    pub fn settle_mint(env: Env, fill_id: BytesN<32>, buy_yes: SignedOrder, buy_no: SignedOrder, qty: i128, price_yes: u64, taker: u32) -> Result<(), Error> {
        matcher_auth(&env)?;
        do_mint(env, fill_id, buy_yes, buy_no, qty, price_yes, taker)
    }

    /// Sell Yes x Sell No: the pair's shares are burned as a complete set and qty collateral is released to them.
    pub fn settle_merge(env: Env, fill_id: BytesN<32>, sell_yes: SignedOrder, sell_no: SignedOrder, qty: i128, price_yes: u64, taker: u32) -> Result<(), Error> {
        matcher_auth(&env)?;
        do_merge(env, fill_id, sell_yes, sell_no, qty, price_yes, taker)
    }


    // ---- v5: atomic batch settlement and additional submitter accounts ----

    /// Settles up to MAX_BATCH fills atomically: every fill passes exactly the checks of the single-fill functions
    /// (signatures, limits, expiry, cancellation, overfill, replay, balances, cutoff); if ANY fill fails the whole call reverts and nothing is applied.
    /// `submitter` must be the matcher or an admin-approved submitter. A submitter has exactly the power of the matcher: it can order/censor but
    /// can never exceed what users signed.
    pub fn settle_batch(env: Env, submitter: Address, fills: Vec<BatchFill>) -> Result<u32, Error> {
        submitter.require_auth();
        let primary: Address = inst(&env, &Key::Matcher)?;
        if submitter != primary {
            let list: Vec<Address> = env.storage().instance().get(&Key::Submitters).unwrap_or(Vec::new(&env));
            if !list.contains(&submitter) {
                return Err(Error::NotSubmitter);
            }
        }
        let n = fills.len();
        if n == 0 || n > MAX_BATCH {
            return Err(Error::BadBatch);
        }
        for f in fills.iter() {
            match f.kind {
                0 => { do_trade(env.clone(), f.fill_id, f.a, f.b, f.qty, f.price, f.taker)?; }
                1 => do_mint(env.clone(), f.fill_id, f.a, f.b, f.qty, f.price, f.taker)?,
                2 => do_merge(env.clone(), f.fill_id, f.a, f.b, f.qty, f.price, f.taker)?,
                _ => return Err(Error::BadBatch),
            }
        }
        Ok(n)
    }
    pub fn propose_submitter(env: Env, new_submitter: Address) -> Result<(), Error> {
        let a: Address = inst(&env, &Key::Admin)?;
        a.require_auth();
        let delay: u64 = env.storage().instance().get(&Key::TimelockSecs).unwrap_or(0);
        env.storage().instance().set(&Key::PendingSubmitter, &PendingResolver { addr: new_submitter, effective_at: env.ledger().timestamp() + delay });
        Ok(())
    }
    pub fn activate_submitter(env: Env) -> Result<(), Error> {
        let p: PendingResolver = env.storage().instance().get(&Key::PendingSubmitter).ok_or(Error::NoPendingChange)?;
        if env.ledger().timestamp() < p.effective_at {
            return Err(Error::TimelockActive);
        }
        let mut list: Vec<Address> = env.storage().instance().get(&Key::Submitters).unwrap_or(Vec::new(&env));
        if !list.contains(&p.addr) {
            if list.len() >= MAX_SUBMITTERS {
                return Err(Error::BadBatch);
            }
            list.push_back(p.addr.clone());
        }
        env.storage().instance().set(&Key::Submitters, &list);
        env.storage().instance().remove(&Key::PendingSubmitter);
        Ok(())
    }
    /// Removal takes effect immediately (it can only reduce power).
    pub fn remove_submitter(env: Env, submitter: Address) -> Result<(), Error> {
        let a: Address = inst(&env, &Key::Admin)?;
        a.require_auth();
        let list: Vec<Address> = env.storage().instance().get(&Key::Submitters).unwrap_or(Vec::new(&env));
        let mut out: Vec<Address> = Vec::new(&env);
        for x in list.iter() {
            if x != submitter {
                out.push_back(x);
            }
        }
        env.storage().instance().set(&Key::Submitters, &out);
        Ok(())
    }
    pub fn submitters(env: Env) -> Vec<Address> {
        env.storage().instance().get(&Key::Submitters).unwrap_or(Vec::new(&env))
    }

    // ---- governance ----
    pub fn propose_matcher(env: Env, new_matcher: Address) -> Result<(), Error> {
        let a: Address = inst(&env, &Key::Admin)?;
        a.require_auth();
        let delay: u64 = env.storage().instance().get(&Key::TimelockSecs).unwrap_or(0);
        env.storage().instance().set(&Key::PendingMatcher, &PendingResolver { addr: new_matcher, effective_at: env.ledger().timestamp() + delay });
        Ok(())
    }
    pub fn activate_matcher(env: Env) -> Result<(), Error> {
        let p: PendingResolver = env.storage().instance().get(&Key::PendingMatcher).ok_or(Error::NoPendingChange)?;
        if env.ledger().timestamp() < p.effective_at {
            return Err(Error::TimelockActive);
        }
        env.storage().instance().set(&Key::Matcher, &p.addr);
        env.storage().instance().remove(&Key::PendingMatcher);
        Ok(())
    }
    pub fn matcher_address(env: Env) -> Result<Address, Error> {
        inst(&env, &Key::Matcher)
    }

    // ---- governance (v3) ----

    pub fn propose_admin(env: Env, new_admin: Address) -> Result<(), Error> {
        let a: Address = inst(&env, &Key::Admin)?;
        a.require_auth();
        env.storage().instance().set(&Key::PendingAdmin, &new_admin);
        Ok(())
    }
    pub fn accept_admin(env: Env) -> Result<(), Error> {
        let p: Address = env.storage().instance().get(&Key::PendingAdmin).ok_or(Error::NotPendingAdmin)?;
        p.require_auth();
        env.storage().instance().set(&Key::Admin, &p);
        env.storage().instance().remove(&Key::PendingAdmin);
        Ok(())
    }
    pub fn propose_resolver(env: Env, new_resolver: Address) -> Result<(), Error> {
        let a: Address = inst(&env, &Key::Admin)?;
        a.require_auth();
        let delay: u64 = env.storage().instance().get(&Key::TimelockSecs).unwrap_or(0);
        env.storage().instance().set(&Key::PendingResolver, &PendingResolver { addr: new_resolver, effective_at: env.ledger().timestamp() + delay });
        Ok(())
    }
    pub fn activate_resolver(env: Env) -> Result<(), Error> {
        let p: PendingResolver = env.storage().instance().get(&Key::PendingResolver).ok_or(Error::NoPendingChange)?;
        if env.ledger().timestamp() < p.effective_at {
            return Err(Error::TimelockActive);
        }
        env.storage().instance().set(&Key::Resolver, &p.addr);
        env.storage().instance().remove(&Key::PendingResolver);
        Ok(())
    }

    // ---- views ----
    pub fn market(env: Env, id: BytesN<32>) -> Result<Market, Error> {
        load(&env, &id)
    }
    pub fn balance(env: Env, user: Address) -> i128 {
        get_bal(&env, &user)
    }
    pub fn shares(env: Env, id: BytesN<32>, user: Address, outcome: u32) -> i128 {
        get_sh(&env, &id, &user, outcome)
    }
    pub fn is_trading(env: Env, id: BytesN<32>) -> Result<bool, Error> {
        let m = load(&env, &id)?;
        Ok(issuing_open(&env, &m).is_ok())
    }
    pub fn resolver_address(env: Env) -> Result<Address, Error> {
        inst(&env, &Key::Resolver)
    }
    pub fn admin_address(env: Env) -> Result<Address, Error> {
        inst(&env, &Key::Admin)
    }
}

#[contractevent]
pub struct WithdrawRequested {
    #[topic]
    pub user: Address,
    pub amount: i128,
    pub ready_at: u64,
}

#[contractimpl]
impl PmMarket {
    /// Announce a withdrawal of `amount`; executable WITHDRAW_DELAY_SECS later. Replaces any earlier request. The balance is NOT locked: fills settled during the notice period still see it.
    pub fn request_withdraw(env: Env, user: Address, amount: i128) -> Result<u64, Error> {
        user.require_auth();
        pos(amount)?;
        let ready = env.ledger().timestamp() + WITHDRAW_DELAY_SECS;
        let k = Key::WReq(user.clone());
        env.storage().persistent().set(&k, &(amount, ready));
        bump(&env, &k);
        WithdrawRequested { user, amount, ready_at: ready }.publish(&env);
        Ok(ready)
    }
    /// Pay a due request to the user's OWN wallet (never anywhere else). Pays min(requested, balance), so a request can never fail permanently; requires the user's own authorization.
    pub fn execute_withdraw(env: Env, user: Address) -> Result<i128, Error> {
        user.require_auth();
        let k = Key::WReq(user.clone());
        let (amount, ready): (i128, u64) = env.storage().persistent().get(&k).ok_or(Error::NoPendingChange)?;
        if env.ledger().timestamp() < ready {
            return Err(Error::TimelockActive);
        }
        let b = get_bal(&env, &user);
        let pay = if b < amount { b } else { amount };
        env.storage().persistent().remove(&k);
        if pay > 0 {
            set_bal(&env, &user, b - pay);
            tok(&env)?.transfer(&env.current_contract_address(), &user, &pay);
        }
        Ok(pay)
    }
    pub fn cancel_withdraw(env: Env, user: Address) -> Result<(), Error> {
        user.require_auth();
        env.storage().persistent().remove(&Key::WReq(user));
        Ok(())
    }
    pub fn withdraw_request(env: Env, user: Address) -> Option<(i128, u64)> {
        env.storage().persistent().get(&Key::WReq(user))
    }
}

#[cfg(test)]
mod shim {
    // Test-only helpers: drive the v6 test-suite through the notice period (request, advance the ledger clock, execute, restore the clock).
    use super::*;
    use soroban_sdk::testutils::Ledger as _;
    pub trait WdExt { fn withdraw(&self, u: &Address, a: &i128); fn try_withdraw(&self, u: &Address, a: &i128) -> Result<Result<(), soroban_sdk::ConversionError>, Result<Error, soroban_sdk::InvokeError>>; }
    impl<'a> WdExt for PmMarketClient<'a> {
        fn withdraw(&self, u: &Address, a: &i128) { assert_eq!(self.try_withdraw(u, a), Ok(Ok(()))); }
        fn try_withdraw(&self, u: &Address, a: &i128) -> Result<Result<(), soroban_sdk::ConversionError>, Result<Error, soroban_sdk::InvokeError>> {
            if self.balance(u) < *a { return Err(Ok(Error::InsufficientBalance)); }
            let t = self.env.ledger().timestamp();
            if let Err(e) = self.try_request_withdraw(u, a) { return Err(e); }
            self.env.ledger().set_timestamp(t + WITHDRAW_DELAY_SECS);
            let paid = self.execute_withdraw(u); self.env.ledger().set_timestamp(t); assert_eq!(paid, *a); Ok(Ok(()))
        }
    }
}

#[cfg(test)]
mod test;


fn do_trade(env: Env, fill_id: BytesN<32>, buy: SignedOrder, sell: SignedOrder, qty: i128, price: u64, taker: u32) -> Result<i128, Error> {
        pos(qty)?;
        if qty > MAX_FILL_QTY {
            return Err(Error::BadAmount);
        }
        let (b, s) = (&buy.order, &sell.order);
        if b.side != 0 || s.side != 1 || b.outcome != s.outcome || b.market_id != s.market_id {
            return Err(Error::BadOrder);
        }
        if b.maker == s.maker {
            return Err(Error::SelfTrade);
        }
        if price > b.price || price < s.price {
            return Err(Error::PriceLimit);
        }
        if taker > 1 {
            return Err(Error::BadFee);
        }
        let id = b.market_id.clone();
        let m = load(&env, &id)?;
        issuing_open(&env, &m)?;
        let (hb, hs) = (authorize(&env, &buy, &id)?, authorize(&env, &sell, &id)?);
        // fee roles: only the taker pays the taker rate, the other side the maker rate; a maker-only order can never be the taker
        let buy_is_taker = taker == 0;
        if (if buy_is_taker { b.flags } else { s.flags }) & 1 == 1 {
            return Err(Error::BadFee);
        }
        use_fill_id(&env, &fill_id, &m, core::cmp::min(b.expiry, s.expiry))?;
        let cost = ceil_div(qty * price as i128, PAYOUT_SCALE);
        let fee_b = fee_amount(if buy_is_taker { m.taker_fee_bps } else { m.maker_fee_bps }, price, qty);
        let fee_s = core::cmp::min(fee_amount(if buy_is_taker { m.maker_fee_bps } else { m.taker_fee_bps }, price, qty), cost);
        add_fill(&env, &hb, b, qty, fee_b, &m)?;
        add_fill(&env, &hs, s, qty, fee_s, &m)?;
        let bb = get_bal(&env, &b.maker);
        if bb < cost + fee_b {
            return Err(Error::InsufficientBalance);
        }
        let ss = get_sh(&env, &id, &s.maker, b.outcome);
        if ss < qty {
            return Err(Error::InsufficientShares);
        }
        set_bal(&env, &b.maker, bb - cost - fee_b); // the buyer pays the fee ON TOP of the purchase
        set_bal(&env, &s.maker, get_bal(&env, &s.maker) + cost - fee_s); // the seller's fee is DEDUCTED from the proceeds
        add_fees(&env, &id, fee_b + fee_s);
        set_sh(&env, &id, &s.maker, b.outcome, ss - qty);
        set_sh(&env, &id, &b.maker, b.outcome, get_sh(&env, &id, &b.maker, b.outcome) + qty);
        Fill { id, fill_id, kind: 0, qty, price, fees: fee_b + fee_s }.publish(&env);
        Ok(cost)
}

fn do_mint(env: Env, fill_id: BytesN<32>, buy_yes: SignedOrder, buy_no: SignedOrder, qty: i128, price_yes: u64, taker: u32) -> Result<(), Error> {
        pos(qty)?;
        if qty > MAX_FILL_QTY {
            return Err(Error::BadAmount);
        }
        let (y, n) = (&buy_yes.order, &buy_no.order);
        if y.side != 0 || n.side != 0 || y.outcome != 0 || n.outcome != 1 || y.market_id != n.market_id {
            return Err(Error::BadOrder);
        }
        if y.maker == n.maker {
            return Err(Error::SelfTrade);
        }
        let price_no = PAYOUT_SCALE - price_yes as i128;
        if price_yes == 0 || price_no <= 0 || price_yes > y.price || price_no > n.price as i128 {
            return Err(Error::PriceLimit);
        }
        if taker > 1 {
            return Err(Error::BadFee);
        }
        let id = y.market_id.clone();
        let mut m = load(&env, &id)?;
        issuing_open(&env, &m)?;
        ensure_open(&env, &id, &m);
        let (hy, hn) = (authorize(&env, &buy_yes, &id)?, authorize(&env, &buy_no, &id)?);
        let yes_is_taker = taker == 0;
        if (if yes_is_taker { y.flags } else { n.flags }) & 1 == 1 {
            return Err(Error::BadFee);
        }
        use_fill_id(&env, &fill_id, &m, core::cmp::min(y.expiry, n.expiry))?;
        let pay_y = ceil_div(qty * price_yes as i128, PAYOUT_SCALE);
        let pay_n = qty - pay_y;
        let fee_y = fee_amount(if yes_is_taker { m.taker_fee_bps } else { m.maker_fee_bps }, price_yes, qty);
        let fee_n = fee_amount(if yes_is_taker { m.maker_fee_bps } else { m.taker_fee_bps }, price_no as u64, qty);
        add_fill(&env, &hy, y, qty, fee_y, &m)?;
        add_fill(&env, &hn, n, qty, fee_n, &m)?;
        let (by, bn) = (get_bal(&env, &y.maker), get_bal(&env, &n.maker));
        if by < pay_y + fee_y || bn < pay_n + fee_n {
            return Err(Error::InsufficientBalance);
        }
        set_bal(&env, &y.maker, by - pay_y - fee_y);
        set_bal(&env, &n.maker, bn - pay_n - fee_n);
        add_fees(&env, &id, fee_y + fee_n);
        set_sh(&env, &id, &y.maker, 0, get_sh(&env, &id, &y.maker, 0) + qty);
        set_sh(&env, &id, &n.maker, 1, get_sh(&env, &id, &n.maker, 1) + qty);
        m.sets += qty;
        m.locked += qty;
        save(&env, &id, &m);
        Fill { id, fill_id, kind: 1, qty, price: price_yes, fees: fee_y + fee_n }.publish(&env);
        Ok(())
}

fn do_merge(env: Env, fill_id: BytesN<32>, sell_yes: SignedOrder, sell_no: SignedOrder, qty: i128, price_yes: u64, taker: u32) -> Result<(), Error> {
        pos(qty)?;
        if qty > MAX_FILL_QTY {
            return Err(Error::BadAmount);
        }
        let (y, n) = (&sell_yes.order, &sell_no.order);
        if y.side != 1 || n.side != 1 || y.outcome != 0 || n.outcome != 1 || y.market_id != n.market_id {
            return Err(Error::BadOrder);
        }
        if y.maker == n.maker {
            return Err(Error::SelfTrade);
        }
        let price_no = PAYOUT_SCALE - price_yes as i128;
        if price_yes == 0 || price_no <= 0 || price_yes < y.price || price_no < n.price as i128 {
            return Err(Error::PriceLimit);
        }
        if taker > 1 {
            return Err(Error::BadFee);
        }
        let id = y.market_id.clone();
        let mut m = load(&env, &id)?;
        issuing_open(&env, &m)?;
        let (hy, hn) = (authorize(&env, &sell_yes, &id)?, authorize(&env, &sell_no, &id)?);
        let yes_is_taker = taker == 0;
        if (if yes_is_taker { y.flags } else { n.flags }) & 1 == 1 {
            return Err(Error::BadFee);
        }
        use_fill_id(&env, &fill_id, &m, core::cmp::min(y.expiry, n.expiry))?;
        let recv_y = ceil_div(qty * price_yes as i128, PAYOUT_SCALE);
        let recv_n = qty - recv_y;
        let fee_y = core::cmp::min(fee_amount(if yes_is_taker { m.taker_fee_bps } else { m.maker_fee_bps }, price_yes, qty), recv_y);
        let fee_n = core::cmp::min(fee_amount(if yes_is_taker { m.maker_fee_bps } else { m.taker_fee_bps }, price_no as u64, qty), recv_n);
        add_fill(&env, &hy, y, qty, fee_y, &m)?;
        add_fill(&env, &hn, n, qty, fee_n, &m)?;
        let (sy, sn) = (get_sh(&env, &id, &y.maker, 0), get_sh(&env, &id, &n.maker, 1));
        if sy < qty || sn < qty {
            return Err(Error::InsufficientShares);
        }
        set_sh(&env, &id, &y.maker, 0, sy - qty);
        set_sh(&env, &id, &n.maker, 1, sn - qty);
        set_bal(&env, &y.maker, get_bal(&env, &y.maker) + recv_y - fee_y);
        set_bal(&env, &n.maker, get_bal(&env, &n.maker) + recv_n - fee_n);
        add_fees(&env, &id, fee_y + fee_n);
        m.sets -= qty;
        m.locked -= qty;
        save(&env, &id, &m);
        Fill { id, fill_id, kind: 2, qty, price: price_yes, fees: fee_y + fee_n }.publish(&env);
        Ok(())
}

#[cfg(test)]
mod test_trading;
#[cfg(test)]
mod test_series;
#[cfg(test)]
mod test_withdraw;
#[cfg(test)]
mod test_oracle;
