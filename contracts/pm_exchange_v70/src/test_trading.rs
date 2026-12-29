#![cfg(test)]
//! Signed-order settlement tests. Every spec §3 check has a failing-case test; a property test interleaves random
//! signed matches with deposit/split/merge/withdraw and checks I1-I3 plus Filled <= qty.
extern crate std;
use std::{format, println, vec::Vec as StdVec};
use super::*;
use crate::shim::WdExt;
use ed25519_dalek::{Signer, SigningKey};
use proptest::prelude::*;
use soroban_sdk::testutils::{Address as _, Ledger, MockAuth, MockAuthInvoke};
use soroban_sdk::token::{Client as Tok, StellarAssetClient};
use soroban_sdk::{Address, BytesN, Env, IntoVal, Vec};

const T0: u64 = 1_000_000;
const CUT: u64 = T0 + 1_000;
const RNB: u64 = T0 + 2_000;
const VOID: u64 = T0 + 50_000;
const EXP: u64 = T0 + 10_000;
const FUND: i128 = 1_000_000_0000000;
const S: u64 = 1_000_000;

struct T<'a> {
    env: Env,
    c: PmMarketClient<'a>,
    cid: Address,
    tok: Tok<'a>,
    matcher: Address,
    u: [Address; 3],
    k: [SigningKey; 3],
    id: BytesN<32>,
}
fn pv(env: &Env, v: &[u32]) -> Vec<u32> {
    let mut o = Vec::new(env);
    for x in v { o.push_back(*x); }
    o
}
fn b32(env: &Env, n: u8) -> BytesN<32> { BytesN::from_array(env, &[n; 32]) }
fn to_vec(b: &soroban_sdk::Bytes) -> StdVec<u8> { (0..b.len()).map(|i| b.get(i).unwrap()).collect() }
fn ex<T, C>(r: Result<Result<T, C>, Result<Error, soroban_sdk::InvokeError>>) -> Error { match r { Err(Ok(e)) => e, _ => panic!("expected a contract error") } }
fn fid(env: &Env, n: u64) -> BytesN<32> {
    let mut a = [0u8; 32];
    a[24..].copy_from_slice(&n.to_be_bytes());
    BytesN::from_array(env, &a)
}

fn deploy<'a>(env: &Env, tok_addr: &Address, matcher: &Address, users: &[Address; 3], keys: &[SigningKey; 3]) -> (PmMarketClient<'a>, Address, BytesN<32>) {
    let cid = env.register(PmMarket, ());
    let c = PmMarketClient::new(env, &cid);
    c.init(&Address::generate(env), &Address::generate(env), matcher, tok_addr, &3600);
    for (u, k) in users.iter().zip(keys.iter()) {
        c.register_key(u, &BytesN::from_array(env, &k.verifying_key().to_bytes()));
    }
    let id = b32(env, 1);
    c.create_market(&id, &b32(env, 101), &1, &CUT, &RNB, &VOID, &pv(env, &[500_000, 500_000]), &0, &0);
    (c, cid, id)
}
fn setup<'a>() -> T<'a> {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(T0);
    let tok_addr = env.register_stellar_asset_contract_v2(Address::generate(&env)).address();
    let matcher = Address::generate(&env);
    let u = [Address::generate(&env), Address::generate(&env), Address::generate(&env)];
    let k = [SigningKey::from_bytes(&[1u8; 32]), SigningKey::from_bytes(&[2u8; 32]), SigningKey::from_bytes(&[3u8; 32])];
    let mint = StellarAssetClient::new(&env, &tok_addr);
    for a in &u { mint.mint(a, &FUND); }
    let (c, cid, id) = deploy(&env, &tok_addr, &matcher, &u, &k);
    let tok = Tok::new(&env, &tok_addr);
    T { env, c, cid, tok, matcher, u, k, id }
}
fn raw(t: &T, who: usize, outcome: u32, side: u32, price: u64, qty: i128, expiry: u64, nonce: u64) -> Order {
    Order { market_id: t.id.clone(), maker: t.u[who].clone(), outcome, side, price, qty, expiry, nonce, max_fee: 0, flags: 0 }
}
fn sign_with(t: &T, key: &SigningKey, cid: &Address, o: &Order) -> SignedOrder {
    let pk = BytesN::from_array(&t.env, &key.verifying_key().to_bytes());
    let msg = t.env.as_contract(cid, || order_message(&t.env, o, &pk));
    let sig = key.sign(&to_vec(&msg)).to_bytes();
    SignedOrder { order: o.clone(), sig: BytesN::from_array(&t.env, &sig) }
}
fn ord(t: &T, who: usize, outcome: u32, side: u32, price: u64, qty: i128, nonce: u64) -> SignedOrder {
    let o = raw(t, who, outcome, side, price, qty, EXP, nonce);
    sign_with(t, &t.k[who], &t.cid, &o)
}
/// user `who` deposits `dep` and splits `sets` complete sets.
fn fund(t: &T, who: usize, dep: i128, sets: i128) {
    t.c.deposit(&t.u[who], &dep);
    if sets > 0 { t.c.split(&t.u[who], &t.id, &sets); }
}

#[test]
fn trade_settles_at_execution_price_with_ceil_rounding() {
    let t = setup();
    fund(&t, 0, 100, 0);
    fund(&t, 1, 100, 50); // seller holds 50 Yes + 50 No
    let (b, s) = (ord(&t, 0, 0, 0, 600_000, 10, 1), ord(&t, 1, 0, 1, 500_000, 10, 1));
    let cost = t.c.settle_trade(&fid(&t.env, 1), &b, &s, &10, &550_000, &0);
    assert_eq!(cost, 6); // 5.5 rounds UP against the buyer
    assert_eq!((t.c.balance(&t.u[0]), t.c.balance(&t.u[1])), (94, 50 + 6));
    assert_eq!((t.c.shares(&t.id, &t.u[0], &0), t.c.shares(&t.id, &t.u[1], &0)), (10, 40));
    assert_eq!(t.c.filled(&t.c.order_hash(&b.order)), 10);
}

#[test]
fn partial_fills_accumulate_and_cannot_exceed_quantity() {
    let t = setup();
    fund(&t, 0, 1000, 0);
    fund(&t, 1, 1000, 100);
    let b = ord(&t, 0, 0, 0, 700_000, 25, 1);
    let s = ord(&t, 1, 0, 1, 400_000, 100, 1);
    t.c.settle_trade(&fid(&t.env, 1), &b, &s, &10, &500_000, &0);
    t.c.settle_trade(&fid(&t.env, 2), &b, &s, &10, &500_000, &0);
    assert_eq!(t.c.filled(&t.c.order_hash(&b.order)), 20);
    assert_eq!(t.c.try_settle_trade(&fid(&t.env, 3), &b, &s, &6, &500_000, &0).err().unwrap().unwrap(), Error::Overfill);
    t.c.settle_trade(&fid(&t.env, 3), &b, &s, &5, &500_000, &0);
    assert_eq!(t.c.filled(&t.c.order_hash(&s.order)), 25);
}

#[test]
fn fill_id_replay_is_rejected_and_changes_nothing() {
    let t = setup();
    fund(&t, 0, 1000, 0);
    fund(&t, 1, 1000, 100);
    let (b, s) = (ord(&t, 0, 0, 0, 700_000, 50, 1), ord(&t, 1, 0, 1, 400_000, 50, 1));
    t.c.settle_trade(&fid(&t.env, 7), &b, &s, &10, &500_000, &0);
    let snap = (t.c.balance(&t.u[0]), t.c.balance(&t.u[1]), t.c.shares(&t.id, &t.u[0], &0));
    assert_eq!(t.c.try_settle_trade(&fid(&t.env, 7), &b, &s, &10, &500_000, &0).err().unwrap().unwrap(), Error::AlreadySettled);
    assert_eq!(snap, (t.c.balance(&t.u[0]), t.c.balance(&t.u[1]), t.c.shares(&t.id, &t.u[0], &0)));
    assert!(t.c.fill_used(&fid(&t.env, 7)));
}

#[test]
fn mint_and_merge_keep_every_invariant() {
    let t = setup();
    fund(&t, 0, 1000, 0);
    fund(&t, 1, 1000, 0);
    let (by, bn) = (ord(&t, 0, 0, 0, 600_000, 100, 1), ord(&t, 1, 1, 0, 500_000, 100, 1));
    t.c.settle_mint(&fid(&t.env, 1), &by, &bn, &100, &550_000, &0); // yes pays ceil(55)=55, no pays 45
    assert_eq!((t.c.balance(&t.u[0]), t.c.balance(&t.u[1])), (1000 - 55, 1000 - 45));
    let m = t.c.market(&t.id);
    assert_eq!((m.sets, m.locked), (100, 100));
    assert_eq!((t.c.shares(&t.id, &t.u[0], &0), t.c.shares(&t.id, &t.u[1], &1)), (100, 100));
    assert_eq!(t.tok.balance(&t.cid), 2000 - 0); // contract holds everything deposited; nothing created or lost
    // now they sell the sets back: u0 sells Yes, u1 sells No, merging 100 sets and releasing 100 collateral
    let (sy, sn) = (ord(&t, 0, 0, 1, 500_000, 100, 2), ord(&t, 1, 1, 1, 400_000, 100, 2));
    t.c.settle_merge(&fid(&t.env, 2), &sy, &sn, &100, &520_000, &0); // yes gets ceil(52)=52, no gets 48
    let m = t.c.market(&t.id);
    assert_eq!((m.sets, m.locked), (0, 0));
    assert_eq!(t.c.balance(&t.u[0]) + t.c.balance(&t.u[1]), 2000 - 100 + 100);
    assert_eq!(t.tok.balance(&t.cid), 2000);
}

#[test]
fn tiny_quantities_cannot_be_bought_for_free() {
    let t = setup();
    fund(&t, 0, 10, 0);
    fund(&t, 1, 10, 5);
    let (b, s) = (ord(&t, 0, 0, 0, 10, 3, 1), ord(&t, 1, 0, 1, 1, 3, 1));
    let cost = t.c.settle_trade(&fid(&t.env, 1), &b, &s, &1, &1, &0); // 1 share at price 1e-6 still costs 1 base unit
    assert_eq!(cost, 1);
    assert_eq!(t.c.balance(&t.u[0]), 9);
}

#[test]
fn forged_tampered_and_other_key_signatures_are_rejected() {
    let t = setup();
    fund(&t, 0, 1000, 0);
    fund(&t, 1, 1000, 100);
    let s = ord(&t, 1, 0, 1, 400_000, 100, 1);
    // signed by someone else's key
    let forged = sign_with(&t, &t.k[2], &t.cid, &raw(&t, 0, 0, 0, 700_000, 10, EXP, 1));
    assert!(t.c.try_settle_trade(&fid(&t.env, 1), &forged, &s, &10, &500_000, &0).is_err());
    // tampered after signing (qty increased)
    let mut tam = ord(&t, 0, 0, 0, 700_000, 10, 2);
    tam.order.qty = 1000;
    assert!(t.c.try_settle_trade(&fid(&t.env, 2), &tam, &s, &10, &500_000, &0).is_err());
    // tampered price
    let mut tam2 = ord(&t, 0, 0, 0, 700_000, 10, 3);
    tam2.order.price = 999_999;
    assert!(t.c.try_settle_trade(&fid(&t.env, 3), &tam2, &s, &10, &900_000, &0).is_err());
    // all-zero signature
    let mut z = ord(&t, 0, 0, 0, 700_000, 10, 4);
    z.sig = BytesN::from_array(&t.env, &[0u8; 64]);
    assert!(t.c.try_settle_trade(&fid(&t.env, 4), &z, &s, &10, &500_000, &0).is_err());
    assert_eq!(t.c.balance(&t.u[0]), 1000);
}

#[test]
fn signatures_do_not_replay_across_contracts_or_markets() {
    let t = setup();
    fund(&t, 0, 1000, 0);
    fund(&t, 1, 1000, 100);
    // second deployment with the same users and keys
    let (c2, cid2, id2) = deploy(&t.env, &t.tok.address, &t.matcher, &t.u, &t.k);
    c2.deposit(&t.u[0], &1000);
    c2.deposit(&t.u[1], &1000);
    c2.split(&t.u[1], &id2, &100);
    let (b, s) = (ord(&t, 0, 0, 0, 700_000, 10, 1), ord(&t, 1, 0, 1, 400_000, 10, 1)); // signed for contract 1
    assert_eq!(id2, t.id); // same market id on both, so only the domain separation protects us
    assert!(c2.try_settle_trade(&fid(&t.env, 1), &b, &s, &10, &500_000, &0).is_err());
    assert_eq!(c2.balance(&t.u[0]), 1000);
    // and they do work where they were signed
    t.c.settle_trade(&fid(&t.env, 1), &b, &s, &10, &500_000, &0);
    let _ = cid2;
}

#[test]
fn expired_cancelled_and_cancel_all_orders_cannot_settle() {
    let t = setup();
    fund(&t, 0, 1000, 0);
    fund(&t, 1, 1000, 100);
    let s = ord(&t, 1, 0, 1, 400_000, 100, 10);
    // expired
    let short = sign_with(&t, &t.k[0], &t.cid, &raw(&t, 0, 0, 0, 700_000, 10, T0 + 5, 1));
    t.env.ledger().set_timestamp(T0 + 5);
    assert_eq!(t.c.try_settle_trade(&fid(&t.env, 1), &short, &s, &5, &500_000, &0).err().unwrap().unwrap(), Error::OrderExpired);
    t.env.ledger().set_timestamp(T0);
    // cancel_order
    let b = ord(&t, 0, 0, 0, 700_000, 10, 2);
    t.c.cancel_order(&t.u[0], &b.order);
    assert_eq!(t.c.try_settle_trade(&fid(&t.env, 2), &b, &s, &5, &500_000, &0).err().unwrap().unwrap(), Error::OrderCancelled);
    // cancel_all_before: nonces below 50 die, 50 and above live
    let (lo, hi) = (ord(&t, 0, 0, 0, 700_000, 10, 49), ord(&t, 0, 0, 0, 700_000, 10, 50));
    t.c.cancel_all_before(&t.u[0], &50);
    assert_eq!(t.c.try_settle_trade(&fid(&t.env, 3), &lo, &s, &5, &500_000, &0).err().unwrap().unwrap(), Error::OrderCancelled);
    t.c.settle_trade(&fid(&t.env, 4), &hi, &s, &5, &500_000, &0);
    // only the maker can cancel; the matcher / strangers cannot
    let victim = ord(&t, 1, 0, 1, 400_000, 10, 99);
    t.env.mock_auths(&[MockAuth { address: &t.u[2], invoke: &MockAuthInvoke { contract: &t.cid, fn_name: "cancel_order", args: (&t.u[1], victim.order.clone()).into_val(&t.env), sub_invokes: &[] } }]);
    assert!(t.c.try_cancel_order(&t.u[1], &victim.order).is_err());
    t.env.mock_all_auths();
}

#[test]
fn price_limits_and_pairing_rules_are_enforced_on_chain() {
    let t = setup();
    fund(&t, 0, 1000, 0);
    fund(&t, 1, 1000, 100);
    let (b, s) = (ord(&t, 0, 0, 0, 600_000, 10, 1), ord(&t, 1, 0, 1, 500_000, 10, 1));
    assert_eq!(ex(t.c.try_settle_trade(&fid(&t.env, 1), &b, &s, &5, &600_001, &0)), Error::PriceLimit); // above buyer limit
    assert_eq!(ex(t.c.try_settle_trade(&fid(&t.env, 2), &b, &s, &5, &499_999, &0)), Error::PriceLimit); // below seller limit
    // buy x buy, wrong outcomes, swapped sides
    assert_eq!(ex(t.c.try_settle_trade(&fid(&t.env, 3), &b, &b, &5, &550_000, &0)), Error::BadOrder);
    let no_sell = ord(&t, 1, 1, 1, 500_000, 10, 2);
    assert_eq!(ex(t.c.try_settle_trade(&fid(&t.env, 4), &b, &no_sell, &5, &550_000, &0)), Error::BadOrder);
    assert_eq!(ex(t.c.try_settle_trade(&fid(&t.env, 5), &s, &b, &5, &550_000, &0)), Error::BadOrder);
    // mint needs p0+p1 >= S: execution price must satisfy both limits
    let (by, bn) = (ord(&t, 0, 0, 0, 400_000, 10, 3), ord(&t, 1, 1, 0, 500_000, 10, 3));
    assert_eq!(ex(t.c.try_settle_mint(&fid(&t.env, 6), &by, &bn, &5, &450_000, &0)), Error::PriceLimit); // 400k+500k < S
    // merge needs p0+p1 <= S
    let (sy, sn) = (ord(&t, 1, 0, 1, 600_000, 10, 4), ord(&t, 0, 1, 1, 500_000, 10, 4));
    assert_eq!(ex(t.c.try_settle_merge(&fid(&t.env, 7), &sy, &sn, &5, &600_000, &0)), Error::PriceLimit); // no side would get >= its limit
    // malformed orders
    let zero = ord(&t, 0, 0, 0, 1, 10, 5);
    let mut bad = zero.clone();
    bad.order.price = S; // price == 1.0 is not a valid probability price
    assert_eq!(ex(t.c.try_settle_trade(&fid(&t.env, 8), &bad, &s, &5, &500_000, &0)), Error::BadOrder);
}

#[test]
fn self_trade_is_rejected() {
    let t = setup();
    fund(&t, 0, 1000, 50);
    let (b, s) = (ord(&t, 0, 0, 0, 600_000, 10, 1), ord(&t, 0, 0, 1, 500_000, 10, 2));
    assert_eq!(t.c.try_settle_trade(&fid(&t.env, 1), &b, &s, &5, &550_000, &0).err().unwrap().unwrap(), Error::SelfTrade);
}

#[test]
fn only_the_matcher_can_settle_and_users_cannot_be_drained() {
    let t = setup();
    fund(&t, 0, 1000, 0);
    fund(&t, 1, 1000, 100);
    let (b, s) = (ord(&t, 0, 0, 0, 700_000, 10, 1), ord(&t, 1, 0, 1, 400_000, 10, 1));
    let evil = Address::generate(&t.env);
    let args = (fid(&t.env, 1), b.clone(), s.clone(), 10i128, 500_000u64, 0u32).into_val(&t.env);
    t.env.mock_auths(&[MockAuth { address: &evil, invoke: &MockAuthInvoke { contract: &t.cid, fn_name: "settle_trade", args, sub_invokes: &[] } }]);
    assert!(t.c.try_settle_trade(&fid(&t.env, 1), &b, &s, &10, &500_000, &0).is_err());
    // even the matcher (all auths) can only trade inside the signed limits; a price above the buyer's limit is refused
    t.env.mock_all_auths();
    assert_eq!(t.c.try_settle_trade(&fid(&t.env, 2), &b, &s, &10, &900_000, &0).err().unwrap().unwrap(), Error::PriceLimit);
    assert_eq!(t.c.balance(&t.u[0]), 1000);
    // matcher rotation is timelocked
    let new = Address::generate(&t.env);
    t.c.propose_matcher(&new);
    assert_eq!(t.c.try_activate_matcher().err().unwrap().unwrap(), Error::TimelockActive);
}

#[test]
fn closed_unfunded_and_keyless_cases_fail_without_state_change() {
    let t = setup();
    fund(&t, 0, 10, 0);
    fund(&t, 1, 1000, 100);
    let s = ord(&t, 1, 0, 1, 400_000, 100, 1);
    // insolvent buyer (balance 10, would cost 50)
    let b = ord(&t, 0, 0, 0, 700_000, 100, 1);
    assert_eq!(t.c.try_settle_trade(&fid(&t.env, 1), &b, &s, &100, &500_000, &0).err().unwrap().unwrap(), Error::InsufficientBalance);
    // short seller: a user with no shares
    fund(&t, 2, 1000, 0);
    let s2 = ord(&t, 2, 0, 1, 400_000, 10, 1);
    let b2 = ord(&t, 0, 0, 0, 700_000, 10, 2);
    assert_eq!(t.c.try_settle_trade(&fid(&t.env, 2), &b2, &s2, &10, &500_000, &0).err().unwrap().unwrap(), Error::InsufficientShares);
    // a user with no registered key cannot have an order authorized
    let stranger = Address::generate(&t.env);
    let o = Order { market_id: t.id.clone(), maker: stranger, outcome: 0, side: 0, price: 600_000, qty: 5, expiry: EXP, nonce: 1, max_fee: 0, flags: 0 };
    let so = SignedOrder { order: o, sig: BytesN::from_array(&t.env, &[1u8; 64]) };
    assert_eq!(t.c.try_settle_trade(&fid(&t.env, 3), &so, &s, &5, &500_000, &0).err().unwrap().unwrap(), Error::NoTradingKey);
    // after cutoff nothing settles, even a perfectly valid pair
    let (bv, sv) = (ord(&t, 0, 0, 0, 700_000, 1, 9), ord(&t, 1, 0, 1, 400_000, 1, 9));
    t.env.ledger().set_timestamp(CUT);
    assert_eq!(t.c.try_settle_trade(&fid(&t.env, 4), &bv, &sv, &1, &500_000, &0).err().unwrap().unwrap(), Error::TradingClosed);
    assert_eq!((t.c.balance(&t.u[0]), t.c.shares(&t.id, &t.u[0], &0)), (10, 0));
}

#[test]
fn trading_keys_are_exclusive_and_rotation_invalidates_old_orders() {
    let t = setup();
    fund(&t, 0, 1000, 0);
    fund(&t, 1, 1000, 100);
    let pk1 = BytesN::from_array(&t.env, &t.k[1].verifying_key().to_bytes());
    assert_eq!(t.c.try_register_key(&t.u[0], &pk1).err().unwrap().unwrap(), Error::KeyTaken);
    let old = ord(&t, 0, 0, 0, 700_000, 10, 1);
    let s = ord(&t, 1, 0, 1, 400_000, 100, 1);
    let nk = SigningKey::from_bytes(&[9u8; 32]);
    t.c.register_key(&t.u[0], &BytesN::from_array(&t.env, &nk.verifying_key().to_bytes()));
    assert!(t.c.try_settle_trade(&fid(&t.env, 1), &old, &s, &5, &500_000, &0).is_err()); // signed with the old key
    let fresh = sign_with(&t, &nk, &t.cid, &raw(&t, 0, 0, 0, 700_000, 10, EXP, 2));
    t.c.settle_trade(&fid(&t.env, 2), &fresh, &s, &5, &500_000, &0);
    // the old key is free again
    t.c.register_key(&t.u[2], &BytesN::from_array(&t.env, &t.k[0].verifying_key().to_bytes()));
}

/// Prints the message/signature of a fixed order so the TypeScript signer can be checked against it byte for byte.
#[test]
fn cross_language_test_vector() {
    let t = setup();
    let o = raw(&t, 0, 0, 0, 600_000, 12345, EXP, 7);
    let pk = BytesN::from_array(&t.env, &t.k[0].verifying_key().to_bytes());
    let msg = to_vec(&t.env.as_contract(&t.cid, || order_message(&t.env, &o, &pk)));
    let h = t.c.order_hash(&o);
    let hex = |b: &[u8]| b.iter().map(|x| format!("{:02x}", x)).collect::<std::string::String>();
    let sig = t.k[0].sign(&msg).to_bytes();
    println!("VECTOR contract_xdr={}\nVECTOR network={}\nVECTOR market={}\nVECTOR key={}\nVECTOR msg={}\nVECTOR hash={}\nVECTOR sig={}", hex(&to_vec(&t.cid.to_xdr(&t.env))), hex(&t.env.ledger().network_id().to_array()), hex(&t.id.to_array()), hex(&pk.to_array()), hex(&msg), hex(&h.to_array()), hex(&sig));
    assert_eq!(msg.len(), 8 + 32 + 40 + 32 + 32 + 2 + 8 + 16 + 8 + 8 + 16 + 4);
}

// ---------- property test: random signed matches interleaved with the rest of the engine ----------
#[derive(Clone, Debug)]
enum Op {
    Deposit(usize, i128),
    Withdraw(usize, i128),
    Split(usize, i128),
    Merge(usize, i128),
    Trade { b: usize, s: usize, outcome: u32, bp: u64, sp: u64, bq: i128, sq: i128, q: i128, e: u64 },
    Mint { y: usize, n: usize, yp: u64, np: u64, q: i128, e: u64 },
    MergeFill { y: usize, n: usize, yp: u64, np: u64, q: i128, e: u64 },
}
fn op_strategy() -> impl Strategy<Value = Op> {
    let u = 0usize..3;
    let price = 1u64..S;
    prop_oneof![
        (u.clone(), 1i128..500).prop_map(|(a, x)| Op::Deposit(a, x)),
        (u.clone(), 1i128..500).prop_map(|(a, x)| Op::Withdraw(a, x)),
        (u.clone(), 1i128..200).prop_map(|(a, x)| Op::Split(a, x)),
        (u.clone(), 1i128..200).prop_map(|(a, x)| Op::Merge(a, x)),
        (u.clone(), u.clone(), 0u32..2, price.clone(), price.clone(), 1i128..100, 1i128..100, 1i128..100, price.clone())
            .prop_map(|(b, s, outcome, bp, sp, bq, sq, q, e)| Op::Trade { b, s, outcome, bp, sp, bq, sq, q, e }),
        (u.clone(), u.clone(), price.clone(), price.clone(), 1i128..100, price.clone()).prop_map(|(y, n, yp, np, q, e)| Op::Mint { y, n, yp, np, q, e }),
        (u.clone(), u.clone(), price.clone(), price.clone(), 1i128..100, price.clone()).prop_map(|(y, n, yp, np, q, e)| Op::MergeFill { y, n, yp, np, q, e }),
    ]
}
fn check(t: &T, hashes: &StdVec<(BytesN<32>, i128)>, total_tokens: i128) -> Result<(), TestCaseError> {
    let m = t.c.market(&t.id);
    let bal: i128 = t.u.iter().map(|a| t.c.balance(a)).sum();
    let ys: i128 = t.u.iter().map(|a| t.c.shares(&t.id, a, &0)).sum();
    let ns: i128 = t.u.iter().map(|a| t.c.shares(&t.id, a, &1)).sum();
    prop_assert_eq!(t.tok.balance(&t.cid), bal + (m.locked - m.paid), "I1");
    prop_assert!(ys == ns && ns == m.sets && m.sets == m.locked, "I2 y={} n={} sets={} locked={}", ys, ns, m.sets, m.locked);
    prop_assert!(m.paid <= m.locked, "I3");
    let wallets: i128 = t.u.iter().map(|a| t.tok.balance(a)).sum();
    prop_assert_eq!(wallets + t.tok.balance(&t.cid), total_tokens, "token conservation");
    for (h, q) in hashes { let f = t.c.filled(h); prop_assert!(f >= 0 && f <= *q, "Filled {} > qty {}", f, q); }
    Ok(())
}
proptest! {
    #![proptest_config(ProptestConfig::with_cases(1000))]
    #[test]
    fn random_signed_matches_conserve_collateral_and_never_overfill(ops in proptest::collection::vec(op_strategy(), 1..40)) {
        let t = setup();
        let total = FUND * 3;
        let mut nonce = 1u64; let mut fid_n = 1u64;
        let mut hashes: StdVec<(BytesN<32>, i128)> = StdVec::new();
        for op in ops {
            match op {
                Op::Deposit(a, x) => { let _ = t.c.try_deposit(&t.u[a], &x); }
                Op::Withdraw(a, x) => { let _ = t.c.try_withdraw(&t.u[a], &x); }
                Op::Split(a, x) => { let _ = t.c.try_split(&t.u[a], &t.id, &x); }
                Op::Merge(a, x) => { let _ = t.c.try_merge(&t.u[a], &t.id, &x); }
                Op::Trade { b, s, outcome, bp, sp, bq, sq, q, e } => {
                    nonce += 2; fid_n += 1;
                    let (bo, so) = (ord(&t, b, outcome, 0, bp, bq, nonce), ord(&t, s, outcome, 1, sp, sq, nonce + 1));
                    hashes.push((t.c.order_hash(&bo.order), bq)); hashes.push((t.c.order_hash(&so.order), sq));
                    let _ = t.c.try_settle_trade(&fid(&t.env, fid_n), &bo, &so, &q, &e, &0);
                }
                Op::Mint { y, n, yp, np, q, e } => {
                    nonce += 2; fid_n += 1;
                    let (yo, no) = (ord(&t, y, 0, 0, yp, 100, nonce), ord(&t, n, 1, 0, np, 100, nonce + 1));
                    hashes.push((t.c.order_hash(&yo.order), 100)); hashes.push((t.c.order_hash(&no.order), 100));
                    let _ = t.c.try_settle_mint(&fid(&t.env, fid_n), &yo, &no, &q, &e, &0);
                }
                Op::MergeFill { y, n, yp, np, q, e } => {
                    nonce += 2; fid_n += 1;
                    let (yo, no) = (ord(&t, y, 0, 1, yp, 100, nonce), ord(&t, n, 1, 1, np, 100, nonce + 1));
                    hashes.push((t.c.order_hash(&yo.order), 100)); hashes.push((t.c.order_hash(&no.order), 100));
                    let _ = t.c.try_settle_merge(&fid(&t.env, fid_n), &yo, &no, &q, &e, &0);
                }
            }
            check(&t, &hashes, total)?;
        }
    }
}

#[path = "test_batch.rs"]
mod batch_tests;
#[path = "test_fees.rs"]
mod fee_tests;
