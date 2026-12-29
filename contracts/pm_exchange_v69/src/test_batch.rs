//! Phase 3.1: atomic batch settlement and extra submitters. A batch must be exactly equivalent to settling its fills one by one,
//! and any failing fill must revert the entire batch (no partial application, no consumed fill ids, no filled quantity).
extern crate std;
use super::*;
use soroban_sdk::testutils::{Ledger, MockAuth, MockAuthInvoke};
use soroban_sdk::{IntoVal, Vec};

fn bf(t: &T, id: u64, kind: u32, a: &SignedOrder, b: &SignedOrder, qty: i128, price: u64) -> BatchFill {
    BatchFill { fill_id: fid(&t.env, id), kind, a: a.clone(), b: b.clone(), qty, price, taker: 0 }
}
fn vecb(t: &T, v: &[BatchFill]) -> Vec<BatchFill> {
    let mut o = Vec::new(&t.env);
    for x in v { o.push_back(x.clone()); }
    o
}
type Snap = (i128, i128, i128, i128, i128, i128, i128, i128, i128);
fn snap(t: &T) -> Snap {
    let m = t.c.market(&t.id);
    (t.c.balance(&t.u[0]), t.c.balance(&t.u[1]), t.c.balance(&t.u[2]),
     t.c.shares(&t.id, &t.u[0], &0) + t.c.shares(&t.id, &t.u[0], &1),
     t.c.shares(&t.id, &t.u[1], &0) + t.c.shares(&t.id, &t.u[1], &1),
     t.c.shares(&t.id, &t.u[2], &0) + t.c.shares(&t.id, &t.u[2], &1), m.sets, m.locked, t.tok.balance(&t.cid))
}
fn i1(t: &T) {
    let m = t.c.market(&t.id);
    let sum: i128 = (0..3).map(|i| t.c.balance(&t.u[i])).sum();
    assert_eq!(t.tok.balance(&t.cid), sum + m.locked - m.paid, "I1");
    assert_eq!(m.sets, m.locked, "I2");
}
/// u0 and u2 buyers with cash, u1 holds shares of both outcomes.
fn world() -> T<'static> {
    let t = setup();
    fund(&t, 0, 10_000, 0);
    fund(&t, 1, 10_000, 2_000);
    fund(&t, 2, 10_000, 0);
    t
}

#[test]
fn batch_equals_sequential_settlement_for_all_three_kinds() {
    let (a, b) = (world(), world());
    for t in [&a, &b] {
        // placeholder to keep both worlds identical; orders are built per world (contract address differs by env)
        let _ = t;
    }
    let build = |t: &T| -> StdVec<BatchFill> {
        let b1 = ord(t, 0, 0, 0, 600_000, 100, 1);
        let s1 = ord(t, 1, 0, 1, 500_000, 100, 1);
        let by = ord(t, 0, 0, 0, 600_000, 50, 2);
        let bn = ord(t, 2, 1, 0, 450_000, 50, 1);
        let sy = ord(t, 1, 0, 1, 400_000, 30, 2);
        let sn = ord(t, 2, 1, 1, 400_000, 30, 2);
        let b2 = ord(t, 2, 1, 0, 500_000, 20, 3);
        let s2 = ord(t, 1, 1, 1, 400_000, 20, 3);
        std::vec![bf(t, 1, 0, &b1, &s1, 60, 550_000), bf(t, 2, 1, &by, &bn, 50, 560_000), bf(t, 3, 2, &sy, &sn, 30, 520_000), bf(t, 4, 0, &b2, &s2, 20, 450_000), bf(t, 5, 0, &b1, &s1, 40, 500_000)]
    };
    let fa = build(&a);
    let n = a.c.settle_batch(&a.matcher, &vecb(&a, &fa));
    assert_eq!(n, 5);
    let fb = build(&b);
    for f in &fb {
        match f.kind {
            0 => { b.c.settle_trade(&f.fill_id, &f.a, &f.b, &f.qty, &f.price, &0); }
            1 => b.c.settle_mint(&f.fill_id, &f.a, &f.b, &f.qty, &f.price, &0),
            _ => b.c.settle_merge(&f.fill_id, &f.a, &f.b, &f.qty, &f.price, &0),
        }
    }
    assert_eq!(snap(&a), snap(&b), "batch and sequential must leave identical state");
    i1(&a);
    i1(&b);
}

#[test]
fn a_failing_fill_reverts_the_whole_batch() {
    let t = world();
    let (b1, s1) = (ord(&t, 0, 0, 0, 600_000, 100, 1), ord(&t, 1, 0, 1, 500_000, 100, 1));
    let before = snap(&t);
    // third fill executes above the buyer's limit
    let batch = vecb(&t, &[bf(&t, 1, 0, &b1, &s1, 10, 550_000), bf(&t, 2, 0, &b1, &s1, 10, 550_000), bf(&t, 3, 0, &b1, &s1, 10, 900_000)]);
    assert_eq!(ex(t.c.try_settle_batch(&t.matcher, &batch)), Error::PriceLimit);
    assert_eq!(snap(&t), before);
    assert!(!t.c.fill_used(&fid(&t.env, 1)) && !t.c.fill_used(&fid(&t.env, 2)), "no fill id may be consumed by a failed batch");
    assert_eq!(t.c.filled(&t.c.order_hash(&b1.order)), 0);
    // the same fills without the bad one then succeed (so the failure was the cause)
    t.c.settle_batch(&t.matcher, &vecb(&t, &[bf(&t, 1, 0, &b1, &s1, 10, 550_000), bf(&t, 2, 0, &b1, &s1, 10, 550_000)]));
    assert_eq!(t.c.filled(&t.c.order_hash(&b1.order)), 20);
    i1(&t);
}

#[test]
fn conflicting_fills_cannot_overfill_an_order_inside_one_batch() {
    let t = world();
    let (b1, s1) = (ord(&t, 0, 0, 0, 600_000, 100, 1), ord(&t, 1, 0, 1, 500_000, 100, 1));
    let s_other = ord(&t, 1, 0, 1, 500_000, 100, 2);
    let before = snap(&t);
    // 60 + 60 > 100 against the same buy order, using two different sell orders
    let batch = vecb(&t, &[bf(&t, 1, 0, &b1, &s1, 60, 550_000), bf(&t, 2, 0, &b1, &s_other, 60, 550_000)]);
    assert_eq!(ex(t.c.try_settle_batch(&t.matcher, &batch)), Error::Overfill);
    assert_eq!(snap(&t), before);
    // exactly 100 total is fine
    let ok = vecb(&t, &[bf(&t, 1, 0, &b1, &s1, 60, 550_000), bf(&t, 2, 0, &b1, &s_other, 40, 550_000)]);
    t.c.settle_batch(&t.matcher, &ok);
    assert_eq!(t.c.filled(&t.c.order_hash(&b1.order)), 100);
    i1(&t);
}

#[test]
fn duplicate_fill_id_inside_a_batch_and_replay_of_a_batch_are_rejected() {
    let t = world();
    let (b1, s1) = (ord(&t, 0, 0, 0, 600_000, 100, 1), ord(&t, 1, 0, 1, 500_000, 100, 1));
    let before = snap(&t);
    let dup = vecb(&t, &[bf(&t, 7, 0, &b1, &s1, 10, 550_000), bf(&t, 7, 0, &b1, &s1, 10, 550_000)]);
    assert_eq!(ex(t.c.try_settle_batch(&t.matcher, &dup)), Error::AlreadySettled);
    assert_eq!(snap(&t), before);
    let good = vecb(&t, &[bf(&t, 8, 0, &b1, &s1, 10, 550_000), bf(&t, 9, 0, &b1, &s1, 10, 550_000)]);
    t.c.settle_batch(&t.matcher, &good);
    let after = snap(&t);
    assert_eq!(ex(t.c.try_settle_batch(&t.matcher, &good)), Error::AlreadySettled);
    // a batch containing one already-used fill and one new one is rejected whole
    let mixed = vecb(&t, &[bf(&t, 20, 0, &b1, &s1, 10, 550_000), bf(&t, 8, 0, &b1, &s1, 10, 550_000)]);
    assert_eq!(ex(t.c.try_settle_batch(&t.matcher, &mixed)), Error::AlreadySettled);
    assert_eq!(snap(&t), after);
    assert!(!t.c.fill_used(&fid(&t.env, 20)));
}

#[test]
fn cancelled_expired_closed_unfunded_and_forged_orders_revert_the_batch() {
    let t = world();
    let (b1, s1) = (ord(&t, 0, 0, 0, 600_000, 100, 1), ord(&t, 1, 0, 1, 500_000, 100, 1));
    let b2 = ord(&t, 2, 0, 0, 600_000, 100, 1);
    let good = bf(&t, 1, 0, &b1, &s1, 10, 550_000);
    let before = snap(&t);
    // concurrent cancellation: u2 cancels b2 on-chain before the batch lands
    t.c.cancel_order(&t.u[2], &b2.order);
    assert_eq!(ex(t.c.try_settle_batch(&t.matcher, &vecb(&t, &[good.clone(), bf(&t, 2, 0, &b2, &s1, 10, 550_000)]))), Error::OrderCancelled);
    // cancel-all (min nonce) also covers batch members
    let b3 = ord(&t, 0, 0, 0, 600_000, 100, 5);
    t.c.cancel_all_before(&t.u[0], &10);
    assert_eq!(ex(t.c.try_settle_batch(&t.matcher, &vecb(&t, &[good.clone(), bf(&t, 3, 0, &b3, &s1, 10, 550_000)]))), Error::OrderCancelled);
    assert_eq!(snap(&t), before);
    // forged signature traps the whole batch
    let mut forged = ord(&t, 2, 0, 0, 600_000, 100, 20);
    forged.order.price = 650_000;
    assert!(t.c.try_settle_batch(&t.matcher, &vecb(&t, &[good.clone(), bf(&t, 4, 0, &forged, &s1, 10, 550_000)])).is_err());
    assert_eq!(snap(&t), before);
    // insolvent buyer in the second position reverts the first
    let rich = ord(&t, 1, 1, 0, 600_000, 100, 40);
    let _ = rich;
    let broke = ord(&t, 2, 0, 0, 900_000, 100_000, 30);
    assert_eq!(ex(t.c.try_settle_batch(&t.matcher, &vecb(&t, &[bf(&t, 5, 0, &ord(&t, 0, 0, 0, 600_000, 100, 21), &s1, 10, 550_000), bf(&t, 6, 0, &broke, &ord(&t, 1, 0, 1, 500_000, 100_000, 31), 100_000, 800_000)]))), Error::InsufficientBalance);
    assert_eq!(snap(&t), before);
    // after the cutoff the batch is refused, whatever it contains
    t.env.ledger().set_timestamp(CUT);
    assert_eq!(ex(t.c.try_settle_batch(&t.matcher, &vecb(&t, &[good]))), Error::TradingClosed);
    assert_eq!(snap(&t), before);
    i1(&t);
}

#[test]
fn only_authorised_submitters_and_bounded_sizes() {
    let t = world();
    let (b1, s1) = (ord(&t, 0, 0, 0, 600_000, 100, 1), ord(&t, 1, 0, 1, 500_000, 100, 1));
    let one = vecb(&t, &[bf(&t, 1, 0, &b1, &s1, 10, 550_000)]);
    // stranger with a valid auth for itself is not a submitter
    let evil = Address::generate(&t.env);
    assert_eq!(ex(t.c.try_settle_batch(&evil, &one)), Error::NotSubmitter);
    // stranger claiming to be the matcher without the matcher's auth
    let args = (t.matcher.clone(), one.clone()).into_val(&t.env);
    t.env.mock_auths(&[MockAuth { address: &evil, invoke: &MockAuthInvoke { contract: &t.cid, fn_name: "settle_batch", args, sub_invokes: &[] } }]);
    assert!(t.c.try_settle_batch(&t.matcher, &one).is_err());
    t.env.mock_all_auths();
    // size limits and unknown kinds
    assert_eq!(ex(t.c.try_settle_batch(&t.matcher, &Vec::new(&t.env))), Error::BadBatch);
    let mut big = Vec::new(&t.env);
    for i in 0..(MAX_BATCH as u64 + 1) { big.push_back(bf(&t, 100 + i, 0, &b1, &s1, 1, 550_000)); }
    assert_eq!(ex(t.c.try_settle_batch(&t.matcher, &big)), Error::BadBatch);
    assert_eq!(ex(t.c.try_settle_batch(&t.matcher, &vecb(&t, &[bf(&t, 1, 9, &b1, &s1, 10, 550_000)]))), Error::BadBatch);
    // submitter lifecycle: timelocked add, immediate remove
    let sub = Address::generate(&t.env);
    t.c.propose_submitter(&sub);
    assert_eq!(t.c.try_activate_submitter().err().unwrap().unwrap(), Error::TimelockActive);
    assert_eq!(ex(t.c.try_settle_batch(&sub, &one)), Error::NotSubmitter);
    t.env.ledger().set_timestamp(T0 + 3600);
    t.c.activate_submitter();
    t.env.ledger().set_timestamp(T0); // the timelock wait ran past this market's cutoff; rewind so the settle path is what is tested
    assert_eq!(t.c.submitters().len(), 1);
    t.c.settle_batch(&sub, &one);
    t.c.remove_submitter(&sub);
    assert_eq!(t.c.submitters().len(), 0);
    assert_eq!(ex(t.c.try_settle_batch(&sub, &vecb(&t, &[bf(&t, 2, 0, &b1, &s1, 10, 550_000)]))), Error::NotSubmitter);
    i1(&t);
}

#[test]
fn maximum_size_batch_settles_and_conserves() {
    let t = world();
    let (b1, s1) = (ord(&t, 0, 0, 0, 600_000, 100_000, 1), ord(&t, 1, 0, 1, 500_000, 100_000, 1));
    let mut v = Vec::new(&t.env);
    for i in 0..MAX_BATCH as u64 { v.push_back(bf(&t, 1000 + i, 0, &b1, &s1, 7, 550_000)); }
    assert_eq!(t.c.settle_batch(&t.matcher, &v), MAX_BATCH);
    assert_eq!(t.c.filled(&t.c.order_hash(&b1.order)), 7 * MAX_BATCH as i128);
    i1(&t);
}

#[test]
fn v63_fill_state_is_temporary_and_lives_as_long_as_the_order_horizon_not_the_persistent_minimum() {
    use soroban_sdk::testutils::storage::Temporary;
    let t = world();
    let ttl_of = |k: &Key| t.env.as_contract(&t.cid, || t.env.storage().temporary().get_ttl(k));
    let persistent_has = |k: &Key| t.env.as_contract(&t.cid, || t.env.storage().persistent().has(k));
    // short market (cutoff in ~1000 s): about 1 hour of margin, nowhere near the 7/120-day persistent minimum
    let (b1, s1) = (ord(&t, 0, 0, 0, 600_000, 100, 1), ord(&t, 1, 0, 1, 500_000, 100, 1));
    t.c.settle_batch(&t.matcher, &vecb(&t, &[bf(&t, 1, 0, &b1, &s1, 10, 550_000)]));
    let short = ttl_of(&Key::Used(fid(&t.env, 1)));
    assert!(short < DAY, "short horizon must not pay a day or more of rent, got {short}");
    assert!(!persistent_has(&Key::Used(fid(&t.env, 1))) && !persistent_has(&Key::Filled(t.c.order_hash(&b1.order))), "no persistent per-fill entries are created");
    assert!(t.c.fill_used(&fid(&t.env, 1)));
    // long market (cutoff in 60 days): the entries must outlive the cutoff
    let id2 = b32(&t.env, 2);
    let cut2 = T0 + 60 * 86_400;
    t.c.create_market(&id2, &b32(&t.env, 102), &1, &cut2, &(cut2 + 60), &(cut2 + 90_000), &pv(&t.env, &[500_000, 500_000]), &0, &0);
    t.c.split(&t.u[1], &id2, &500);
    let mk2 = |who: usize, side: u32, price: u64| {
        let o = Order { market_id: id2.clone(), maker: t.u[who].clone(), outcome: 0, side, price, qty: 100, expiry: cut2 + 10, nonce: 77, max_fee: 0, flags: 0 };
        sign_with(&t, &t.k[who], &t.cid, &o)
    };
    let (b2, s2) = (mk2(0, 0, 600_000), mk2(1, 1, 500_000));
    t.c.settle_batch(&t.matcher, &vecb(&t, &[bf(&t, 2, 0, &b2, &s2, 10, 550_000)]));
    let long = ttl_of(&Key::Used(fid(&t.env, 2)));
    assert!(long >= 60 * DAY && long <= TTL_CAP, "long market fill state must cover its cutoff, got {long}");
    assert!(ttl_of(&Key::Filled(t.c.order_hash(&b2.order))) >= 60 * DAY);
}

#[test]
fn v63_replay_after_the_fill_state_expired_is_still_impossible_because_the_order_expired() {
    // THE safety argument of v6.3: fill state may vanish only after the order can no longer settle. Advance past the TTL of the state: the same fill must be refused (expired), never re-applied.
    let t = world();
    let (b1, s1) = (ord(&t, 0, 0, 0, 600_000, 100, 1), ord(&t, 1, 0, 1, 500_000, 100, 1));
    t.c.settle_batch(&t.matcher, &vecb(&t, &[bf(&t, 1, 0, &b1, &s1, 10, 550_000)]));
    let hb = t.c.order_hash(&b1.order);
    assert_eq!(t.c.filled(&hb), 10);
    // inside the horizon the replay is refused as AlreadySettled and the cumulative fill persists across a later partial fill
    assert!(t.c.try_settle_batch(&t.matcher, &vecb(&t, &[bf(&t, 1, 0, &b1, &s1, 10, 550_000)])).is_err());
    t.c.settle_batch(&t.matcher, &vecb(&t, &[bf(&t, 2, 0, &b1, &s1, 10, 550_000)]));
    assert_eq!(t.c.filled(&hb), 20);
    // far past the state lifetime (and past the order expiry / cutoff)
    t.env.ledger().with_mut(|l| { l.sequence_number += 3 * 17_280; l.timestamp += 3 * 86_400; });
    assert!(!t.c.fill_used(&fid(&t.env, 1)), "the temporary entry is gone");
    assert_eq!(t.c.filled(&hb), 0, "the temporary Filled entry is gone");
    let r = t.c.try_settle_batch(&t.matcher, &vecb(&t, &[bf(&t, 1, 0, &b1, &s1, 10, 550_000)]));
    assert!(r.is_err(), "a replay must never be accepted once its state expired");
    let r2 = t.c.try_settle_batch(&t.matcher, &vecb(&t, &[bf(&t, 99, 0, &b1, &s1, 10, 550_000)]));
    assert!(r2.is_err(), "a NEW fill of the expired order must be refused too (overfill-by-expiry attack)");
}

#[test]
fn v63_refuses_a_horizon_further_than_the_maximum_state_lifetime() {
    let t = world();
    let id2 = b32(&t.env, 3);
    let cut2 = T0 + 400 * 86_400; // beyond TTL_CAP (170 days)
    t.c.create_market(&id2, &b32(&t.env, 103), &1, &cut2, &(cut2 + 60), &(cut2 + 90_000), &pv(&t.env, &[500_000, 500_000]), &0, &0);
    t.c.split(&t.u[1], &id2, &500);
    let mk = |who: usize, side: u32, price: u64| {
        let o = Order { market_id: id2.clone(), maker: t.u[who].clone(), outcome: 0, side, price, qty: 100, expiry: cut2 + 10, nonce: 78, max_fee: 0, flags: 0 };
        sign_with(&t, &t.k[who], &t.cid, &o)
    };
    let (b, s) = (mk(0, 0, 600_000), mk(1, 1, 500_000));
    let r = t.c.try_settle_batch(&t.matcher, &vecb(&t, &[bf(&t, 5, 0, &b, &s, 10, 550_000)]));
    assert_eq!(r.err().unwrap().unwrap(), Error::HorizonTooFar, "state could not be guaranteed to outlive the order: refuse");
}
