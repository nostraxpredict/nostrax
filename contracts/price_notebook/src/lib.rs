#![no_std]
//! Start prices for rounds longer than Reflector's memory. Reflector forgets a price after about 22 hours (measured 2026-12-30 on both networks), so a one-day round would lose its start price.
//! `keep` copies one price from the Reflector oracle into this contract. ANYBODY may call it, nobody can choose the number: it always comes from Reflector, for exactly the asked mark, and a kept price is never changed.
//! For everything else this contract behaves like `updown_oracle`: it passes the question on, and "USD" is always worth exactly 1 dollar. No owner, no settings.
use soroban_sdk::{contract, contractclient, contracterror, contractimpl, contracttype, symbol_short, Address, Env, Symbol};

/// One dollar with the 14 decimals Reflector uses.
pub const ONE: i128 = 100_000_000_000_000;
/// Reflector publishes one price every five minutes.
pub const STEP_S: u64 = 300;
const ORACLE: Symbol = symbol_short!("ORACLE");
const DAY: u32 = 17_280;
/// A kept price stays this long: a one-day round, its latest deadline (at most one more day) and a wide margin.
pub const KEEP: u32 = 10 * DAY;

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
#[contracttype]
#[derive(Clone)]
enum Key {
    Kept(Symbol, u64),
}
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    /// The oracle has no price for this mark (not yet, or not any more).
    NoPrice = 1,
    /// Only prices of the outside world on a five-minute mark can be kept.
    BadQuestion = 2,
}
#[contractclient(name = "OracleClient")]
pub trait PriceOracle {
    fn price(env: Env, asset: Asset, timestamp: u64) -> Option<PriceData>;
    fn resolution(env: Env) -> u32;
    fn decimals(env: Env) -> u32;
}

#[contract]
pub struct PriceNotebook;

#[contractimpl]
impl PriceNotebook {
    /// Only for an oracle with 14 decimals and five-minute marks, so that the fixed dollar has the same unit.
    pub fn __constructor(env: Env, oracle: Address) {
        let o = OracleClient::new(&env, &oracle);
        assert!(o.decimals() == 14 && o.resolution() as u64 == STEP_S);
        env.storage().instance().set(&ORACLE, &oracle);
    }
    /// Copies the oracle's price of this mark. Anybody may call it, as often as they like: the first copy stays.
    pub fn keep(env: Env, asset: Symbol, timestamp: u64) -> Result<PriceData, Error> {
        if timestamp % STEP_S != 0 || asset == symbol_short!("USD") {
            return Err(Error::BadQuestion);
        }
        if let Some(p) = Self::kept(env.clone(), asset.clone(), timestamp) {
            return Ok(p);
        }
        let p = OracleClient::new(&env, &Self::oracle(env.clone())).price(&Asset::Other(asset.clone()), &timestamp).ok_or(Error::NoPrice)?;
        if p.timestamp != timestamp || p.price <= 0 {
            return Err(Error::NoPrice);
        }
        let k = Key::Kept(asset, timestamp);
        env.storage().temporary().set(&k, &p);
        env.storage().temporary().extend_ttl(&k, KEEP, KEEP);
        Ok(p)
    }
    /// The copy of this mark, if there is one.
    pub fn kept(env: Env, asset: Symbol, timestamp: u64) -> Option<PriceData> {
        env.storage().temporary().get(&Key::Kept(asset, timestamp))
    }
    pub fn price(env: Env, asset: Asset, timestamp: u64) -> Option<PriceData> {
        if let Asset::Other(s) = &asset {
            if *s == symbol_short!("USD") {
                return Some(PriceData { price: ONE, timestamp });
            }
            if let Some(p) = Self::kept(env.clone(), s.clone(), timestamp) {
                return Some(p);
            }
        }
        OracleClient::new(&env, &Self::oracle(env.clone())).price(&asset, &timestamp)
    }
    pub fn resolution(env: Env) -> u32 {
        OracleClient::new(&env, &Self::oracle(env.clone())).resolution()
    }
    pub fn decimals(_env: Env) -> u32 {
        14
    }
    /// The oracle behind this contract.
    pub fn oracle(env: Env) -> Address {
        env.storage().instance().extend_ttl(30 * DAY, 90 * DAY);
        env.storage().instance().get(&ORACLE).unwrap()
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::testutils::{storage::Temporary as _, Address as _, Ledger as _};

    /// An oracle whose answers can be changed and removed, as time does with the real one.
    #[contract]
    struct Fake;
    #[contractimpl]
    impl Fake {
        pub fn price(env: Env, asset: Asset, timestamp: u64) -> Option<PriceData> { env.storage().persistent().get(&(asset, timestamp)) }
        pub fn resolution(env: Env) -> u32 { env.storage().instance().get(&symbol_short!("R")).unwrap_or(300) }
        pub fn decimals(env: Env) -> u32 { env.storage().instance().get(&symbol_short!("D")).unwrap_or(14) }
        pub fn unit(env: Env, d: u32, r: u32) { env.storage().instance().set(&symbol_short!("D"), &d); env.storage().instance().set(&symbol_short!("R"), &r); }
        pub fn put(env: Env, s: Symbol, t: u64, price: i128, at: u64) { env.storage().persistent().set(&(Asset::Other(s), t), &PriceData { price, timestamp: at }); }
        pub fn forget(env: Env, s: Symbol, t: u64) { env.storage().persistent().remove(&(Asset::Other(s), t)); }
    }
    fn setup() -> (Env, FakeClient<'static>, PriceNotebookClient<'static>) {
        let env = Env::default();
        let f = env.register(Fake, ());
        let c = env.register(PriceNotebook, (f.clone(),));
        (env.clone(), FakeClient::new(&env, &f), PriceNotebookClient::new(&env, &c))
    }
    const BTC: Symbol = symbol_short!("BTC");
    const ETH: Symbol = symbol_short!("ETH");
    const T: u64 = 1_800_000_000;

    #[test]
    fn a_kept_price_outlives_the_oracle_and_never_changes() {
        let (_e, f, c) = setup();
        f.put(&BTC, &T, &(7 * ONE), &T);
        let p = PriceData { price: 7 * ONE, timestamp: T };
        assert_eq!(c.kept(&BTC, &T), None);
        assert_eq!(c.keep(&BTC, &T), p);
        f.put(&BTC, &T, &(8 * ONE), &T); // even if the oracle changed its mind
        assert_eq!((c.keep(&BTC, &T), c.price(&Asset::Other(BTC), &T)), (p.clone(), Some(p.clone())));
        f.forget(&BTC, &T);
        assert_eq!((c.keep(&BTC, &T), c.price(&Asset::Other(BTC), &T), c.kept(&BTC, &T)), (p.clone(), Some(p.clone()), Some(p)));
        assert_eq!((c.price(&Asset::Other(ETH), &T), c.price(&Asset::Other(BTC), &(T + 300))), (None, None)); // nothing else is touched
    }
    #[test]
    fn without_a_copy_every_answer_comes_from_the_oracle() {
        let (e, f, c) = setup();
        f.put(&ETH, &T, &3, &T);
        assert_eq!(c.price(&Asset::Other(ETH), &T), Some(PriceData { price: 3, timestamp: T }));
        f.forget(&ETH, &T);
        assert_eq!(c.price(&Asset::Other(ETH), &T), None);
        for t in [0u64, 300, T, u64::MAX] { assert_eq!(c.price(&Asset::Other(symbol_short!("USD")), &t), Some(PriceData { price: ONE, timestamp: t })); }
        assert_eq!(c.price(&Asset::Stellar(Address::generate(&e)), &T), None);
        assert_eq!((c.resolution(), c.decimals(), c.oracle()), (300, 14, f.address.clone()));
    }
    #[test]
    fn refuses_what_is_not_a_real_price_of_exactly_this_mark() {
        let (_e, f, c) = setup();
        assert_eq!(c.try_keep(&BTC, &T), Err(Ok(Error::NoPrice)));
        f.put(&BTC, &T, &ONE, &(T - 300)); // another mark
        assert_eq!(c.try_keep(&BTC, &T), Err(Ok(Error::NoPrice)));
        for bad in [0i128, -1] { f.put(&BTC, &T, &bad, &T); assert_eq!(c.try_keep(&BTC, &T), Err(Ok(Error::NoPrice))); }
        f.put(&BTC, &(T + 1), &ONE, &(T + 1));
        assert_eq!(c.try_keep(&BTC, &(T + 1)), Err(Ok(Error::BadQuestion)));
        assert_eq!(c.try_keep(&symbol_short!("USD"), &T), Err(Ok(Error::BadQuestion)));
        assert_eq!(c.kept(&BTC, &T), None);
    }
    #[test]
    fn a_copy_lives_ten_days_without_help() {
        let (e, f, c) = setup();
        f.put(&BTC, &T, &ONE, &T);
        c.keep(&BTC, &T);
        e.as_contract(&c.address, || assert!(e.storage().temporary().get_ttl(&Key::Kept(BTC, T)) >= KEEP));
        f.forget(&BTC, &T);
        c.oracle(); // keeps the contract itself alive
        e.ledger().with_mut(|l| l.sequence_number += 9 * DAY);
        assert_eq!(c.price(&Asset::Other(BTC), &T), Some(PriceData { price: ONE, timestamp: T }));
    }
    #[test]
    #[should_panic]
    fn refuses_an_oracle_with_another_unit() { let (e, f, _) = setup(); f.unit(&8, &300); e.register(PriceNotebook, (f.address.clone(),)); }
    #[test]
    #[should_panic]
    fn refuses_an_oracle_with_other_marks() { let (e, f, _) = setup(); f.unit(&14, &600); e.register(PriceNotebook, (f.address.clone(),)); }
}
