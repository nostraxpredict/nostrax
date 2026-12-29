#![cfg(test)]
//! v6.7 series: rounds exist by rule, cost nothing until traded, and must behave exactly like an ordinary market in every money-relevant way.
extern crate std;
use std::{format, vec::Vec as StdVec};
use super::*;
use ed25519_dalek::{Signer, SigningKey};
use proptest::prelude::*;
use soroban_sdk::testutils::{storage::Persistent as _, Address as _, Events as _, Ledger, MockAuth, MockAuthInvoke};
use soroban_sdk::token::{Client as Tok, StellarAssetClient};
use soroban_sdk::{Address, BytesN, Env, IntoVal, Vec};

const T0: u64 = 1_200_000; // on a 300 s mark
const LEN: u64 = 300;
const FEE: u32 = 200;
const FUND: i128 = 1_000_000;

struct T<'a> { env: Env, c: PmMarketClient<'a>, cid: Address, tok: Tok<'a>, admin: Address, resolver: Address, u: [Address; 3], k: [SigningKey; 3] }
fn ex<A, C>(r: Result<Result<A, C>, Result<Error, soroban_sdk::InvokeError>>) -> Error { match r { Err(Ok(e)) => e, _ => panic!("expected a contract error") } }
fn fid(env: &Env, n: u64) -> BytesN<32> { let mut a = [0u8; 32]; a[24..].copy_from_slice(&n.to_be_bytes()); BytesN::from_array(env, &a) }
/// The id encoding, written a second time independently of the contract (`slots` = 0 unless stated).
fn rid(env: &Env, series: &u32, start: &u64, keep: &u32) -> BytesN<32> { rid_slots(env, *series, *start, *keep, 0) }
fn rid_slots(env: &Env, series: u32, start: u64, keep: u32, slots: u32) -> BytesN<32> {
    let mut a = [0u8; 32];
    a[..12].copy_from_slice(b"PMUPDOWNRND1");
    a[12..16].copy_from_slice(&series.to_be_bytes());
    a[16] = keep as u8;
    a[17] = slots as u8;
    if slots > 0 { a[19] = 5; }
    a[24..].copy_from_slice(&start.to_be_bytes());
    BytesN::from_array(env, &a)
}
fn rules(env: &Env) -> Series { Series { metadata_hash: BytesN::from_array(env, &[7; 32]), market_type: 5, first_start: T0, length_s: LEN, open_ahead_s: 3_600, close_before_s: 0, void_delay_s: 86_400, taker_fee_bps: FEE, maker_fee_bps: 0, last_start: u64::MAX, keep_days: 0, slots: 0 } }
fn setup<'a>() -> T<'a> {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(T0);
    let ta = env.register_stellar_asset_contract_v2(Address::generate(&env)).address();
    let cid = env.register(PmMarket, ());
    let c = PmMarketClient::new(&env, &cid);
    let (admin, resolver) = (Address::generate(&env), Address::generate(&env));
    c.init(&admin, &resolver, &Address::generate(&env), &ta, &3600);
    let u = [Address::generate(&env), Address::generate(&env), Address::generate(&env)];
    let k = [SigningKey::from_bytes(&[1; 32]), SigningKey::from_bytes(&[2; 32]), SigningKey::from_bytes(&[3; 32])];
    for i in 0..3 {
        StellarAssetClient::new(&env, &ta).mint(&u[i], &FUND);
        c.register_key(&u[i], &BytesN::from_array(&env, &k[i].verifying_key().to_bytes()));
        c.deposit(&u[i], &FUND);
    }
    c.create_series(&1, &rules(&env));
    c.create_series(&7, &Series { keep_days: 30, ..rules(&env) }); // same rules, temporary storage
    c.create_series(&8, &Series { keep_days: 30, slots: 2, ..rules(&env) }); // same rules, two reused slots
    for n in [1u32, 7, 8] { let (k, sl) = match n { 1 => (0, 0), 7 => (30, 0), _ => (30, 2) }; assert_eq!(c.round_id(&n, &T0), rid_slots(&env, n, T0, k, sl)); }
    let tok = Tok::new(&env, &ta);
    T { env, c, cid, tok, admin, resolver, u, k }
}
fn sign(t: &T, id: &BytesN<32>, who: usize, outcome: u32, side: u32, price: u64, qty: i128, nonce: u64) -> SignedOrder {
    let o = Order { market_id: id.clone(), maker: t.u[who].clone(), outcome, side, price, qty, expiry: T0 + 50_000, nonce, max_fee: 1_000_000, flags: 0 };
    let pk = BytesN::from_array(&t.env, &t.k[who].verifying_key().to_bytes());
    let msg = t.env.as_contract(&t.cid, || order_message(&t.env, &o, &pk));
    let b: StdVec<u8> = (0..msg.len()).map(|i| msg.get(i).unwrap()).collect();
    SignedOrder { order: o, sig: BytesN::from_array(&t.env, &t.k[who].sign(&b).to_bytes()) }
}
fn stored(t: &T, id: &BytesN<32>) -> bool { t.env.as_contract(&t.cid, || t.env.storage().persistent().has(&Key::Round(id.clone()))) }
fn res(t: &T, v: &[(BytesN<32>, u32)]) -> Vec<RoundResult> { let mut o = Vec::new(&t.env); for (id, p) in v { o.push_back(RoundResult { id: id.clone(), payout_yes: *p }); } o }

#[test]
fn an_untraded_round_is_open_for_trading_and_nothing_is_ever_stored_for_it() {
    let t = setup();
    let id = rid(&t.env, &1, &(T0 + LEN), &0);
    let m = t.c.market(&id);
    assert_eq!((m.cutoff, m.resolve_not_before, m.void_after, m.locked), (T0 + 2 * LEN, T0 + 2 * LEN, T0 + 2 * LEN + 86_400, 0));
    assert!(t.c.is_trading(&id));
    assert!(!stored(&t, &id));
    t.env.ledger().set_timestamp(T0 + 2 * LEN);
    assert_eq!(t.c.resolve_rounds(&res(&t, &[(id.clone(), 1_000_000)])), 0); // skipped
    assert!(!stored(&t, &id));
    assert_eq!(ex(t.c.try_market(&id)), Error::UnknownMarket); // it never existed
    assert_eq!(ex(t.c.try_resolve(&id, &Vec::from_array(&t.env, [1_000_000, 0]))), Error::UnknownMarket);
    t.env.ledger().set_timestamp(T0 + 200_000);
    assert_eq!(ex(t.c.try_void_expired(&id)), Error::UnknownMarket);
    assert!(!stored(&t, &id));
}
#[test]
fn full_life_mint_trade_result_fees_and_payout() {
    let t = setup();
    let id = rid(&t.env, &1, &T0, &0);
    t.c.settle_mint(&fid(&t.env, 1), &sign(&t, &id, 0, 0, 0, 600_000, 1000, 1), &sign(&t, &id, 1, 1, 0, 500_000, 1000, 1), &1000, &550_000, &0);
    let opened = format!("{:?}", t.env.events().all()).matches("market_created").count();
    assert_eq!(opened, 1); // exactly one "market created" event, although the first mint books fees AND saves
    let m = t.c.market(&id);
    assert_eq!((m.sets, m.locked, t.c.fee_pool_of(&id), t.c.fee_pool()), (1000, 1000, 9, 0));
    t.c.settle_trade(&fid(&t.env, 2), &sign(&t, &id, 2, 0, 0, 700_000, 400, 1), &sign(&t, &id, 0, 0, 1, 500_000, 400, 2), &400, &600_000, &0);
    assert_eq!((t.c.fee_pool_of(&id), t.c.market(&id).locked), (13, 1000)); // fees and collateral share an entry and never disturb each other
    assert_eq!(ex(t.c.try_resolve_rounds(&res(&t, &[(id.clone(), 1_000_000)]))), Error::TooEarly);
    t.env.ledger().set_timestamp(T0 + LEN);
    assert_eq!(ex(t.c.try_split(&t.u[0], &id, &1)), Error::TradingClosed);
    assert_eq!(t.c.resolve_rounds(&res(&t, &[(id.clone(), 1_000_000)])), 1);
    assert_eq!((t.c.fee_pool_of(&id), t.c.fee_pool()), (0, 13)); // swept with the result
    let before: StdVec<i128> = t.u.iter().map(|u| t.c.balance(u)).collect();
    assert_eq!(t.c.redeem_for(&id, &Vec::from_array(&t.env, t.u.clone())), 1000);
    assert_eq!((t.c.balance(&t.u[0]) - before[0], t.c.balance(&t.u[1]) - before[1], t.c.balance(&t.u[2]) - before[2]), (600, 0, 400));
    assert_eq!(t.tok.balance(&t.cid), t.u.iter().map(|u| t.c.balance(u)).sum::<i128>() + t.c.fee_pool());
}
#[test]
fn results_cannot_be_changed_repeated_early_forged_or_out_of_range() {
    let t = setup();
    let (a, b) = (rid(&t.env, &1, &T0, &0), rid(&t.env, &1, &(T0 + LEN), &0));
    t.c.split(&t.u[0], &a, &10);
    t.c.split(&t.u[0], &b, &10);
    t.env.ledger().set_timestamp(T0 + LEN);
    assert_eq!(ex(t.c.try_resolve_rounds(&res(&t, &[(a.clone(), 0), (b.clone(), 0)]))), Error::TooEarly); // all or nothing
    assert_eq!(t.c.market(&a).status, Status::Active);
    assert_eq!(ex(t.c.try_resolve_rounds(&res(&t, &[(a.clone(), 1_000_001)]))), Error::BadPayout);
    assert_eq!(ex(t.c.try_resolve_rounds(&res(&t, &[]))), Error::BadBatch);
    assert_eq!(ex(t.c.try_resolve_rounds(&res(&t, &[(BytesN::from_array(&t.env, &[1; 32]), 0)]))), Error::BadBatch); // ordinary markets use `resolve`
    assert_eq!(t.c.resolve_rounds(&res(&t, &[(a.clone(), 0), (a.clone(), 1_000_000)])), 1); // a duplicate cannot flip it
    assert_eq!(t.c.resolve_rounds(&res(&t, &[(a.clone(), 1_000_000)])), 0);
    assert_eq!(t.c.market(&a).payout, Some(Vec::from_array(&t.env, [0, 1_000_000])));
    assert_eq!(ex(t.c.try_resolve(&a, &Vec::from_array(&t.env, [1_000_000, 0]))), Error::NotActive);
    // only the resolver: the admin's own signature is not enough
    let r = res(&t, &[(b.clone(), 0)]);
    t.env.ledger().set_timestamp(T0 + 2 * LEN);
    t.env.mock_auths(&[MockAuth { address: &t.admin, invoke: &MockAuthInvoke { contract: &t.cid, fn_name: "resolve_rounds", args: (r.clone(),).into_val(&t.env), sub_invokes: &[] } }]);
    assert!(t.c.try_resolve_rounds(&r).is_err());
    t.env.mock_auths(&[MockAuth { address: &t.resolver, invoke: &MockAuthInvoke { contract: &t.cid, fn_name: "resolve_rounds", args: (r.clone(),).into_val(&t.env), sub_invokes: &[] } }]);
    assert_eq!(t.c.resolve_rounds(&r), 1);
}
#[test]
fn round_ids_are_strict_and_reserved() {
    let t = setup();
    for start in [T0 - LEN, T0 + 1, T0 + 3_600 + LEN, u64::MAX, u64::MAX - LEN, 0] { assert_eq!(ex(t.c.try_market(&rid(&t.env, &1, &start, &0))), Error::UnknownMarket); } // before the series, off the grid, too far ahead, overflow
    assert!(t.c.is_trading(&rid(&t.env, &1, &(T0 + 3_600), &0)));
    assert_eq!(ex(t.c.try_market(&rid(&t.env, &2, &T0, &0))), Error::UnknownMarket);
    let mut raw = rid(&t.env, &1, &T0, &0).to_array();
    raw[20] = 1; // an alias of the same round would split its money over two entries
    assert_eq!(ex(t.c.try_market(&BytesN::from_array(&t.env, &raw))), Error::UnknownMarket);
    for (n, d) in [(1u32, 30u32), (7, 0), (7, 31)] { assert_eq!(ex(t.c.try_market(&rid(&t.env, &n, &T0, &d))), Error::UnknownMarket); } // the storage class in the id must be the one of the series
    assert!(t.c.is_trading(&rid(&t.env, &7, &T0, &30)));
    let half = Vec::from_array(&t.env, [500_000, 500_000]);
    for id in [rid(&t.env, &1, &T0, &0), rid(&t.env, &9, &5, &0), BytesN::from_array(&t.env, &raw)] {
        assert_eq!(ex(t.c.try_create_market(&id, &BytesN::from_array(&t.env, &[3; 32]), &1, &(T0 + 100), &(T0 + 100), &(T0 + 200), &half, &0, &0)), Error::ReservedId);
    }
}
#[test]
fn series_rules_are_checked_immutable_and_admin_only() {
    let t = setup();
    let good = rules(&t.env);
    assert_eq!(ex(t.c.try_create_series(&1, &good)), Error::MarketExists);
    let bad = [Series { length_s: 0, ..good.clone() }, Series { length_s: 59, ..good.clone() }, Series { close_before_s: LEN, ..good.clone() }, Series { open_ahead_s: MAX_OPEN_AHEAD_S + 1, ..good.clone() }, Series { void_delay_s: 0, ..good.clone() }, Series { void_delay_s: MAX_VOID_DELAY_S + 1, ..good.clone() }, Series { last_start: T0 - 1, ..good.clone() }, Series { length_s: u64::MAX, ..good.clone() }, Series { keep_days: 29, ..good.clone() }, Series { keep_days: 91, ..good.clone() }, Series { keep_days: 256, ..good.clone() }, Series { slots: 2, ..good.clone() }, Series { slots: 1, keep_days: 30, ..good.clone() }, Series { slots: 33, keep_days: 30, ..good.clone() }, Series { slots: 2, keep_days: 30, length_s: 90, ..good.clone() }, Series { keep_days: 30, length_s: 86_401, ..good.clone() }, Series { keep_days: 30, void_delay_s: 86_401, ..good.clone() }];
    for b in bad { assert_eq!(ex(t.c.try_create_series(&2, &b)), Error::BadSeries); }
    assert_eq!(ex(t.c.try_create_series(&2, &Series { taker_fee_bps: MAX_FEE_BPS + 1, ..good.clone() })), Error::BadFee);
    t.env.set_auths(&[]);
    assert!(t.c.try_create_series(&2, &good).is_err());
    assert!(t.c.try_stop_series(&1, &T0).is_err());
}
#[test]
fn stopping_a_series_never_touches_a_round_that_holds_money() {
    let t = setup();
    let (a, b) = (rid(&t.env, &1, &(T0 + LEN), &0), rid(&t.env, &1, &(T0 + 2 * LEN), &0));
    t.c.split(&t.u[0], &a, &50);
    t.c.stop_series(&1, &T0);
    assert_eq!(ex(t.c.try_stop_series(&1, &(T0 + 9 * LEN))), Error::BadSeries); // one way only
    assert_eq!(ex(t.c.try_split(&t.u[0], &b, &1)), Error::UnknownMarket);
    t.c.split(&t.u[0], &a, &5);
    t.c.merge(&t.u[0], &a, &5);
    t.env.ledger().set_timestamp(T0 + 2 * LEN);
    assert_eq!(t.c.resolve_rounds(&res(&t, &[(a.clone(), 500_000)])), 1);
    assert_eq!(t.c.redeem(&t.u[0], &a), 50); // a tie returns a complete set in full
    assert_eq!(t.c.balance(&t.u[0]), FUND);
}
#[test]
fn a_round_without_a_result_can_be_voided_by_anyone_after_the_deadline() {
    let t = setup();
    let id = rid(&t.env, &1, &T0, &0);
    t.c.split(&t.u[0], &id, &50);
    t.c.transfer_shares(&t.u[0], &t.u[1], &id, &0, &20);
    t.env.set_auths(&[]);
    t.env.ledger().set_timestamp(T0 + LEN + 86_399);
    assert_eq!(ex(t.c.try_void_expired(&id)), Error::TooEarly);
    t.env.ledger().set_timestamp(T0 + LEN + 86_400);
    t.c.void_expired(&id);
    assert_eq!(t.c.redeem_for(&id, &Vec::from_array(&t.env, [t.u[0].clone(), t.u[1].clone()])), 50);
    assert_eq!((t.c.balance(&t.u[0]), t.c.balance(&t.u[1])), (FUND - 10, FUND + 10));
}
#[test]
fn storage_lives_past_the_deadline_and_the_record_is_small() {
    let t = setup();
    let id = rid(&t.env, &1, &T0, &0);
    t.c.split(&t.u[0], &id, &50);
    t.c.bump_market(&id);
    t.c.bump_user(&t.u[0], &id);
    let (ttl, sh, size) = t.env.as_contract(&t.cid, || {
        let p = t.env.storage().persistent();
        use soroban_sdk::xdr::ToXdr;
        let r: RoundState = p.get(&Key::Round(id.clone())).unwrap();
        (p.get_ttl(&Key::Round(id.clone())), p.get_ttl(&Key::Shares(id.clone(), t.u[0].clone(), 0)), r.to_xdr(&t.env).len())
    });
    let need = ((LEN + 86_400) / 5) as u32;
    assert!(ttl > need && sh > need, "ttl {ttl} shares {sh}");
    let ordinary = { use soroban_sdk::xdr::ToXdr; t.env.as_contract(&t.cid, || load(&t.env, &id).unwrap().to_xdr(&t.env).len()) };
    std::println!("record bytes: round {size}, ordinary market {ordinary}");
    assert!(size * 3 < ordinary);
}

/// Moves ledger number and clock together, as the network does.
fn pass(t: &T, secs: u64) { let (s, q) = (t.env.ledger().timestamp(), t.env.ledger().sequence()); t.env.ledger().set_timestamp(s + secs); t.env.ledger().set_sequence_number(q + (secs / 5) as u32); }
fn ttls(t: &T, id: &BytesN<32>) -> (u32, u32) { t.env.as_contract(&t.cid, || { let p = t.env.storage().temporary(); use soroban_sdk::testutils::storage::Temporary as _; (p.get_ttl(&Key::Round(id.clone())), p.get_ttl(&Key::Shares(id.clone(), t.u[0].clone(), 0))) }) }
fn long_lived(t: &T) { t.env.ledger().with_mut(|l| { l.max_entry_ttl = 3_110_400; l.min_persistent_entry_ttl = 3_000_000; l.min_temp_entry_ttl = 720; }); } // only the temporary entries under test can run out
#[test]
fn temporary_round_nothing_is_lost_until_30_days_after_the_last_deadline_even_if_nobody_acts() {
    let t = setup();
    long_lived(&t);
    let start = T0 + 3_600; // opened an hour ahead
    let id = rid(&t.env, &7, &start, &30);
    t.c.split(&t.u[0], &id, &1000);
    let void_after = start + LEN + 86_400;
    let (a, b) = ttls(&t, &id);
    let need = ((void_after - T0) / 5) as u32 + 30 * DAY;
    assert!(a >= need && b >= need, "{a} {b} {need}");
    pass(&t, void_after - T0 + 30 * 86_400 - 10); // total silence: no result, no payout, no maintenance
    t.env.set_auths(&[]); // and then a stranger finishes the round
    t.c.void_expired(&id);
    assert_eq!(t.c.redeem_for(&id, &Vec::from_array(&t.env, [t.u[0].clone()])), 1000);
    assert_eq!(t.c.balance(&t.u[0]), FUND);
}
#[test]
fn temporary_round_anyone_can_keep_it_alive_for_as_long_as_needed() {
    let t = setup();
    long_lived(&t);
    let id = rid(&t.env, &7, &T0, &30);
    t.c.split(&t.u[0], &id, &1000);
    t.env.set_auths(&[]);
    for _ in 0..5 { pass(&t, 29 * 86_400); t.c.bump_market(&id); t.c.bump_user(&t.u[0], &id); let (a, b) = ttls(&t, &id); assert!(a >= 30 * DAY && b >= 30 * DAY); }
    t.c.void_expired(&id);
    assert_eq!(t.c.redeem_for(&id, &Vec::from_array(&t.env, [t.u[0].clone()])), 1000);
}
/// THE ACCEPTED RISK, written down as a test: after about 32 days without any action by anybody the record is deleted. The money stays in the contract, belongs to nobody and cannot be taken by anybody.
#[test]
fn temporary_round_after_a_month_of_total_neglect_the_money_is_stuck_but_not_stealable() {
    let t = setup();
    long_lived(&t);
    let id = rid(&t.env, &7, &T0, &30);
    t.c.split(&t.u[0], &id, &1000);
    pass(&t, 33 * 86_400);
    assert_eq!(ex(t.c.try_market(&id)), Error::UnknownMarket);
    assert_eq!(ex(t.c.try_redeem(&t.u[0], &id)), Error::UnknownMarket);
    assert_eq!(ex(t.c.try_void_expired(&id)), Error::UnknownMarket);
    assert_eq!(ex(t.c.try_split(&t.u[1], &id, &5)), Error::UnknownMarket); // the round cannot be opened a second time
    assert_eq!(t.c.resolve_rounds(&res(&t, &[(id.clone(), 1_000_000)])), 0);
    assert_eq!(t.tok.balance(&t.cid), t.u.iter().map(|u| t.c.balance(u)).sum::<i128>() + 1000);
}
#[test]
fn temporary_round_full_life_with_signed_trades() {
    let t = setup();
    let id = rid(&t.env, &7, &T0, &30);
    t.c.settle_mint(&fid(&t.env, 1), &sign(&t, &id, 0, 0, 0, 600_000, 1000, 1), &sign(&t, &id, 1, 1, 0, 500_000, 1000, 1), &1000, &550_000, &0);
    assert!(!stored(&t, &id)); // nothing in permanent storage
    assert_eq!((t.c.fee_pool_of(&id), t.c.market(&id).locked), (9, 1000));
    t.env.ledger().set_timestamp(T0 + LEN);
    assert_eq!(t.c.resolve_rounds(&res(&t, &[(id.clone(), 0)])), 1);
    assert_eq!(t.c.redeem_for(&id, &Vec::from_array(&t.env, t.u.clone())), 1000);
    assert_eq!((t.c.fee_pool(), t.c.balance(&t.u[1])), (9, FUND - 450 + 1000));
    assert_eq!(t.c.redeem_for(&id, &Vec::from_array(&t.env, t.u.clone())), 0);
}

// ---------------------------------------------------------------- v6.8: reused slots ("lockers")
fn lk(t: &T, n: u64) -> BytesN<32> { rid_slots(&t.env, 8, T0 + n * LEN, 30, 2) }
fn own_entry(t: &T, id: &BytesN<32>) -> bool { t.env.as_contract(&t.cid, || t.env.storage().temporary().has(&Key::Round(id.clone()))) }
fn in_slot(t: &T, id: &BytesN<32>) -> bool { t.env.as_contract(&t.cid, || slot_get(&t.env, id).is_some()) }
fn go(t: &T, n: u64) { t.env.ledger().set_timestamp(T0 + n * LEN); }
/// Everything the contract holds is explained: balances + pool + for every round its fees and unpaid collateral (a round that has left its slot must explain nothing).
fn accounted(t: &T, ids: &[BytesN<32>]) -> i128 {
    let mut x = t.u.iter().map(|u| t.c.balance(u)).sum::<i128>() + t.c.fee_pool();
    for id in ids { x += t.c.fee_pool_of(id); if let Ok(Ok(m)) = t.c.try_market(id) { x += m.locked - m.paid; } }
    x
}
#[test]
fn a_slot_is_reused_only_after_everybody_who_won_was_paid() {
    let t = setup();
    let (a, b) = (&t.u[0], &t.u[1]);
    let (r0, r2, r4) = (lk(&t, 0), lk(&t, 2), lk(&t, 4)); // all three belong to slot 0
    t.c.split(a, &r0, &100);
    t.c.transfer_shares(a, b, &r0, &0, &40); // a: 60 yes 100 no, b: 40 yes
    assert!(in_slot(&t, &r0) && !own_entry(&t, &r0));
    go(&t, 1);
    assert_eq!(t.c.resolve_rounds(&res(&t, &[(r0.clone(), 1_000_000)])), 1);
    assert_eq!(t.c.redeem_for(&r0, &Vec::from_array(&t.env, [a.clone()])), 60); // b is still owed 40
    t.c.split(a, &r2, &7);
    assert!(!in_slot(&t, &r2) && own_entry(&t, &r2)); // busy slot: the new round got its own entry, trading was not blocked
    assert_eq!(t.c.redeem_for(&r0, &Vec::from_array(&t.env, [b.clone()])), 40); // and b still gets everything
    assert!(in_slot(&t, &r0));
    t.c.split(b, &r4, &9);
    assert!(in_slot(&t, &r4) && !in_slot(&t, &r0)); // now it is reused
    assert_eq!((t.c.shares(&r4, a, &0), t.c.shares(&r4, a, &1), t.c.shares(&r4, b, &0), t.c.shares(&r4, b, &1)), (0, 0, 9, 9)); // nothing of the old round leaks into the new one
    t.c.split(a, &r2, &1); // the round with its own entry stays there for good
    assert!(own_entry(&t, &r2) && !in_slot(&t, &r2));
    assert_eq!(t.tok.balance(&t.cid), accounted(&t, &[r0, r2, r4]));
}
#[test]
fn worthless_leftovers_never_block_a_slot_and_never_come_back_to_life() {
    let t = setup();
    let (a, b) = (&t.u[0], &t.u[1]);
    let (r0, r2) = (lk(&t, 0), lk(&t, 2));
    t.c.split(a, &r0, &100);
    t.c.transfer_shares(a, b, &r0, &1, &100); // b holds 100 losing shares and never redeems them
    go(&t, 1);
    t.c.resolve_rounds(&res(&t, &[(r0.clone(), 1_000_000)]));
    assert_eq!(t.c.redeem_for(&r0, &Vec::from_array(&t.env, [a.clone()])), 100);
    t.c.split(a, &r2, &50);
    assert!(in_slot(&t, &r2));
    assert_eq!((t.c.shares(&r2, b, &1), t.c.shares(&r0, b, &1)), (0, 0));
    assert_eq!(ex(t.c.try_transfer_shares(b, a, &r2, &1, &1)), Error::InsufficientShares);
    assert_eq!(ex(t.c.try_merge(b, &r2, &1)), Error::InsufficientShares);
    assert_eq!(ex(t.c.try_redeem(b, &r0)), Error::UnknownMarket);
    go(&t, 3);
    t.c.resolve_rounds(&res(&t, &[(r2.clone(), 0)])); // NO wins this time: b's old NO shares must not be paid
    assert_eq!(t.c.redeem_for(&r2, &Vec::from_array(&t.env, t.u.clone())), 50);
    assert_eq!((t.c.balance(a), t.c.balance(b)), (FUND, FUND));
}
#[test]
fn rounding_dust_and_unswept_fees_of_the_old_round_are_carried_not_lost() {
    let t = setup();
    let (a, b) = (&t.u[0], &t.u[1]);
    let (r0, r2) = (lk(&t, 0), lk(&t, 2));
    t.c.settle_mint(&fid(&t.env, 1), &sign(&t, &r0, 0, 0, 0, 600_000, 101, 1), &sign(&t, &r0, 1, 1, 0, 500_000, 101, 1), &101, &550_000, &0);
    let fee = t.c.fee_pool_of(&r0);
    assert!(fee > 0);
    go(&t, 1);
    t.c.resolve(&r0, &Vec::from_array(&t.env, [500_000, 500_000])); // `resolve` does not sweep fees; the tie leaves 1 unit of dust
    assert_eq!(t.c.redeem_for(&r0, &Vec::from_array(&t.env, [a.clone(), b.clone()])), 100);
    t.c.split(a, &r2, &10);
    assert!(in_slot(&t, &r2));
    assert_eq!((t.c.fee_pool_of(&r2), t.c.fee_pool_of(&r0)), (fee + 1, 0));
    assert_eq!(t.tok.balance(&t.cid), accounted(&t, &[r0, r2]));
}
#[test]
fn an_unresolved_round_keeps_its_slot_and_can_still_be_voided_by_anyone() {
    let t = setup();
    let (r0, r2) = (lk(&t, 0), lk(&t, 2));
    t.c.split(&t.u[0], &r0, &100);
    go(&t, 2);
    t.c.split(&t.u[0], &r2, &5);
    assert!(own_entry(&t, &r2));
    t.env.ledger().set_timestamp(T0 + LEN + 86_400);
    t.c.void_expired(&r0);
    assert_eq!(t.c.redeem_for(&r0, &Vec::from_array(&t.env, t.u.clone())), 100);
}
#[test]
fn slots_of_different_series_and_aliased_ids_never_meet() {
    let t = setup();
    t.c.create_series(&9, &Series { keep_days: 30, slots: 2, ..rules(&t.env) });
    let (x, y) = (lk(&t, 0), rid_slots(&t.env, 9, T0, 30, 2));
    t.c.split(&t.u[0], &x, &100);
    assert_eq!((t.c.shares(&y, &t.u[0], &0), t.c.market(&y).locked), (0, 0));
    for (at, v) in [(17usize, 3u8), (17, 0), (18, 1), (19, 6), (19, 0), (20, 1), (23, 1), (16, 31)] { let mut a = x.to_array(); a[at] = v; let id = BytesN::from_array(&t.env, &a); assert_eq!(ex(t.c.try_market(&id)), Error::UnknownMarket); assert_eq!(ex(t.c.try_split(&t.u[0], &id, &1)), Error::UnknownMarket); assert_eq!(ex(t.c.try_redeem(&t.u[0], &id)), Error::UnknownMarket); }
}
// ---------------------------------------------------------------- v6.8: listed markets (sports, politics)
fn lr(env: &Env, keep: u32) -> ListedRules { ListedRules { metadata_hash: BytesN::from_array(env, &[9; 32]), market_type: 2, cutoff: T0 + 5_000, resolve_not_before: T0 + 5_000, void_after: T0 + 90_000, void_payout_yes: 500_000, taker_fee_bps: FEE, maker_fee_bps: 0, keep_days: keep } }
#[test]
fn a_listed_market_costs_nothing_until_opened_and_only_its_own_rules_open_it() {
    let t = setup();
    for keep in [0u32, 30] {
        let x = lr(&t.env, keep);
        let id = t.c.listed_id(&x);
        assert_eq!(ex(t.c.try_market(&id)), Error::UnknownMarket);
        assert_eq!(ex(t.c.try_split(&t.u[0], &id, &5)), Error::UnknownMarket);
        let m = |f: &dyn Fn(&mut ListedRules)| { let mut y = x.clone(); f(&mut y); y };
        let changed = [m(&|y| y.metadata_hash = BytesN::from_array(&t.env, &[8; 32])), m(&|y| y.market_type = 3), m(&|y| y.cutoff += 1), m(&|y| { y.cutoff -= 10; }), m(&|y| y.resolve_not_before += 1), m(&|y| y.void_after += 1), m(&|y| y.void_payout_yes = 1), m(&|y| y.taker_fee_bps = 0), m(&|y| y.maker_fee_bps = 1), m(&|y| y.keep_days = 31)];
        for y in changed { if let Ok(Ok(other)) = t.c.try_open_market(&y) { assert_ne!(other, id); } }
        assert_eq!(ex(t.c.try_market(&id)), Error::UnknownMarket); // none of them touched it
        t.env.set_auths(&[]); // anyone may open it
        assert_eq!(t.c.open_market(&x), id);
        t.env.mock_all_auths();
        let v = t.c.market(&id);
        assert_eq!((v.cutoff, v.resolve_not_before, v.void_after, v.void_payout.clone(), v.taker_fee_bps, v.maker_fee_bps, v.locked), (x.cutoff, x.resolve_not_before, x.void_after, Vec::from_array(&t.env, [500_000, 500_000]), FEE, 0, 0));
        t.c.split(&t.u[0], &id, &100);
        assert_eq!(t.c.open_market(&x), id); // opening again changes nothing
        assert_eq!((t.c.market(&id).locked, t.c.shares(&id, &t.u[0], &1)), (100, 100));
        assert_eq!(ex(t.c.try_create_market(&id, &BytesN::from_array(&t.env, &[3; 32]), &1, &(T0 + 100), &(T0 + 100), &(T0 + 200), &v.void_payout, &0, &0)), Error::ReservedId);
        assert_eq!(t.env.as_contract(&t.cid, || t.env.storage().persistent().has(&Key::Listed(id.clone()))), keep == 0);
        t.c.bump_market(&id);
        t.c.bump_user(&t.u[0], &id);
    }
}
#[test]
fn listed_rules_with_impossible_or_dangerous_values_cannot_be_opened() {
    let t = setup();
    let x = lr(&t.env, 30);
    let e = |y: ListedRules| ex(t.c.try_open_market(&y));
    assert_eq!(e(ListedRules { cutoff: T0, ..x.clone() }), Error::BadTiming);
    assert_eq!(e(ListedRules { void_after: x.resolve_not_before, ..x.clone() }), Error::BadTiming);
    assert_eq!(e(ListedRules { void_after: x.cutoff + MAX_LISTED_VOID_DELAY_S + 1, ..x.clone() }), Error::BadTiming); // money can never be locked without a way out
    assert_eq!(e(ListedRules { void_after: x.cutoff, resolve_not_before: T0, ..x.clone() }), Error::BadTiming);
    assert_eq!(e(ListedRules { keep_days: 0, void_after: x.cutoff + MAX_LISTED_VOID_DELAY_PERMANENT_S + 1, ..x.clone() }), Error::BadTiming);
    t.c.open_market(&ListedRules { keep_days: 0, void_after: x.cutoff + MAX_LISTED_VOID_DELAY_PERMANENT_S, ..x.clone() });
    assert_eq!(e(ListedRules { void_after: u64::MAX, ..x.clone() }), Error::BadRules);
    assert_eq!(e(ListedRules { void_payout_yes: 1_000_001, ..x.clone() }), Error::BadRules);
    assert_eq!(e(ListedRules { taker_fee_bps: MAX_FEE_BPS + 1, ..x.clone() }), Error::BadFee);
    for k in [1u32, 29, 91, 256, 286] { assert_eq!(e(ListedRules { keep_days: k, ..x.clone() }), Error::BadRules); }
    let far = T0 + 160 * 86_400;
    let y = ListedRules { cutoff: far, resolve_not_before: far, void_after: far + 86_400, ..x.clone() };
    assert_eq!(e(y.clone()), Error::HorizonTooFar); // temporary storage could not outlive it
    t.c.open_market(&ListedRules { keep_days: 0, ..y }); // permanent storage can
}
#[test]
fn first_trade_opens_the_market_in_the_same_transaction_then_result_split_and_fees() {
    let t = setup();
    let x = lr(&t.env, 30);
    let id = t.c.listed_id(&x);
    let sub = t.env.as_contract(&t.cid, || -> Address { t.env.storage().instance().get(&Key::Matcher).unwrap() });
    let f = |n: u64, id: &BytesN<32>| BatchFill { fill_id: fid(&t.env, n), kind: 1, a: sign(&t, id, 0, 0, 0, 600_000, 1000, n), b: sign(&t, id, 1, 1, 0, 500_000, 1000, n), qty: 1000, price: 550_000, taker: 0 };
    let none = Vec::new(&t.env);
    assert_eq!(ex(t.c.try_settle_batch_open(&sub, &none, &Vec::from_array(&t.env, [f(1, &id)]))), Error::UnknownMarket);
    let wrong = Vec::from_array(&t.env, [ListedRules { taker_fee_bps: 0, ..x.clone() }]);
    assert_eq!(ex(t.c.try_settle_batch_open(&sub, &wrong, &Vec::from_array(&t.env, [f(1, &id)]))), Error::UnknownMarket); // rules without the fee open another market, not this one
    let one = Vec::from_array(&t.env, [x.clone()]);
    assert_eq!(ex(t.c.try_settle_batch_open(&t.u[2], &one, &Vec::from_array(&t.env, [f(1, &id)]))), Error::NotSubmitter);
    assert_eq!(ex(t.c.try_market(&id)), Error::UnknownMarket); // failed batches leave nothing behind
    assert_eq!(t.c.settle_batch_open(&sub, &one, &Vec::from_array(&t.env, [f(1, &id)])), 1);
    assert_eq!(t.c.settle_batch_open(&sub, &one, &Vec::from_array(&t.env, [f(2, &id)])), 1);
    assert_eq!((t.c.market(&id).locked, t.c.fee_pool_of(&id)), (2000, 18));
    assert_eq!(ex(t.c.try_resolve_rounds(&res(&t, &[(id.clone(), 640_000)]))), Error::TooEarly);
    t.env.ledger().set_timestamp(T0 + 5_000);
    assert_eq!(ex(t.c.try_split(&t.u[0], &id, &1)), Error::TradingClosed);
    let r0 = rid(&t.env, &1, &T0, &0);
    assert_eq!(t.c.resolve_rounds(&res(&t, &[(r0, 0), (id.clone(), 640_000)])), 1); // a cancelled game: last fair price 64/36, in one call with rounds
    assert_eq!(t.c.resolve_rounds(&res(&t, &[(id.clone(), 0)])), 0);
    assert_eq!((t.c.fee_pool_of(&id), t.c.fee_pool()), (0, 18));
    let b0 = (t.c.balance(&t.u[0]), t.c.balance(&t.u[1]));
    assert_eq!(t.c.redeem_for(&id, &Vec::from_array(&t.env, t.u.clone())), 2000);
    assert_eq!((t.c.balance(&t.u[0]) - b0.0, t.c.balance(&t.u[1]) - b0.1), (1280, 720));
    assert_eq!(t.tok.balance(&t.cid), accounted(&t, &[id]));
}
#[test]
fn a_neglected_listed_market_survives_30_days_past_its_last_deadline() {
    let t = setup();
    long_lived(&t);
    let x = lr(&t.env, 30);
    let id = t.c.open_market(&x);
    t.c.split(&t.u[0], &id, &1000);
    pass(&t, x.void_after - T0 + 30 * 86_400 - 10);
    t.env.set_auths(&[]);
    t.c.void_expired(&id);
    assert_eq!(t.c.redeem_for(&id, &Vec::from_array(&t.env, [t.u[0].clone()])), 1000);
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 80, failure_persistence: None, ..ProptestConfig::default() })]
    /// THE locker test: many overlapping rounds, late results, partial payouts, ties and odd splits. The same random story is played with own entries (series 7) and with only TWO reused slots (series 8):
    /// after every single step every user's balance is the same, and every unit in the contract is accounted for.
    #[test]
    fn reused_slots_never_change_anybodys_money(ops in proptest::collection::vec((prop_oneof![0u8..10, Just(6u8), Just(4u8)], 0u64..5, 0usize..3, 0usize..3, 1i128..300, 1u64..100), 40..110)) {
        let (p, q) = (setup(), setup());
        let id = |t: &T, slots: bool, n: u64| if slots { rid_slots(&t.env, 8, T0 + n * LEN, 30, 2) } else { rid(&t.env, &7, &(T0 + n * LEN), &30) };
        let (mut now, mut seen, mut reused) = (T0, StdVec::<u64>::new(), 0u32);
        for (k, (op, r, a, b, amt, pr)) in ops.iter().enumerate() {
            let cur = (now - T0) / LEN;
            let n = if *op >= 7 { cur.saturating_sub(*r) } else { cur + r % 3 };
            if *op == 6 {
                // One round passes. The rounds that ended get, as in real life, a mix of: nothing yet, a result only, winners paid but losers left behind, everybody paid.
                now += LEN;
                for m in cur.saturating_sub(3)..=cur {
                    let how = (*pr + m) % 5;
                    if how == 0 { continue; }
                    let payout = [0u32, 1_000_000, 0, 1_000_000, 500_000][((*pr / 5 + m) % 5) as usize];
                    let mut winners = Vec::new(&p.env);
                    let mut idx = StdVec::new();
                    for u in 0..3usize { let i = id(&p, false, m); if (payout > 0 && p.c.shares(&i, &p.u[u], &0) > 0) || (payout < 1_000_000 && p.c.shares(&i, &p.u[u], &1) > 0) { winners.push_back(p.u[u].clone()); idx.push(u); } }
                    for (t, slots) in [(&p, false), (&q, true)] {
                        t.env.ledger().set_timestamp(now);
                        let i = id(t, slots, m);
                        let _ = t.c.try_resolve_rounds(&res(t, &[(i.clone(), payout)]));
                        if how == 1 { continue; }
                        let mut who = Vec::new(&t.env);
                        for u in 0..3usize { if how == 4 || idx.contains(&u) { who.push_back(t.u[u].clone()); } }
                        if !who.is_empty() { let _ = t.c.try_redeem_for(&i, &who); }
                    }
                }
            }
            let step = |t: &T, slots: bool| -> i128 {
                t.env.ledger().set_timestamp(now);
                let (i, nn, price, f) = (id(t, slots, n), k as u64 + 1, *pr * 10_000, fid(&t.env, k as u64 + 1));
                let tk = (k % 2) as u32;
                let ok = |x: bool| x as i128;
                match op {
                    0 => ok(matches!(t.c.try_split(&t.u[*a], &i, amt), Ok(Ok(_)))),
                    1 => ok(matches!(t.c.try_merge(&t.u[*a], &i, amt), Ok(Ok(_)))),
                    2 => ok(matches!(t.c.try_transfer_shares(&t.u[*a], &t.u[*b], &i, &tk, amt), Ok(Ok(_)))),
                    3 => ok(matches!(t.c.try_settle_trade(&f, &sign(t, &i, *a, tk, 0, price, *amt, nn), &sign(t, &i, *b, tk, 1, price, *amt, nn + 1000), amt, &price, &tk), Ok(Ok(_)))),
                    4 | 5 => ok(matches!(t.c.try_settle_mint(&f, &sign(t, &i, *a, 0, 0, price, *amt, nn), &sign(t, &i, *b, 1, 0, 1_000_000 - price, *amt, nn + 1000), amt, &price, &tk), Ok(Ok(_)))),
                    6 => 0,
                    7 => match t.c.try_resolve_rounds(&res(t, &[(i.clone(), [0u32, 1_000_000, 500_000, 333_333][(*pr % 4) as usize])])) { Ok(Ok(x)) => x as i128, _ => -1 },
                    _ => match t.c.try_redeem_for(&i, &if *op == 8 { Vec::from_array(&t.env, [t.u[*a].clone()]) } else { Vec::from_array(&t.env, t.u.clone()) }) { Ok(Ok(x)) => x, _ => 0 }, // a round that left its slot has nobody left to pay
                }
            };
            let (x, y) = (step(&p, false), step(&q, true));
            prop_assert_eq!(x, y, "step {} op {} round {}", k, op, n);
            if !seen.contains(&n) { seen.push(n); }
            for u in 0..3 { prop_assert_eq!(p.c.balance(&p.u[u]), q.c.balance(&q.u[u])); }
            let ids: StdVec<BytesN<32>> = seen.iter().map(|n| id(&q, true, *n)).collect();
            prop_assert_eq!(q.tok.balance(&q.cid), accounted(&q, &ids));
            for n in &seen { let (i, j) = (id(&p, false, *n), id(&q, true, *n)); if in_slot(&q, &j) || own_entry(&q, &j) { for u in 0..3 { for o in 0..2u32 { prop_assert_eq!(p.c.shares(&i, &p.u[u], &o), q.c.shares(&j, &q.u[u], &o)); } } } else if own_entry(&p, &i) { reused += 1; let m = p.c.market(&i); prop_assert!(m.status != Status::Active && (m.locked - m.paid) < 3); } }
        }
        std::println!("DIAG reused observations {reused}");
    }
}
/// Guards the test above against proving nothing: runs a fixed long story and checks that slots really are taken over many times.
#[test]
fn slots_are_really_reused_in_normal_operation() {
    let t = setup();
    let all = Vec::from_array(&t.env, t.u.clone());
    for n in 0..20u64 {
        go(&t, n);
        if n > 0 { let o = lk(&t, n - 1); assert_eq!(t.c.resolve_rounds(&res(&t, &[(o.clone(), if n % 3 == 0 { 500_000 } else { (n % 2) as u32 * 1_000_000 })])), 1); t.c.redeem_for(&o, &all); }
        t.c.split(&t.u[(n % 3) as usize], &lk(&t, n), &(101 + n as i128));
        assert!(in_slot(&t, &lk(&t, n)), "round {n}");
        assert!(n < 2 || !in_slot(&t, &lk(&t, n - 2)));
    }
    let ids: StdVec<BytesN<32>> = (0..20).map(|n| lk(&t, n)).collect();
    assert!(ids.iter().all(|i| !own_entry(&t, i)));
    assert_eq!(t.tok.balance(&t.cid), accounted(&t, &ids));
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 60, failure_persistence: None, ..ProptestConfig::default() })]
    /// Differential: the same random actions on an ordinary market and on a round with identical rules give identical outcomes, step by step, down to the last unit.
    #[test]
    fn rounds_of_both_storage_classes_behave_exactly_like_an_ordinary_market(ops in proptest::collection::vec((0u8..6, 0usize..3, 0usize..3, 1i128..400, 1u64..100), 1..30), py in prop_oneof![Just(0u32), Just(500_000), Just(1_000_000)], voided in any::<bool>()) {
        let run = |class: u32| -> StdVec<std::string::String> {
            let t = setup();
            let round = class > 0;
            let id = if class == 3 { rid_slots(&t.env, 8, T0, 30, 2) } else if class == 2 { rid(&t.env, &7, &T0, &30) } else if round { rid(&t.env, &1, &T0, &0) } else {
                let id = BytesN::from_array(&t.env, &[1; 32]);
                t.c.create_market(&id, &BytesN::from_array(&t.env, &[7; 32]), &5, &(T0 + LEN), &(T0 + LEN), &(T0 + LEN + 86_400), &Vec::from_array(&t.env, [500_000, 500_000]), &FEE, &0);
                id
            };
            let mut log = StdVec::new();
            for (n, (op, a, b, q, p)) in ops.iter().enumerate() {
                let (n, price) = (n as u64 + 1, *p * 10_000);
                let f = fid(&t.env, n);
                let r = match op {
                    0 => format!("{:?}", t.c.try_split(&t.u[*a], &id, q)),
                    1 => format!("{:?}", t.c.try_merge(&t.u[*a], &id, q)),
                    2 => format!("{:?}", t.c.try_transfer_shares(&t.u[*a], &t.u[*b], &id, &((n % 2) as u32), q)),
                    3 => format!("{:?}", t.c.try_settle_trade(&f, &sign(&t, &id, *a, 0, 0, price, *q, n), &sign(&t, &id, *b, 0, 1, price, *q, n + 1000), q, &price, &((n % 2) as u32))),
                    4 => format!("{:?}", t.c.try_settle_mint(&f, &sign(&t, &id, *a, 0, 0, price, *q, n), &sign(&t, &id, *b, 1, 0, 1_000_000 - price, *q, n + 1000), q, &price, &((n % 2) as u32))),
                    _ => format!("{:?}", t.c.try_settle_merge(&f, &sign(&t, &id, *a, 0, 1, price, *q, n), &sign(&t, &id, *b, 1, 1, 1_000_000 - price, *q, n + 1000), q, &price, &((n % 2) as u32))),
                };
                let m = t.c.market(&id);
                log.push(format!("{r} {:?}", (m.sets, m.locked, m.paid, m.status, t.c.fee_pool_of(&id))));
            }
            t.env.ledger().set_timestamp(T0 + LEN);
            if round && t.c.try_market(&id).is_err() { assert_eq!(t.tok.balance(&t.cid), 3 * FUND); return log; } // nothing ever happened in it
            if voided { t.c.void_by_resolver(&id); } else if round { assert_eq!(t.c.resolve_rounds(&res(&t, &[(id.clone(), py)])), 1); } else { t.c.resolve(&id, &Vec::from_array(&t.env, [py, 1_000_000 - py])); }
            let _ = t.c.try_collect_fees(&id);
            log.push(format!("{}", t.c.redeem_for(&id, &Vec::from_array(&t.env, t.u.clone()))));
            let m = t.c.market(&id);
            let bal: StdVec<i128> = t.u.iter().map(|u| t.c.balance(u)).collect();
            assert_eq!(t.tok.balance(&t.cid), bal.iter().sum::<i128>() + t.c.fee_pool() + t.c.fee_pool_of(&id) + m.locked - m.paid); // every unit accounted for
            log.push(format!("{bal:?} {:?}", (m.locked, m.paid, m.payout.map(|p| p.get(0)), t.c.fee_pool(), t.c.fee_pool_of(&id))));
            log
        };
        let (x, y, z, w) = (run(0), run(1), run(2), run(3));
        prop_assert_eq!(&x[..y.len()], &y[..]);
        prop_assert_eq!(&y, &z);
        prop_assert_eq!(&y, &w);
    }
}
/// Shared vectors with the TypeScript service (fixtures/markets/id-vectors.json, test/market/listed.test.ts).
#[test]
fn ids_equal_the_service_vectors() {
    let t = setup();
    let hex = |id: BytesN<32>| id.to_array().iter().map(|b| format!("{b:02x}")).collect::<std::string::String>();
    assert_eq!(hex(t.c.listed_id(&lr(&t.env, 30))), "504d4c49535445441e000f2a82ba6fa4e46bf12d89b2391fcce5f1716e5329ff");
    assert_eq!(hex(t.c.listed_id(&lr(&t.env, 0))), "504d4c495354454400000f6237b6a80c18847e6fb1352184add99b24e90b877a");
    assert_eq!(hex(t.c.round_id(&8, &T0)), "504d5550444f574e524e4431000000081e020005000000000000000000124f80");
}
#[test]
fn a_payout_never_creates_entries_for_a_side_nobody_held() {
    let t = setup();
    let x = lr(&t.env, 30);
    let id = t.c.open_market(&x);
    t.c.settle_mint(&fid(&t.env, 1), &sign(&t, &id, 0, 0, 0, 600_000, 1000, 1), &sign(&t, &id, 1, 1, 0, 500_000, 1000, 1), &1000, &550_000, &0);
    t.env.ledger().set_timestamp(T0 + 5_000);
    t.c.resolve_rounds(&res(&t, &[(id.clone(), 1_000_000)]));
    assert_eq!(t.c.redeem_for(&id, &Vec::from_array(&t.env, t.u.clone())), 1000);
    let has = |u: usize, o: u32| t.env.as_contract(&t.cid, || t.env.storage().temporary().has(&Key::Shares(id.clone(), t.u[u].clone(), o)));
    assert_eq!([has(0, 0), has(0, 1), has(1, 0), has(1, 1), has(2, 0), has(2, 1)], [true, false, false, true, false, false]);
    assert_eq!((t.c.shares(&id, &t.u[0], &0), t.c.shares(&id, &t.u[1], &1)), (0, 0));
}
// ---------------------------------------------------------------- v6.9: results before the cutoff
#[test]
fn an_early_decidable_market_can_be_decided_paid_and_closed_before_its_cutoff() {
    let t = setup();
    let x = ListedRules { cutoff: T0 + 40_000, resolve_not_before: T0 + 100, void_after: T0 + 90_000, ..lr(&t.env, 0) };
    let id = t.c.open_market(&x);
    t.c.settle_mint(&fid(&t.env, 1), &sign(&t, &id, 0, 0, 0, 600_000, 1000, 1), &sign(&t, &id, 1, 1, 0, 500_000, 1000, 1), &1000, &550_000, &0);
    assert_eq!(ex(t.c.try_resolve_rounds(&res(&t, &[(id.clone(), 1_000_000)]))), Error::TooEarly);
    t.env.ledger().set_timestamp(T0 + 5_000);
    assert_eq!(ex(t.c.try_void_by_resolver(&id)), Error::TooEarly); // a void stays impossible before the cutoff: only a real result may end a market early
    assert_eq!(ex(t.c.try_void_expired(&id)), Error::TooEarly);
    let r = res(&t, &[(id.clone(), 0)]);
    t.env.mock_auths(&[MockAuth { address: &t.admin, invoke: &MockAuthInvoke { contract: &t.cid, fn_name: "resolve_rounds", args: (r.clone(),).into_val(&t.env), sub_invokes: &[] } }]);
    assert!(t.c.try_resolve_rounds(&r).is_err()); // not even the admin
    t.env.mock_all_auths();
    assert_eq!(t.c.resolve_rounds(&res(&t, &[(id.clone(), 1_000_000)])), 1);
    // trading is over although the cutoff is far away, and the result is final
    assert!(!t.c.is_trading(&id));
    assert_eq!(ex(t.c.try_split(&t.u[0], &id, &1)), Error::NotActive);
    assert_eq!(ex(t.c.try_settle_mint(&fid(&t.env, 2), &sign(&t, &id, 0, 0, 0, 600_000, 10, 5), &sign(&t, &id, 1, 1, 0, 500_000, 10, 5), &10, &550_000, &0)), Error::NotActive);
    assert_eq!(t.c.resolve_rounds(&res(&t, &[(id.clone(), 0)])), 0);
    assert_eq!(t.c.redeem_for(&id, &Vec::from_array(&t.env, t.u.clone())), 1000);
    assert_eq!(t.c.open_market(&x), id); // opening again cannot revive it
    assert_eq!(t.c.market(&id).status, Status::Resolved);
    assert_eq!(t.tok.balance(&t.cid), accounted(&t, &[id]));
}
#[test]
fn a_market_that_cannot_be_decided_early_still_refuses_a_result_before_its_time() {
    let t = setup();
    let x = lr(&t.env, 30);
    let id = t.c.open_market(&x);
    t.c.split(&t.u[0], &id, &10);
    t.env.ledger().set_timestamp(x.resolve_not_before - 1);
    assert_eq!(ex(t.c.try_resolve_rounds(&res(&t, &[(id.clone(), 0)]))), Error::TooEarly);
    assert_eq!(ex(t.c.try_resolve(&id, &Vec::from_array(&t.env, [0, 1_000_000]))), Error::TooEarly);
    let early = ListedRules { resolve_not_before: T0, ..x.clone() };
    assert_ne!(t.c.listed_id(&early), id); // the permission to decide early is part of the id
}
