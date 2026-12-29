#![cfg(test)]
//! v7.0 oracle series: only the oracle's prices decide; no key can choose, change or block a result, and nobody gains by waiting.
extern crate std;
use super::*;
use proptest::prelude::*;
use soroban_sdk::testutils::{Address as _, Events as _, Ledger, MockAuth, MockAuthInvoke};
use soroban_sdk::token::StellarAssetClient;
use soroban_sdk::{symbol_short, Address, BytesN, Env, IntoVal, Symbol, Vec};

const T0: u64 = 1_200_000;
const LEN: u64 = 300;
const P: i128 = 100_000_000_000_000; // 14 decimals
const YES: u32 = 1_000_000;

/// Stand-in for Reflector: same answers (a time between two marks gives the mark before it), plus switches for faults.
mod fake {
    use super::super::{Asset, PriceData};
    use soroban_sdk::{contract, contractimpl, contracttype, panic_with_error, Env, Error, Symbol};
    #[contracttype]
    pub enum K { P(Symbol, u64), Res, Broken, Shift }
    #[contract]
    pub struct Fake;
    #[contractimpl]
    impl Fake {
        pub fn put(env: Env, coin: Symbol, t: u64, p: i128) { env.storage().persistent().set(&K::P(coin, t), &p); }
        pub fn res(env: Env, r: u32) { env.storage().persistent().set(&K::Res, &r); }
        pub fn broken(env: Env, b: bool) { env.storage().persistent().set(&K::Broken, &b); }
        pub fn shift(env: Env, s: u64) { env.storage().persistent().set(&K::Shift, &s); }
        pub fn resolution(env: Env) -> u32 { env.storage().persistent().get(&K::Res).unwrap_or(300) }
        pub fn price(env: Env, asset: Asset, timestamp: u64) -> Option<PriceData> {
            if env.storage().persistent().get(&K::Broken).unwrap_or(false) { panic_with_error!(&env, Error::from_contract_error(77)); }
            let coin = match asset { Asset::Other(c) => c, Asset::Stellar(_) => return None };
            let t = timestamp / 300 * 300;
            let shift: u64 = env.storage().persistent().get(&K::Shift).unwrap_or(0);
            env.storage().persistent().get(&K::P(coin, t)).map(|price| PriceData { price, timestamp: t - shift })
        }
    }
}
use fake::{Fake, FakeClient};

struct T<'a> { env: Env, c: PmMarketClient<'a>, cid: Address, o: FakeClient<'a>, admin: Address, resolver: Address, a: Address, b: Address }
fn ex<A, C>(r: Result<Result<A, C>, Result<Error, soroban_sdk::InvokeError>>) -> Error { match r { Err(Ok(e)) => e, _ => panic!("expected a contract error") } }
fn rules(env: &Env) -> Series { Series { metadata_hash: BytesN::from_array(env, &[7; 32]), market_type: 5, first_start: T0, length_s: LEN, open_ahead_s: 3_600, close_before_s: 0, void_delay_s: 3_600, taker_fee_bps: 200, maker_fee_bps: 0, last_start: u64::MAX, keep_days: 30, slots: 2 } }
fn btc() -> Symbol { symbol_short!("BTC") }
fn sol() -> Symbol { symbol_short!("SOL") }
fn setup<'a>() -> T<'a> {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(T0);
    let ta = env.register_stellar_asset_contract_v2(Address::generate(&env)).address();
    let cid = env.register(PmMarket, ());
    let c = PmMarketClient::new(&env, &cid);
    let (admin, resolver, a, b) = (Address::generate(&env), Address::generate(&env), Address::generate(&env), Address::generate(&env));
    c.init(&admin, &resolver, &Address::generate(&env), &ta, &3600);
    for u in [&a, &b] { StellarAssetClient::new(&env, &ta).mint(u, &1_000_000); c.deposit(u, &1_000_000); }
    let o = FakeClient::new(&env, &env.register(Fake, ()));
    c.create_oracle_series(&1, &rules(&env), &OracleRule { oracle: o.address.clone(), yes: btc(), no: sol() });
    c.create_oracle_series(&3, &Series { keep_days: 0, slots: 0, ..rules(&env) }, &OracleRule { oracle: o.address.clone(), yes: btc(), no: sol() });
    c.create_series(&2, &rules(&env));
    T { env, c, cid, o, admin, resolver, a, b }
}
/// a holds YES, b holds NO
fn trade(t: &T, series: u32, start: u64, n: i128) -> BytesN<32> { let id = t.c.round_id(&series, &start); t.c.split(&t.a, &id, &n); t.c.transfer_shares(&t.a, &t.b, &id, &1, &n); id }
fn prices(t: &T, start: u64, y: (i128, i128), n: (i128, i128)) { for (c, p) in [(btc(), y), (sol(), n)] { t.o.put(&c, &start, &p.0); t.o.put(&c, &(start + LEN), &p.1); } }
fn at(t: &T, s: u64) { t.env.ledger().set_timestamp(s); }
fn sole(t: &T) { t.env.mock_auths(&[]); }

#[test]
fn anyone_finishes_a_round_and_the_prices_alone_decide() {
    // (BTC start, end, SOL start, end) -> payout of BTC: both up, both down, mixed, exact tie, tie with different prices
    for series in [1u32, 3] { for (y, n, want) in [((100, 102), (50, 50), YES), ((100, 101), (50, 52), 0), ((100, 98), (50, 48), YES), ((100, 95), (50, 49), 0), ((100, 101), (50, 49), YES), ((100, 100), (50, 50), 500_000), ((100, 110), (50, 55), 500_000)] {
        let t = setup();
        let id = trade(&t, series, T0, 1_000);
        prices(&t, T0, (y.0 * P, y.1 * P), (n.0 * P, n.1 * P));
        at(&t, T0 + LEN);
        sole(&t); // no signature of anybody
        assert_eq!(t.c.finalize_round(&id), want);
        let m = t.c.market(&id);
        assert_eq!((m.status, m.payout), (Status::Resolved, Some(Vec::from_array(&t.env, [want, YES - want]))));
        t.c.redeem_for(&id, &Vec::from_array(&t.env, [t.a.clone(), t.b.clone()]));
        assert_eq!((t.c.balance(&t.a), t.c.balance(&t.b)), (999_000 + 1_000 * want as i128 / 1_000_000, 1_000_000 + 1_000 * (YES - want) as i128 / 1_000_000));
        assert_eq!(ex(t.c.try_finalize_round(&id)), Error::NotActive); // once and for all
    } }
}
#[test]
fn the_smallest_difference_counts_and_the_four_prices_are_published() {
    let t = setup();
    let id = trade(&t, 1, T0, 10);
    prices(&t, T0, (4_885_639_050_510_558_972, 4_885_639_050_510_558_973), (5_989_621_253_000_000, 5_989_621_253_000_000));
    at(&t, T0 + LEN);
    assert_eq!(t.c.finalize_round(&id), YES);
    assert_eq!(t.env.events().all().filter_by_contract(&t.cid).events().len(), 2); // DecidedByOracle + MarketResolved
}
#[test]
fn no_key_can_choose_the_result() {
    let t = setup();
    let id = trade(&t, 1, T0, 1_000);
    let before = trade(&t, 2, T0, 10); // an ordinary series next to it still belongs to the resolver
    prices(&t, T0, (100 * P, 90 * P), (50 * P, 50 * P));
    for s in [T0, T0 + LEN, T0 + LEN + 3_600, T0 + 90_000] {
        at(&t, s);
        for p in [YES, 0, 500_000] {
            assert_eq!(ex(t.c.try_resolve_rounds(&Vec::from_array(&t.env, [RoundResult { id: id.clone(), payout_yes: p }]))), Error::OracleDecides);
            assert_eq!(ex(t.c.try_resolve(&id, &Vec::from_array(&t.env, [p, YES - p]))), Error::OracleDecides);
        }
        assert_eq!(ex(t.c.try_void_by_resolver(&id)), Error::OracleDecides);
    }
    // smuggled into a run together with an ordinary round: the whole run is refused
    assert_eq!(ex(t.c.try_resolve_rounds(&Vec::from_array(&t.env, [RoundResult { id: before.clone(), payout_yes: 0 }, RoundResult { id: id.clone(), payout_yes: YES }]))), Error::OracleDecides);
    assert_eq!(t.c.market(&id).status, Status::Active);
    assert_eq!(t.c.resolve_rounds(&Vec::from_array(&t.env, [RoundResult { id: before.clone(), payout_yes: 0 }])), 1);
    assert_eq!(ex(t.c.try_finalize_round(&before)), Error::BadOracle);
    // a new resolver changes nothing either
    t.c.propose_resolver(&t.a);
    at(&t, T0 + 200_000);
    t.c.activate_resolver();
    assert_eq!(ex(t.c.try_resolve(&id, &Vec::from_array(&t.env, [YES, 0]))), Error::OracleDecides);
}
#[test]
fn the_rule_of_a_series_is_final() {
    let t = setup();
    let r = OracleRule { oracle: t.o.address.clone(), yes: sol(), no: btc() };
    for n in [1u32, 2] { assert_eq!(ex(t.c.try_create_oracle_series(&n, &rules(&t.env), &r)), Error::MarketExists); } // neither replaced nor added to an existing series
    assert_eq!(t.c.oracle_rule(&2), None);
    assert_eq!(ex(t.c.try_create_series(&1, &rules(&t.env))), Error::MarketExists);
    assert_eq!(t.c.oracle_rule(&1), Some(OracleRule { oracle: t.o.address.clone(), yes: btc(), no: sol() }));
    // only the admin registers one
    let (s, x) = (rules(&t.env), r.clone());
    t.env.mock_auths(&[MockAuth { address: &t.resolver, invoke: &MockAuthInvoke { contract: &t.cid, fn_name: "create_oracle_series", args: (9u32, s.clone(), x.clone()).into_val(&t.env), sub_invokes: &[] } }]);
    assert!(t.c.try_create_oracle_series(&9, &s, &x).is_err());
    t.env.mock_auths(&[MockAuth { address: &t.admin, invoke: &MockAuthInvoke { contract: &t.cid, fn_name: "create_oracle_series", args: (9u32, s.clone(), x.clone()).into_val(&t.env), sub_invokes: &[] } }]);
    t.c.create_oracle_series(&9, &s, &x);
}
#[test]
fn only_a_fitting_series_and_a_real_oracle_are_accepted() {
    let t = setup();
    let ok = OracleRule { oracle: t.o.address.clone(), yes: btc(), no: sol() };
    let mk = |s: Series, r: &OracleRule| ex(t.c.try_create_oracle_series(&5, &s, r));
    assert_eq!(mk(Series { first_start: T0 + 60, ..rules(&t.env) }, &ok), Error::BadOracle);
    assert_eq!(mk(Series { length_s: 240, ..rules(&t.env) }, &ok), Error::BadOracle);
    assert_eq!(mk(rules(&t.env), &OracleRule { no: btc(), ..ok.clone() }), Error::BadOracle);
    assert_eq!(mk(rules(&t.env), &OracleRule { oracle: t.cid.clone(), ..ok.clone() }), Error::BadOracle); // no oracle at all
    assert_eq!(mk(rules(&t.env), &OracleRule { oracle: Address::generate(&t.env), ..ok.clone() }), Error::BadOracle);
    t.o.res(&600);
    assert_eq!(mk(rules(&t.env), &ok), Error::BadOracle);
    assert_eq!(ex(t.c.try_series(&5)), Error::UnknownMarket); // nothing left behind
}
#[test]
fn not_before_the_end_and_not_without_all_four_prices() {
    let t = setup();
    let id = trade(&t, 1, T0, 1_000);
    prices(&t, T0, (100 * P, 101 * P), (50 * P, 50 * P));
    at(&t, T0 + LEN - 1);
    assert_eq!(ex(t.c.try_finalize_round(&id)), Error::TooEarly);
    at(&t, T0 + LEN);
    for (coin, s) in [(btc(), T0), (btc(), T0 + LEN), (sol(), T0), (sol(), T0 + LEN)] {
        for bad in [0i128, -5] {
            let good = if coin == btc() { if s == T0 { 100 * P } else { 101 * P } } else { 50 * P };
            t.o.put(&coin, &s, &bad);
            assert_eq!(ex(t.c.try_finalize_round(&id)), Error::NoPrice);
            t.o.put(&coin, &s, &good);
        }
    }
    t.o.shift(&300); // an answer for another moment
    assert_eq!(ex(t.c.try_finalize_round(&id)), Error::NoPrice);
    t.o.shift(&0);
    t.o.broken(&true); // the oracle fails
    assert_eq!(ex(t.c.try_finalize_round(&id)), Error::NoPrice);
    t.o.broken(&false);
    assert_eq!(t.c.market(&id).status, Status::Active);
    assert_eq!(t.c.finalize_round(&id), YES); // later it simply works
    // never published
    let late = trade(&t, 1, T0 + LEN, 5);
    at(&t, T0 + 2 * LEN);
    assert_eq!(ex(t.c.try_finalize_round(&late)), Error::NoPrice);
}
#[test]
fn absurd_prices_cannot_overflow_into_a_result() {
    let t = setup();
    let id = trade(&t, 1, T0, 10);
    prices(&t, T0, (i128::MAX, i128::MAX), (i128::MAX, 1));
    at(&t, T0 + LEN);
    assert_eq!(ex(t.c.try_finalize_round(&id)), Error::NoPrice);
}
#[test]
fn waiting_never_turns_a_lost_round_into_half_the_money() {
    let t = setup();
    let id = trade(&t, 1, T0, 1_000);
    prices(&t, T0, (100 * P, 101 * P), (50 * P, 50 * P));
    at(&t, T0 + LEN + 3_599);
    assert_eq!(ex(t.c.try_void_expired(&id)), Error::TooEarly);
    at(&t, T0 + LEN + 3_600);
    sole(&t);
    t.c.void_expired(&id); // the loser calls it: the prices decide all the same
    assert_eq!((t.c.market(&id).status, t.c.market(&id).payout.unwrap().get(0)), (Status::Resolved, Some(YES)));
}
#[test]
fn without_prices_the_money_is_never_stuck() {
    for broken in [false, true] {
        let t = setup();
        let id = trade(&t, 1, T0, 1_000);
        t.o.broken(&broken);
        at(&t, T0 + LEN + 3_600);
        sole(&t);
        t.c.void_expired(&id);
        assert_eq!(t.c.market(&id).status, Status::Void);
        t.c.redeem_for(&id, &Vec::from_array(&t.env, [t.a.clone(), t.b.clone()]));
        assert_eq!((t.c.balance(&t.a), t.c.balance(&t.b)), (999_500, 1_000_500));
        t.o.broken(&false);
        prices(&t, T0, (100 * P, 101 * P), (50 * P, 50 * P));
        assert_eq!(ex(t.c.try_finalize_round(&id)), Error::NotActive); // prices that appear later change nothing
    }
}
#[test]
fn an_untraded_round_is_never_stored() {
    let t = setup();
    prices(&t, T0, (100 * P, 101 * P), (50 * P, 50 * P));
    at(&t, T0 + LEN);
    assert_eq!(ex(t.c.try_finalize_round(&t.c.round_id(&1, &T0))), Error::UnknownMarket);
}
proptest! {
    #![proptest_config(ProptestConfig { cases: 200, ..ProptestConfig::default() })]
    /// Against an independent calculation, over the whole realistic range, several rounds in reused storage; no unit is created or lost.
    #[test]
    fn prices_decide_like_exact_arithmetic(v in proptest::collection::vec((1i128..10_000_000_000_000_000_000, -2_000i128..2_000, 1i128..10_000_000_000_000_000_000, -2_000i128..2_000, 1i128..50_000), 1..5)) {
        let t = setup();
        for (i, (y0, dy, n0, dn, q)) in v.iter().enumerate() {
            let s = T0 + i as u64 * LEN;
            at(&t, s);
            let (y1, n1) = (core::cmp::max(1, y0 + y0 / 100_000 * dy), core::cmp::max(1, n0 + n0 / 100_000 * dn));
            let id = trade(&t, 1, s, *q);
            // neighbours share a mark: each round is finished before the next one overwrites it
            prices(&t, s, (*y0, y1), (*n0, n1));
            at(&t, s + LEN);
            let (l, r) = (y1 as u128 * *n0 as u128, n1 as u128 * *y0 as u128);
            let want = if l > r { YES } else if l < r { 0 } else { 500_000 };
            prop_assert_eq!(t.c.finalize_round(&id), want);
            t.c.redeem_for(&id, &Vec::from_array(&t.env, [t.a.clone(), t.b.clone()]));
            let (sum, dust) = (t.c.balance(&t.a) + t.c.balance(&t.b), if want == 500_000 { v.len() as i128 } else { 0 });
            prop_assert!(sum <= 2_000_000 && sum >= 2_000_000 - dust - i as i128 * 1);
        }
    }
}
