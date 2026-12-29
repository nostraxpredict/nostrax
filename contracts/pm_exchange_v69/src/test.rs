#![cfg(test)]
use super::*;
use crate::shim::WdExt;
use soroban_sdk::testutils::{Address as _, Ledger, MockAuth, MockAuthInvoke, storage::{Instance as _, Persistent as _}};
use soroban_sdk::token::{Client as Tok, StellarAssetClient};
use soroban_sdk::{Address, BytesN, Env, IntoVal, Vec};

const T0: u64 = 1_000_000;
const CUT: u64 = T0 + 1_000;
const RNB: u64 = T0 + 2_000;
const VOID: u64 = T0 + 50_000;
const FUND: i128 = 1_000_000_0000000;

struct X<'a> {
    env: Env,
    c: PmMarketClient<'a>,
    cid: Address,
    tok: Tok<'a>,
    tok_addr: Address,
    admin: Address,
    resolver: Address,
    users: [Address; 3],
}
fn pv(env: &Env, v: &[u32]) -> Vec<u32> {
    let mut o = Vec::new(env);
    for x in v { o.push_back(*x); }
    o
}
fn b32(env: &Env, n: u8) -> BytesN<32> { BytesN::from_array(env, &[n; 32]) }

fn setup<'a>() -> X<'a> {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(T0);
    let tok_addr = env.register_stellar_asset_contract_v2(Address::generate(&env)).address();
    let cid = env.register(PmMarket, ());
    let c = PmMarketClient::new(&env, &cid);
    let (admin, resolver) = (Address::generate(&env), Address::generate(&env));
    c.init(&admin, &resolver, &Address::generate(&env), &tok_addr, &3600);
    let users = [Address::generate(&env), Address::generate(&env), Address::generate(&env)];
    let mint = StellarAssetClient::new(&env, &tok_addr);
    for u in &users { mint.mint(u, &FUND); }
    let tok = Tok::new(&env, &tok_addr);
    X { env, c, cid, tok, tok_addr, admin, resolver, users }
}
fn mk(x: &X, n: u8) -> BytesN<32> {
    let id = b32(&x.env, n);
    x.c.create_market(&id, &b32(&x.env, 100 + n), &1, &CUT, &RNB, &VOID, &pv(&x.env, &[500_000, 500_000]), &0, &0);
    id
}
fn at(x: &X, t: u64) { x.env.ledger().set_timestamp(t); }

#[test]
fn deposit_split_merge_roundtrip_conserves_collateral() {
    let x = setup();
    let id = mk(&x, 1);
    let a = &x.users[0];
    x.c.deposit(a, &1000);
    assert_eq!((x.tok.balance(a), x.tok.balance(&x.cid)), (FUND - 1000, 1000));
    x.c.split(a, &id, &600);
    assert_eq!((x.c.shares(&id, a, &0), x.c.shares(&id, a, &1), x.c.balance(a)), (600, 600, 400));
    let m = x.c.market(&id);
    assert_eq!((m.sets, m.locked), (600, 600));
    x.c.merge(a, &id, &600);
    x.c.withdraw(a, &1000);
    assert_eq!((x.tok.balance(a), x.tok.balance(&x.cid)), (FUND, 0));
}

#[test]
fn full_lifecycle_two_users_yes_wins() {
    let x = setup();
    let id = mk(&x, 1);
    let (a, b) = (&x.users[0], &x.users[1]);
    x.c.deposit(a, &1_000);
    x.c.split(a, &id, &1_000);
    x.c.transfer_shares(a, b, &id, &0, &400);
    assert!(x.c.is_trading(&id));
    at(&x, CUT);
    assert!(!x.c.is_trading(&id));
    assert_eq!(x.c.try_split(a, &id, &1), Err(Ok(Error::TradingClosed)));
    at(&x, RNB);
    x.c.resolve(&id, &pv(&x.env, &[1_000_000, 0]));
    assert_eq!(x.c.redeem(b, &id), 400);
    assert_eq!(x.c.redeem(a, &id), 600); // a holds 600 yes + 1000 no -> 600
    assert_eq!(x.c.try_redeem(a, &id), Err(Ok(Error::NothingToRedeem)));
    assert_eq!(x.c.try_redeem(b, &id), Err(Ok(Error::NothingToRedeem)));
    let m = x.c.market(&id);
    assert_eq!((m.locked, m.paid), (1_000, 1_000));
    x.c.withdraw(a, &600);
    x.c.withdraw(b, &400);
    assert_eq!(x.tok.balance(&x.cid), 0);
    assert_eq!(x.tok.balance(a) + x.tok.balance(b), 2 * FUND);
}

#[test]
fn tie_split_and_rounding_down_never_overpays() {
    let x = setup();
    let id = mk(&x, 1);
    let a = &x.users[0];
    x.c.deposit(a, &3);
    x.c.split(a, &id, &3);
    at(&x, RNB);
    x.c.resolve(&id, &pv(&x.env, &[500_000, 500_000])); // exact-tie 50/50
    assert_eq!(x.c.redeem(a, &id), 3); // (3*500000 + 3*500000)/1e6 = 3: complete sets are whole on a tie
    let m = x.c.market(&id);
    assert_eq!(m.locked - m.paid, 0);
}

#[test]
fn rounding_dust_stays_locked() {
    let x = setup();
    let id = mk(&x, 1);
    let (a, b) = (&x.users[0], &x.users[1]);
    x.c.deposit(a, &3);
    x.c.split(a, &id, &3);
    x.c.transfer_shares(a, b, &id, &0, &3); // b holds 3 Yes, a holds 3 No
    at(&x, RNB);
    x.c.resolve(&id, &pv(&x.env, &[333_333, 666_667]));
    assert_eq!(x.c.redeem(b, &id), 0); // floor(3*333333/1e6) = 0
    assert_eq!(x.c.redeem(a, &id), 2); // floor(3*666667/1e6) = 2
    let m = x.c.market(&id);
    assert!(m.paid <= m.locked);
    assert_eq!(m.locked - m.paid, 1); // dust stays locked, never paid to anyone
}

#[test]
fn void_paths_and_backstop() {
    let x = setup();
    let id = mk(&x, 1);
    let a = &x.users[0];
    x.c.deposit(a, &100);
    x.c.split(a, &id, &100);
    assert_eq!(x.c.try_void_by_resolver(&id), Err(Ok(Error::TooEarly))); // not before cutoff
    at(&x, CUT);
    assert_eq!(x.c.try_void_expired(&id), Err(Ok(Error::TooEarly)));
    at(&x, VOID);
    x.c.void_expired(&id); // anyone
    assert_eq!(x.c.market(&id).status, Status::Void);
    assert_eq!(x.c.redeem(a, &id), 100);
    // resolver-void on another market uses ONLY the committed payout
    let id2 = mk_future(&x, 2);
    x.c.deposit(a, &10);
    x.c.split(a, &id2, &10);
    at(&x, VOID + 20_000);
    x.c.void_by_resolver(&id2);
    assert_eq!(x.c.market(&id2).payout, Some(pv(&x.env, &[500_000, 500_000])));
    assert_eq!(x.c.try_resolve(&id2, &pv(&x.env, &[1_000_000, 0])), Err(Ok(Error::NotActive)));
}
fn mk_future(x: &X, n: u8) -> BytesN<32> {
    let now = x.env.ledger().timestamp();
    let id = b32(&x.env, n);
    x.c.create_market(&id, &b32(&x.env, 100 + n), &1, &(now + 1_000), &(now + 2_000), &(now + 90_000), &pv(&x.env, &[500_000, 500_000]), &0, &0);
    id
}

#[test]
fn rejects_bad_inputs_and_premature_actions() {
    let x = setup();
    let id = mk(&x, 1);
    let a = &x.users[0];
    let v = pv(&x.env, &[500_000, 500_000]);
    assert_eq!(x.c.try_create_market(&id, &b32(&x.env, 77), &1, &CUT, &RNB, &VOID, &v, &0, &0), Err(Ok(Error::MarketExists)));
    assert_eq!(x.c.try_create_market(&b32(&x.env, 9), &b32(&x.env, 101), &1, &CUT, &RNB, &VOID, &v, &0, &0), Err(Ok(Error::DuplicateMetadata)));
    assert_eq!(x.c.try_create_market(&b32(&x.env, 9), &b32(&x.env, 109), &1, &CUT, &(CUT - 1), &VOID, &v, &0, &0), Err(Ok(Error::BadTiming)));
    assert_eq!(x.c.try_create_market(&b32(&x.env, 9), &b32(&x.env, 109), &1, &CUT, &RNB, &VOID, &pv(&x.env, &[600_000, 600_000]), &0, &0), Err(Ok(Error::BadPayout)));
    assert_eq!(x.c.try_deposit(a, &0), Err(Ok(Error::BadAmount)));
    assert_eq!(x.c.try_deposit(a, &-5), Err(Ok(Error::BadAmount)));
    assert_eq!(x.c.try_split(a, &id, &10), Err(Ok(Error::InsufficientBalance)));
    assert_eq!(x.c.try_withdraw(a, &1), Err(Ok(Error::InsufficientBalance)));
    x.c.deposit(a, &10);
    assert_eq!(x.c.try_merge(a, &id, &1), Err(Ok(Error::InsufficientShares)));
    assert_eq!(x.c.try_resolve(&id, &pv(&x.env, &[1_000_000, 0])), Err(Ok(Error::TooEarly)));
    assert_eq!(x.c.try_redeem(a, &id), Err(Ok(Error::NotFinalized)));
    assert_eq!(x.c.try_transfer_shares(a, &x.users[1], &id, &2, &1), Err(Ok(Error::BadOutcome)));
    assert_eq!(x.c.try_market(&b32(&x.env, 200)), Err(Ok(Error::UnknownMarket)));
    at(&x, RNB);
    assert_eq!(x.c.try_resolve(&id, &pv(&x.env, &[700_000, 700_000])), Err(Ok(Error::BadPayout)));
    assert_eq!(x.c.try_resolve(&id, &pv(&x.env, &[1_000_000])), Err(Ok(Error::BadPayout)));
    assert_eq!(x.c.try_resolve(&id, &pv(&x.env, &[1_000_001, 0])), Err(Ok(Error::BadPayout)));
    x.c.resolve(&id, &pv(&x.env, &[0, 1_000_000]));
    // double settlement
    assert_eq!(x.c.try_resolve(&id, &pv(&x.env, &[1_000_000, 0])), Err(Ok(Error::NotActive)));
    assert_eq!(x.c.try_void_by_resolver(&id), Err(Ok(Error::NotActive)));
    at(&x, VOID);
    assert_eq!(x.c.try_void_expired(&id), Err(Ok(Error::NotActive)));
    assert_eq!(x.c.market(&id).payout, Some(pv(&x.env, &[0, 1_000_000])));
    assert_eq!(x.c.try_init(&x.admin, &x.resolver, &x.resolver, &x.tok_addr, &0), Err(Ok(Error::AlreadyInitialized)));
}

#[test]
fn merge_after_cutoff_allowed_but_issuance_and_transfers_closed() {
    let x = setup();
    let id = mk(&x, 1);
    let a = &x.users[0];
    x.c.deposit(a, &100);
    x.c.split(a, &id, &50);
    at(&x, CUT);
    assert_eq!(x.c.try_split(a, &id, &10), Err(Ok(Error::TradingClosed)));
    assert_eq!(x.c.try_transfer_shares(a, &x.users[1], &id, &0, &1), Err(Ok(Error::TradingClosed)));
    x.c.merge(a, &id, &50);
    assert_eq!(x.c.balance(a), 100);
}

#[test]
fn nobody_can_spend_another_users_funds_and_admin_has_no_balance_path() {
    let env = Env::default();
    env.ledger().set_timestamp(T0);
    let tok_addr = env.register_stellar_asset_contract_v2(Address::generate(&env)).address();
    let cid = env.register(PmMarket, ());
    let c = PmMarketClient::new(&env, &cid);
    let (admin, resolver, alice, evil) = (Address::generate(&env), Address::generate(&env), Address::generate(&env), Address::generate(&env));
    env.mock_all_auths();
    c.init(&admin, &resolver, &Address::generate(&env), &tok_addr, &0);
    StellarAssetClient::new(&env, &tok_addr).mint(&alice, &1000);
    c.deposit(&alice, &1000);
    for who in [&evil, &admin, &resolver] {
        env.mock_auths(&[MockAuth { address: who, invoke: &MockAuthInvoke { contract: &cid, fn_name: "request_withdraw", args: (&alice, 1000i128).into_val(&env), sub_invokes: &[] } }]);
        assert!(c.try_withdraw(&alice, &1000).is_err());
    }
    assert_eq!(c.balance(&alice), 1000);
    assert_eq!(Tok::new(&env, &tok_addr).balance(&cid), 1000);
}

#[test]
fn only_resolver_can_resolve_or_void_only_admin_can_create() {
    let env = Env::default();
    env.ledger().set_timestamp(T0);
    let tok_addr = env.register_stellar_asset_contract_v2(Address::generate(&env)).address();
    let cid = env.register(PmMarket, ());
    let c = PmMarketClient::new(&env, &cid);
    let (admin, resolver, evil) = (Address::generate(&env), Address::generate(&env), Address::generate(&env));
    env.mock_all_auths();
    c.init(&admin, &resolver, &Address::generate(&env), &tok_addr, &0);
    let (id, h, v) = (b32(&env, 1), b32(&env, 101), pv(&env, &[500_000, 500_000]));
    env.mock_auths(&[MockAuth { address: &evil, invoke: &MockAuthInvoke { contract: &cid, fn_name: "create_market", args: (&id, &h, 1u32, CUT, RNB, VOID, v.clone(), 0u32, 0u32).into_val(&env), sub_invokes: &[] } }]);
    assert!(c.try_create_market(&id, &h, &1, &CUT, &RNB, &VOID, &v, &0, &0).is_err());
    env.mock_all_auths();
    c.create_market(&id, &h, &1, &CUT, &RNB, &VOID, &v, &0, &0);
    env.ledger().set_timestamp(RNB);
    let p = pv(&env, &[1_000_000, 0]);
    for who in [&evil, &admin] {
        env.mock_auths(&[MockAuth { address: who, invoke: &MockAuthInvoke { contract: &cid, fn_name: "resolve", args: (&id, p.clone()).into_val(&env), sub_invokes: &[] } }]);
        assert!(c.try_resolve(&id, &p).is_err());
        env.mock_auths(&[MockAuth { address: who, invoke: &MockAuthInvoke { contract: &cid, fn_name: "void_by_resolver", args: (&id,).into_val(&env), sub_invokes: &[] } }]);
        assert!(c.try_void_by_resolver(&id).is_err());
    }
    assert_eq!(c.market(&id).status, Status::Active);
}

#[test]
fn admin_has_no_cancel_or_parameter_change_in_the_interface() {
    // Structural: the only admin-gated market function is create_market, and re-creating the same id or hash fails.
    let x = setup();
    let id = mk(&x, 1);
    let before = x.c.market(&id);
    assert!(x.c.try_create_market(&id, &b32(&x.env, 150), &1, &(CUT + 5), &RNB, &VOID, &pv(&x.env, &[1_000_000, 0]), &0, &0).is_err());
    assert_eq!(x.c.market(&id), before);
}

#[test]
fn governance_is_timelocked_and_two_step() {
    let x = setup();
    let newr = Address::generate(&x.env);
    x.c.propose_resolver(&newr);
    assert_eq!(x.c.try_activate_resolver(), Err(Ok(Error::TimelockActive)));
    at(&x, T0 + 3600);
    x.c.activate_resolver();
    assert_eq!(x.c.resolver_address(), newr);
    assert_eq!(x.c.try_activate_resolver(), Err(Ok(Error::NoPendingChange)));
    let na = Address::generate(&x.env);
    assert_eq!(x.c.try_accept_admin(), Err(Ok(Error::NotPendingAdmin)));
    x.c.propose_admin(&na);
    assert_eq!(x.c.admin_address(), x.admin);
    x.c.accept_admin();
    assert_eq!(x.c.admin_address(), na);
}

#[test]
fn storage_ttl_is_extended_on_use_and_bumpable() {
    let x = setup();
    let id = mk(&x, 1);
    let a = &x.users[0];
    x.c.deposit(a, &100);
    x.c.split(a, &id, &10);
    // 60 days later (past the 30d refresh threshold, inside the 90d TTL) entries are still live and get re-extended.
    x.env.ledger().with_mut(|l| { l.sequence_number += 60 * 17_280; l.timestamp += 60 * 86_400; });
    x.env.ledger().with_mut(|l| { l.min_persistent_entry_ttl = 1; });
    x.c.bump_market(&id);
    assert_eq!(x.c.shares(&id, a, &0), 10);
    // another 60 days: only alive because the first access re-extended it
    x.env.ledger().with_mut(|l| { l.sequence_number += 60 * 17_280; l.timestamp += 60 * 86_400; });
    assert_eq!(x.c.market(&id).sets, 10);
}

fn ttl_of(x: &X, k: &Key) -> u32 { x.env.as_contract(&x.cid, || x.env.storage().persistent().get_ttl(k)) }
fn inst_ttl(x: &X) -> u32 { x.env.as_contract(&x.cid, || x.env.storage().instance().get_ttl()) }
fn age(x: &X, days: u32) { x.env.ledger().with_mut(|l| { l.sequence_number += days * 17_280; l.timestamp += days as u64 * 86_400; }); }

#[test]
fn v3_instance_storage_is_extended_on_use() {
    let x = setup();
    assert_eq!(x.c.version(), 69);
    let _ = mk(&x, 1);
    // age the contract to within the threshold, then any call that reads config must re-extend the instance entry
    age(&x, 70);
    x.env.ledger().with_mut(|l| { l.min_persistent_entry_ttl = 1; });
    let before = inst_ttl(&x);
    assert!(before < 30 * 17_280, "instance should be near expiry: {}", before);
    x.c.deposit(&x.users[0], &1);
    assert!(inst_ttl(&x) >= 89 * 17_280, "instance not re-extended: {}", inst_ttl(&x));
}

#[test]
fn v3_bump_user_extends_only_the_users_existing_entries_and_changes_no_value() {
    let x = setup();
    let id = mk(&x, 1);
    let (a, b) = (&x.users[0], &x.users[1]);
    x.c.deposit(a, &100);
    x.c.split(a, &id, &10);
    age(&x, 75);
    x.env.ledger().with_mut(|l| { l.min_persistent_entry_ttl = 1; });
    let ks = Key::Shares(id.clone(), a.clone(), 0);
    let kb = Key::Bal(a.clone());
    assert!(ttl_of(&x, &ks) < 30 * 17_280 && ttl_of(&x, &kb) < 30 * 17_280);
    let snapshot = (x.c.balance(a), x.c.shares(&id, a, &0), x.c.shares(&id, a, &1), x.c.market(&id));
    // anyone (here: the other user, who holds nothing) can pay for the maintenance
    age(&x, 0);
    x.c.bump_user(a, &id);
    assert!(ttl_of(&x, &ks) >= 89 * 17_280 && ttl_of(&x, &kb) >= 89 * 17_280);
    assert_eq!(snapshot, (x.c.balance(a), x.c.shares(&id, a, &0), x.c.shares(&id, a, &1), x.c.market(&id)));
    // a user with no entries: succeeds and creates nothing
    x.c.bump_user(b, &id);
    assert_eq!((x.c.balance(b), x.c.shares(&id, b, &0)), (0, 0));
    assert!(!x.env.as_contract(&x.cid, || x.env.storage().persistent().has(&Key::Bal(b.clone()))));
    assert_eq!(x.c.try_bump_user(a, &b32(&x.env, 99)).err().map(|e| e.unwrap()), Some(Error::UnknownMarket));
}

#[test]
fn v3_market_ttl_scales_with_void_after_and_is_capped() {
    let x = setup();
    let far = T0 + 160 * 86_400; // void_after 160 days out
    let id = b32(&x.env, 5);
    x.c.create_market(&id, &b32(&x.env, 105), &1, &CUT, &RNB, &far, &pv(&x.env, &[500_000, 500_000]), &0, &0);
    let t = ttl_of(&x, &Key::Market(id.clone()));
    assert!(t >= 189 * 17_280 / 1 - 1 || t == 170 * 17_280, "expected cap (170d) for a 160d+30d horizon, got {}", t);
    assert!(t <= 170 * 17_280, "exceeds cap: {}", t);
    // a short market keeps the 90d floor
    let id2 = mk(&x, 6);
    let t2 = ttl_of(&x, &Key::Market(id2));
    assert!(t2 >= 90 * 17_280 - 1 && t2 < 100 * 17_280, "short market ttl {}", t2);
}

// ---------- randomized conservation check ----------
use proptest::prelude::*;

fn invariants(x: &X, ids: &[BytesN<32>], initial_total: i128) -> Result<(), TestCaseError> {
    let internal: i128 = x.users.iter().map(|u| x.c.balance(u)).sum();
    let mut open_claims: i128 = 0;
    for id in ids {
        let m = x.c.market(id);
        prop_assert!(m.paid <= m.locked, "I3 paid {} > locked {}", m.paid, m.locked);
        open_claims += m.locked - m.paid;
        if m.status == Status::Active {
            let (mut y, mut n) = (0i128, 0i128);
            for u in &x.users { y += x.c.shares(id, u, &0); n += x.c.shares(id, u, &1); }
            prop_assert_eq!(y, m.sets);
            prop_assert_eq!(n, m.sets);
            prop_assert_eq!(m.locked, m.sets);
        }
    }
    prop_assert_eq!(x.tok.balance(&x.cid), internal + open_claims, "I1");
    let wallets: i128 = x.users.iter().map(|u| x.tok.balance(u)).sum();
    prop_assert_eq!(wallets + x.tok.balance(&x.cid), initial_total, "token conservation");
    Ok(())
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(1000))]
    #[test]
    fn random_multi_user_operations_conserve_collateral(
        ops in proptest::collection::vec((0u8..11, 0usize..3, 0usize..3, 0usize..2, 1i128..5_000, 0u32..=1_000_000u32), 1..60)
    ) {
        let x = setup();
        let ids = [mk(&x, 1), mk(&x, 2)];
        let total = FUND * 3;
        for (op, ui, uj, mi, amt, p) in ops {
            let (u, v, id) = (&x.users[ui], &x.users[uj], &ids[mi]);
            match op {
                0 => { let _ = x.c.try_deposit(u, &amt); }
                1 => { let _ = x.c.try_withdraw(u, &amt); }
                2 => { let _ = x.c.try_split(u, id, &amt); }
                3 => { let _ = x.c.try_merge(u, id, &amt); }
                4 => { let _ = x.c.try_transfer_shares(u, v, id, &((amt % 2) as u32), &(amt / 2 + 1)); }
                5 => { let _ = x.c.try_redeem(u, id); }
                6 => { let _ = x.c.try_resolve(id, &pv(&x.env, &[p, 1_000_000 - p])); }
                7 => { let _ = x.c.try_void_by_resolver(id); }
                8 => { let _ = x.c.try_void_expired(id); }
                9 => { at(&x, [CUT, RNB, VOID, T0][(amt % 4) as usize]); }
                _ => { let _ = x.c.try_redeem(v, id); }
            }
            invariants(&x, &ids, total)?;
        }
        at(&x, VOID + 1);
        for id in &ids {
            let _ = x.c.try_void_expired(id);
            for u in &x.users { let _ = x.c.try_redeem(u, id); }
        }
        for u in &x.users { let b = x.c.balance(u); if b > 0 { x.c.withdraw(u, &b); } }
        invariants(&x, &ids, total)?;
        let mut dust = 0i128;
        for id in &ids { let m = x.c.market(id); dust += m.locked - m.paid; }
        prop_assert_eq!(x.tok.balance(&x.cid), dust);
        prop_assert!(dust <= 6, "unexpected dust {} (bound: <1 unit per redeemer per market)", dust);
    }
}

// ---------------------------------------------------------------- v6.7: automatic payout (redeem_for)
fn ex<T, C>(r: Result<Result<T, C>, Result<Error, soroban_sdk::InvokeError>>) -> Error { match r { Err(Ok(e)) => e, _ => panic!("expected a contract error") } }
fn payout_world(x: &X) -> BytesN<32> {
    let id = mk(x, 1);
    let (a, b) = (&x.users[0], &x.users[1]);
    x.c.deposit(a, &100);
    x.c.split(a, &id, &100);
    x.c.transfer_shares(a, b, &id, &0, &60); // a: 40 Yes + 100 No, b: 60 Yes
    id
}
#[test]
fn redeem_for_pays_exactly_like_redeem_into_each_users_own_balance_and_needs_no_signature() {
    let x = setup();
    let id = payout_world(&x);
    let (a, b, z) = (&x.users[0], &x.users[1], &x.users[2]);
    at(&x, RNB);
    x.c.resolve(&id, &pv(&x.env, &[1_000_000, 0]));
    let held = x.tok.balance(&x.cid);
    x.env.set_auths(&[]); // nobody signs anything
    let all = Vec::from_array(&x.env, [a.clone(), b.clone(), z.clone(), b.clone()]); // a user without shares and a duplicate
    assert_eq!(x.c.redeem_for(&id, &all), 100);
    assert_eq!((x.c.balance(a), x.c.balance(b), x.c.balance(z)), (40, 60, 0));
    assert_eq!(x.tok.balance(&x.cid), held); // no token left the contract
    let m = x.c.market(&id);
    assert_eq!((m.locked - m.paid, x.c.shares(&id, a, &1), x.c.shares(&id, b, &0)), (0, 0, 0));
    assert_eq!(x.c.redeem_for(&id, &all), 0); // repeating pays nothing
    assert_eq!((x.c.balance(a), x.c.balance(b)), (40, 60));
}
#[test]
fn redeem_for_after_redeem_and_redeem_after_redeem_for_never_pay_twice() {
    let x = setup();
    let id = payout_world(&x);
    let (a, b) = (&x.users[0], &x.users[1]);
    at(&x, RNB);
    x.c.resolve(&id, &pv(&x.env, &[500_000, 500_000]));
    assert_eq!(x.c.redeem(a, &id), 70);
    assert_eq!(x.c.redeem_for(&id, &Vec::from_array(&x.env, [a.clone(), b.clone()])), 30);
    assert_eq!(ex(x.c.try_redeem(b, &id)), Error::NothingToRedeem);
    let m = x.c.market(&id);
    assert_eq!((x.c.balance(a), x.c.balance(b), m.locked - m.paid), (70, 30, 0));
}
#[test]
fn redeem_for_is_refused_before_the_result_and_for_bad_lists_and_works_for_voided_markets() {
    let x = setup();
    let id = payout_world(&x);
    let a = &x.users[0];
    let one = Vec::from_array(&x.env, [a.clone()]);
    assert_eq!(ex(x.c.try_redeem_for(&id, &one)), Error::NotFinalized);
    at(&x, RNB);
    assert_eq!(ex(x.c.try_redeem_for(&id, &one)), Error::NotFinalized); // closed but no result yet
    x.c.void_by_resolver(&id);
    assert_eq!(ex(x.c.try_redeem_for(&id, &Vec::new(&x.env))), Error::BadBatch);
    let mut many = Vec::new(&x.env);
    for _ in 0..(MAX_PAYOUT_USERS + 1) { many.push_back(a.clone()); }
    assert_eq!(ex(x.c.try_redeem_for(&id, &many)), Error::BadBatch);
    assert_eq!(x.c.redeem_for(&id, &one), 70); // 50/50 void payout
}
#[test]
fn redeem_for_keeps_rounding_dust_locked_for_every_user() {
    let x = setup();
    let id = mk(&x, 1);
    let (a, b) = (&x.users[0], &x.users[1]);
    x.c.deposit(a, &3);
    x.c.split(a, &id, &3);
    x.c.transfer_shares(a, b, &id, &0, &3);
    at(&x, RNB);
    x.c.resolve(&id, &pv(&x.env, &[333_333, 666_667]));
    assert_eq!(x.c.redeem_for(&id, &Vec::from_array(&x.env, [b.clone(), a.clone()])), 2); // same floors as redeem: 0 + 2
    let m = x.c.market(&id);
    assert_eq!(m.locked - m.paid, 1);
}
#[test]
fn redeem_for_a_full_list_of_distinct_winners_fits_the_network_limits() {
    let x = setup();
    let id = mk(&x, 1);
    let a = &x.users[0];
    x.c.deposit(a, &1000);
    x.c.split(a, &id, &1000);
    let mut users = Vec::new(&x.env);
    for _ in 0..MAX_PAYOUT_USERS { let u = Address::generate(&x.env); x.c.transfer_shares(a, &u, &id, &0, &5); users.push_back(u); }
    at(&x, RNB);
    x.c.resolve(&id, &pv(&x.env, &[1_000_000, 0]));
    assert_eq!(x.c.redeem_for(&id, &users), 5 * MAX_PAYOUT_USERS as i128);
    for u in users.iter() { assert_eq!(x.c.balance(&u), 5); }
}
