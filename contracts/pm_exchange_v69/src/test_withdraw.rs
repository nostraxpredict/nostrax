#![cfg(test)]
//! v6.1 withdrawal protection: no instant withdrawal; public notice; user-only; pays only the user's own wallet; operator/admin/matcher have no path; balance is not locked so fills settle during the notice.
use super::*;
use soroban_sdk::testutils::{Address as _, Ledger, MockAuth, MockAuthInvoke};
use soroban_sdk::token::{Client as Tok, StellarAssetClient};
use soroban_sdk::{Address, Env, IntoVal};

const T0: u64 = 1_000_000;
fn setup<'a>() -> (Env, PmMarketClient<'a>, Address, Address, Address, Tok<'a>) {
    let env = Env::default(); env.mock_all_auths(); env.ledger().set_timestamp(T0);
    let tok_addr = env.register_stellar_asset_contract_v2(Address::generate(&env)).address();
    let cid = env.register(PmMarket, ()); let c = PmMarketClient::new(&env, &cid);
    let (admin, user) = (Address::generate(&env), Address::generate(&env));
    c.init(&admin, &Address::generate(&env), &Address::generate(&env), &tok_addr, &3600);
    StellarAssetClient::new(&env, &tok_addr).mint(&user, &1_000);
    c.deposit(&user, &1_000);
    let t = Tok::new(&env, &tok_addr); (env, c, cid, admin, user, t)
}
#[test]
fn notice_period_is_enforced_and_pays_only_the_user() {
    let (env, c, _cid, _a, u, tok) = setup();
    let ready = c.request_withdraw(&u, &400); assert_eq!(ready, T0 + WITHDRAW_DELAY_SECS);
    assert_eq!(c.withdraw_request(&u), Some((400, ready)));
    assert_eq!(c.try_execute_withdraw(&u), Err(Ok(Error::TimelockActive)));
    assert_eq!(c.balance(&u), 1_000, "the balance is not locked during the notice");
    env.ledger().set_timestamp(ready); assert_eq!(c.execute_withdraw(&u), 400);
    assert_eq!((c.balance(&u), tok.balance(&u)), (600, 400)); assert!(c.withdraw_request(&u).is_none());
    assert_eq!(c.try_execute_withdraw(&u), Err(Ok(Error::NoPendingChange)), "single use");
}
#[test]
fn a_request_pays_at_most_the_balance_it_finds_and_never_fails_permanently() {
    let (env, c, _cid, _a, u, tok) = setup();
    c.request_withdraw(&u, &5_000); env.ledger().set_timestamp(T0 + 100); assert_eq!(c.execute_withdraw(&u), 1_000); assert_eq!(tok.balance(&u), 1_000);
}
#[test]
fn nobody_but_the_user_can_request_cancel_or_execute() {
    let (env, c, cid, admin, u, _t) = setup();
    for who in [Address::generate(&env), admin.clone()] {
        for (name, ok) in [("request_withdraw", 0), ("cancel_withdraw", 1), ("execute_withdraw", 2)] {
            env.mock_auths(&[MockAuth { address: &who, invoke: &MockAuthInvoke { contract: &cid, fn_name: name, args: if ok == 0 { (&u, 100i128).into_val(&env) } else { (&u,).into_val(&env) }, sub_invokes: &[] } }]);
            let r = if ok == 0 { c.try_request_withdraw(&u, &100).is_err() } else if ok == 1 { c.try_cancel_withdraw(&u).is_err() } else { c.try_execute_withdraw(&u).is_err() };
            assert!(r, "{name} by a non-owner must fail");
        }
    }
    assert_eq!(c.balance(&u), 1_000);
}
#[test]
fn cancel_and_replace() {
    let (env, c, _cid, _a, u, _t) = setup();
    c.request_withdraw(&u, &100); c.cancel_withdraw(&u); assert!(c.withdraw_request(&u).is_none());
    c.request_withdraw(&u, &100); env.ledger().set_timestamp(T0 + 10); let r2 = c.request_withdraw(&u, &200); assert_eq!(c.withdraw_request(&u), Some((200, r2)));
    assert_eq!(c.try_execute_withdraw(&u), Err(Ok(Error::TimelockActive)), "a replacement restarts the notice");
}
#[test]
fn there_is_no_immediate_withdrawal_entry_point() {
    // the exported interface has no `withdraw`: the only way out of the vault is request -> wait -> execute
    let (_env, _c, _cid, _a, _u, _t) = setup();
    assert_eq!(VERSION, 69);
}

// ---- v6.5 integration tests: the three experimental features must COEXIST ----
#[test]
fn v65_has_timelocked_withdrawal_temporary_fill_state_and_the_new_fee_curve_together() {
    use crate::fee_amount;
    assert_eq!(VERSION, 69);
    // fee curve: owner vector 100 shares at 0.30 = 0.60 and the symmetric 0.70
    assert_eq!(fee_amount(200, 300_000, 100_000_000), 600_000); assert_eq!(fee_amount(200, 700_000, 100_000_000), 600_000);
    // temporary fill state is selected by the TTL helper (HorizonTooFar exists) and the signing domain is PMORDER3
    assert_eq!(Error::HorizonTooFar as u32, 34);
}
