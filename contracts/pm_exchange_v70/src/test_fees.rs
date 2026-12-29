//! Phase 3.2: trading fees. Approved model: taker 200 bps on min(p, 1-p) (v6.4, D-074), maker 0, exponent 1, USDC. The buyer pays the fee on top, the seller's fee comes out of
//! the proceeds, fees go to a dedicated pool that is NOT collateral of any market, and every order's signed max_fee is a hard cumulative cap.
extern crate std;
use super::*;
use soroban_sdk::testutils::{MockAuth, MockAuthInvoke};
use soroban_sdk::{IntoVal, Vec};

const U: i128 = 1_000_000; // one share in base units (6 decimals) for the human-readable cases

struct F<'a> { t: T<'a>, id: BytesN<32> }
/// A market with the approved fees (200/0) next to the zero-fee market of `setup()`.
fn world<'a>() -> F<'a> {
    let t = setup();
    let id = b32(&t.env, 9);
    t.c.create_market(&id, &b32(&t.env, 109), &1, &CUT, &RNB, &VOID, &pv(&t.env, &[500_000, 500_000]), &200, &0);
    for w in 0..3 { t.c.deposit(&t.u[w], &(500 * U)); t.c.split(&t.u[w], &id, &(200 * U)); }
    F { t, id }
}
fn of(f: &F, who: usize, outcome: u32, side: u32, price: u64, qty: i128, nonce: u64, max_fee: i128, flags: u32) -> SignedOrder {
    let o = Order { market_id: f.id.clone(), maker: f.t.u[who].clone(), outcome, side, price, qty, expiry: EXP, nonce, max_fee, flags };
    sign_with(&f.t, &f.t.k[who], &f.t.cid, &o)
}
/// all fees held by the contract: the swept pool + both markets' booked fees
fn pool(f: &F) -> i128 { f.t.c.fee_pool() + f.t.c.fee_pool_of(&f.t.id) + f.t.c.fee_pool_of(&f.id) }
/// I1 with fees: token balance of the contract == sum of internal balances + fee pool + sum over markets (locked - paid).
fn i1(f: &F) {
    let t = &f.t; let mut internal = 0i128;
    for w in 0..3 { internal += t.c.balance(&t.u[w]); }
    let (m0, m1) = (t.c.market(&t.id), t.c.market(&f.id));
    assert_eq!(t.tok.balance(&t.cid), internal + pool(f) + (m0.locked - m0.paid) + (m1.locked - m1.paid), "I1 (with fee pool) broken");
}
const SETTLE_FEE_CASES: [(u64, i128); 9] = [(100_000, 200_000), (200_000, 400_000), (300_000, 600_000), (400_000, 800_000), (500_000, 1_000_000), (600_000, 800_000), (700_000, 600_000), (800_000, 400_000), (900_000, 200_000)]; // owner test vectors, 100 shares

#[test]
fn approved_fee_examples_for_100_shares_buyer_taker_pays_on_top() {
    for (n, (p, fee)) in SETTLE_FEE_CASES.iter().enumerate() {
        let f = world(); let t = &f.t; let q = 100 * U;
        let (b, s) = (of(&f, 0, 0, 0, 900_000, q, 1, 10 * U, 0), of(&f, 1, 0, 1, 100_000, q, 1, 0, 0));
        let (b0, s0) = (t.c.balance(&t.u[0]), t.c.balance(&t.u[1]));
        let cost = t.c.settle_trade(&fid(&t.env, 1 + n as u64), &b, &s, &q, p, &0); // taker = buy (index 0)
        assert_eq!(cost, q * *p as i128 / U);
        assert_eq!(t.c.balance(&t.u[0]), b0 - cost - fee, "buyer pays cost + fee on top");
        assert_eq!(t.c.balance(&t.u[1]), s0 + cost, "maker seller pays nothing");
        assert_eq!(pool(&f), *fee); assert_eq!(t.c.fee_paid(&t.c.order_hash(&b.order)), *fee);
        i1(&f);
    }
}
#[test]
fn seller_taker_fee_is_deducted_from_proceeds() {
    let f = world(); let t = &f.t; let q = 100 * U;
    let (b, s) = (of(&f, 0, 0, 0, 900_000, q, 1, 0, 0), of(&f, 1, 0, 1, 100_000, q, 1, 10 * U, 0));
    let (b0, s0) = (t.c.balance(&t.u[0]), t.c.balance(&t.u[1]));
    t.c.settle_trade(&fid(&t.env, 1), &b, &s, &q, &250_000, &1); // taker = sell
    assert_eq!(t.c.balance(&t.u[0]), b0 - 25 * U); assert_eq!(t.c.balance(&t.u[1]), s0 + 25 * U - 500_000); assert_eq!(pool(&f), 500_000); i1(&f);
}
#[test]
fn mint_and_merge_charge_the_taker_on_its_own_price_and_conserve_collateral() {
    let f = world(); let t = &f.t; let q = 100 * U;
    let (by, bn) = (of(&f, 0, 0, 0, 700_000, q, 1, 10 * U, 0), of(&f, 1, 1, 0, 400_000, q, 1, 10 * U, 0));
    let (b0, n0) = (t.c.balance(&t.u[0]), t.c.balance(&t.u[1]));
    t.c.settle_mint(&fid(&t.env, 1), &by, &bn, &q, &600_000, &1); // no-buyer is the taker: p_no = 0.4 -> fee 0.02*min(0.4,0.6)*100 = 0.80
    assert_eq!(t.c.balance(&t.u[0]), b0 - 60 * U); assert_eq!(t.c.balance(&t.u[1]), n0 - 40 * U - 800_000); assert_eq!(pool(&f), 800_000); i1(&f);
    let (sy, sn) = (of(&f, 0, 0, 1, 500_000, q, 2, 10 * U, 0), of(&f, 1, 1, 1, 300_000, q, 2, 10 * U, 0));
    let (y0, n1) = (t.c.balance(&t.u[0]), t.c.balance(&t.u[1]));
    t.c.settle_merge(&fid(&t.env, 2), &sy, &sn, &q, &600_000, &0); // yes-seller is the taker: fee 0.02*min(0.6,0.4)*100 = 0.80 deducted
    assert_eq!(t.c.balance(&t.u[0]), y0 + 60 * U - 800_000); assert_eq!(t.c.balance(&t.u[1]), n1 + 40 * U); assert_eq!(pool(&f), 1_600_000); i1(&f);
}
#[test]
fn signed_max_fee_is_a_hard_cumulative_cap_across_partial_fills() {
    let f = world(); let t = &f.t;
    let b = of(&f, 0, 0, 0, 900_000, 100 * U, 1, 800_000, 0); // can pay at most 0.8 in total
    let s = of(&f, 1, 0, 1, 100_000, 100 * U, 1, 0, 0);
    t.c.settle_trade(&fid(&t.env, 1), &b, &s, &(50 * U), &500_000, &0); // fee 0.50 (0.02 * 0.5 * 50)
    assert_eq!(t.c.fee_paid(&t.c.order_hash(&b.order)), 500_000);
    assert_eq!(ex(t.c.try_settle_trade(&fid(&t.env, 2), &b, &s, &(50 * U), &500_000, &0)), Error::FeeCap); // would be 1.0 cumulative > 0.8
    assert_eq!(pool(&f), 500_000); assert_eq!(t.c.filled(&t.c.order_hash(&b.order)), 50 * U); // the refused fill changed nothing
    t.c.settle_trade(&fid(&t.env, 3), &b, &s, &(30 * U), &500_000, &0); // 0.30 more -> exactly 0.8
    assert_eq!(t.c.fee_paid(&t.c.order_hash(&b.order)), 800_000); i1(&f);
}
#[test]
fn a_matcher_cannot_charge_an_order_that_never_authorized_a_fee() {
    let f = world(); let t = &f.t; let q = 10 * U;
    let (b, s) = (of(&f, 0, 0, 0, 900_000, q, 1, 0, 0), of(&f, 1, 0, 1, 100_000, q, 1, 0, 0)); // both signed max_fee = 0
    for taker in [0u32, 1] { assert_eq!(ex(t.c.try_settle_trade(&fid(&t.env, 1), &b, &s, &q, &500_000, &taker)), Error::FeeCap); }
    assert_eq!(pool(&f), 0); assert_eq!(t.c.balance(&t.u[0]), 300 * U);
}
#[test]
fn maker_only_orders_can_never_be_the_taker_and_bad_roles_are_refused() {
    let f = world(); let t = &f.t; let q = 10 * U;
    let (b, s) = (of(&f, 0, 0, 0, 900_000, q, 1, U, 1), of(&f, 1, 0, 1, 100_000, q, 1, U, 0)); // buyer is maker-only
    assert_eq!(ex(t.c.try_settle_trade(&fid(&t.env, 1), &b, &s, &q, &500_000, &0)), Error::BadFee);
    assert_eq!(ex(t.c.try_settle_trade(&fid(&t.env, 2), &b, &s, &q, &500_000, &2)), Error::BadFee);
    t.c.settle_trade(&fid(&t.env, 3), &b, &s, &q, &500_000, &1); // seller as taker is fine
    i1(&f);
}
#[test]
fn fee_parameters_are_bounded_at_creation_and_immutable_afterwards() {
    let t = setup();
    assert_eq!(ex(t.c.try_create_market(&b32(&t.env, 20), &b32(&t.env, 120), &1, &CUT, &RNB, &VOID, &pv(&t.env, &[500_000, 500_000]), &1_001, &0)), Error::BadFee);
    assert_eq!(ex(t.c.try_create_market(&b32(&t.env, 20), &b32(&t.env, 120), &1, &CUT, &RNB, &VOID, &pv(&t.env, &[500_000, 500_000]), &0, &1_001)), Error::BadFee);
    t.c.create_market(&b32(&t.env, 21), &b32(&t.env, 121), &1, &CUT, &RNB, &VOID, &pv(&t.env, &[500_000, 500_000]), &1_000, &10);
    let m = t.c.market(&b32(&t.env, 21)); assert_eq!((m.taker_fee_bps, m.maker_fee_bps), (1_000, 10));
    // the old (zero-fee) market keeps charging nothing no matter what is created later
    let m0 = t.c.market(&t.id); assert_eq!((m0.taker_fee_bps, m0.maker_fee_bps), (0, 0));
}
#[test]
fn dust_trades_round_up_to_one_unit_and_stay_within_the_signed_cap() {
    let f = world(); let t = &f.t;
    let (b, s) = (of(&f, 0, 0, 0, 900_000, 1, 1, 1, 0), of(&f, 1, 0, 1, 100_000, 1, 1, 0, 0));
    let cost = t.c.settle_trade(&fid(&t.env, 1), &b, &s, &1, &500_000, &0);
    assert_eq!(cost, 1); assert_eq!(pool(&f), 1); i1(&f); // 1 unit at 0.5: cost 1 (ceil), fee ceil(0.005)=1
}
#[test]
fn fees_are_withdrawable_only_up_to_the_pool_and_never_touch_collateral() {
    let f = world(); let t = &f.t; let q = 100 * U;
    let (b, s) = (of(&f, 0, 0, 0, 900_000, q, 1, 10 * U, 0), of(&f, 1, 0, 1, 100_000, q, 1, 0, 0));
    t.c.settle_trade(&fid(&t.env, 1), &b, &s, &q, &500_000, &0);
    let pool0 = pool(&f); assert_eq!(pool0, 1_000_000); assert_eq!(t.c.fee_pool(), 0); assert_eq!(t.c.fee_pool_of(&f.id), 1_000_000); // booked in the market, not in the shared entry
    assert_eq!(ex(t.c.try_withdraw_fees(&t.u[2], &1)), Error::NoFees); // not withdrawable before the sweep
    assert_eq!(t.c.collect_fees(&f.id), 1_000_000); assert_eq!(pool(&f), 1_000_000); assert_eq!(t.c.fee_pool_of(&f.id), 0); i1(&f); // the sweep creates and destroys nothing
    assert_eq!(ex(t.c.try_collect_fees(&f.id)), Error::NoFees); let pool0 = pool0;
    assert_eq!(ex(t.c.try_withdraw_fees(&t.u[2], &(pool0 + 1))), Error::NoFees); // cannot take even 1 unit of user money / collateral
    let before = t.tok.balance(&t.u[2]); t.c.withdraw_fees(&t.u[2], &pool0);
    assert_eq!(t.tok.balance(&t.u[2]) - before, pool0); assert_eq!(pool(&f), 0); i1(&f);
    assert_eq!(ex(t.c.try_withdraw_fees(&t.u[2], &1)), Error::NoFees);
    // only the admin may withdraw fees
    let evil = Address::generate(&t.env); t.env.mock_auths(&[MockAuth { address: &evil, invoke: &MockAuthInvoke { contract: &t.cid, fn_name: "withdraw_fees", args: (t.u[2].clone(), 1i128).into_val(&t.env), sub_invokes: &[] } }]);
    assert!(t.c.try_withdraw_fees(&t.u[2], &1).is_err());
    t.env.mock_auths(&[MockAuth { address: &evil, invoke: &MockAuthInvoke { contract: &t.cid, fn_name: "collect_fees", args: (f.id.clone(),).into_val(&t.env), sub_invokes: &[] } }]);
    assert!(t.c.try_collect_fees(&f.id).is_err());
}
#[test]
fn a_failing_fill_in_a_batch_reverts_every_fee_of_that_batch() {
    let f = world(); let t = &f.t; let q = 10 * U;
    let (b1, s1) = (of(&f, 0, 0, 0, 900_000, q, 1, U, 0), of(&f, 1, 0, 1, 100_000, q, 1, 0, 0));
    let (b2, s2) = (of(&f, 0, 0, 0, 900_000, q, 2, 0, 0), of(&f, 2, 0, 1, 100_000, q, 2, 0, 0)); // second buyer order authorizes no fee but is designated taker
    let mk = |id: u64, a: &SignedOrder, b: &SignedOrder| BatchFill { fill_id: fid(&t.env, id), kind: 0, a: a.clone(), b: b.clone(), qty: q, price: 500_000, taker: 0 };
    let mut v = Vec::new(&t.env); v.push_back(mk(1, &b1, &s1)); v.push_back(mk(2, &b2, &s2));
    assert_eq!(ex(t.c.try_settle_batch(&t.matcher, &v)), Error::FeeCap);
    assert_eq!(pool(&f), 0); assert!(!t.c.fill_used(&fid(&t.env, 1))); i1(&f);
}

// ---- Phase 4.4.1 additions (v6.4) ----
#[test]
fn fee_curve_is_symmetric_piecewise_linear_and_split_fills_never_pay_less() {
    // 1 share at every price from 0.01 to 0.99: fee == ceil(0.02 * min(p, 1-p) * q), identical for p and 1-p
    let f = world(); let t = &f.t; let mut n = 0u64;
    for p in (10_000u64..=990_000).step_by(10_000) {
        let q = 10_007i128; // an awkward quantity (0.01 share)
        let (b, s) = (of(&f, 0, 0, 0, 990_000, q, n + 1, 10 * U, 0), of(&f, 1, 0, 1, 10_000, q, n + 1, 0, 0)); n += 1;
        let pool0 = pool(&f);
        t.c.settle_trade(&fid(&t.env, 1000 + n), &b, &s, &q, &p, &0);
        let m = core::cmp::min(p as i128, 1_000_000 - p as i128);
        let want = (q * m * 200 + 1_000_000 * 10_000 - 1) / (1_000_000 * 10_000);
        assert_eq!(pool(&f) - pool0, want, "p={p}");
    }
    i1(&f);
    // one 3-share fill vs three 1-share fills: the split can only cost MORE or equal
    let one = (3 * U * 333_333 * 200 + 1_000_000 * 10_000 - 1) / (1_000_000 * 10_000);
    let part = (U * 333_333 * 200 + 1_000_000 * 10_000 - 1) / (1_000_000 * 10_000);
    assert!(3 * part >= one);
}

// Cross-language vectors (fixtures/fees/min-fee-vectors.json, generated by an independent Python implementation and asserted by the TypeScript test too).
#[test]
fn contract_fee_matches_the_shared_cross_language_vectors() {
    let raw = include_str!("../../../fixtures/fees/min-fee-vectors.json");
    let mut n = 0;
    for part in raw.split("{\"rate\":").skip(1) {
        let num = |key: &str| -> i128 { let i = part.find(key).unwrap() + key.len(); let rest = &part[i..]; let rest = rest.trim_start_matches('"'); let end = rest.find(|c: char| !c.is_ascii_digit()).unwrap(); rest[..end].parse().unwrap() };
        let rate: i128 = { let end = part.find(',').unwrap(); part[..end].parse().unwrap() };
        let (p, qty, fee) = (num("\"p\":"), num("\"qty\":"), num("\"fee\":"));
        assert_eq!(crate::fee_amount(rate as u32, p as u64, qty), fee, "rate={rate} p={p} qty={qty}");
        n += 1;
    }
    assert!(n > 400);
}

#[test]
fn v69_settlements_of_two_markets_with_different_accounts_share_no_written_entry() {
    // the property the experiment exists for: fees are booked per market, the shared `Fees` entry is not touched by a settlement
    let f = world(); let t = &f.t; let q = 10 * U;
    let (b, s) = (of(&f, 0, 0, 0, 500_000, q, 1, 10 * U, 0), of(&f, 1, 0, 1, 500_000, q, 1, 0, 0));
    t.c.settle_trade(&fid(&t.env, 1), &b, &s, &q, &500_000, &0);
    assert_eq!(t.c.fee_pool_of(&f.id), 100_000); assert_eq!(t.c.fee_pool(), 0); assert_eq!(t.c.fee_pool_of(&t.id), 0);
    assert!(!t.env.as_contract(&t.cid, || t.env.storage().persistent().has(&crate::Key::Fees))); i1(&f);
}
