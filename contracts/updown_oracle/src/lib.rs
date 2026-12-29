#![no_std]
//! "Up or down" for the exchange contract v7.0, which decides a round by comparing the returns of two assets.
//! This contract passes every question on to the Reflector oracle, unchanged, and answers one asset itself: "USD" is always worth exactly 1 dollar.
//! "BTC against USD" is therefore "did BTC rise?". No owner, no settings, no stored value except the address of the oracle, fixed when the contract is created.
use soroban_sdk::{contract, contractclient, contractimpl, contracttype, symbol_short, Address, Env, Symbol};

/// One dollar with the 14 decimals Reflector uses.
pub const ONE: i128 = 100_000_000_000_000;
const ORACLE: Symbol = symbol_short!("ORACLE");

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
    fn decimals(env: Env) -> u32;
}

#[contract]
pub struct UpDownOracle;

#[contractimpl]
impl UpDownOracle {
    /// Only for an oracle with 14 decimals, so that the fixed dollar has the same unit.
    pub fn __constructor(env: Env, oracle: Address) {
        assert!(OracleClient::new(&env, &oracle).decimals() == 14);
        env.storage().instance().set(&ORACLE, &oracle);
    }
    pub fn price(env: Env, asset: Asset, timestamp: u64) -> Option<PriceData> {
        if asset == Asset::Other(symbol_short!("USD")) {
            return Some(PriceData { price: ONE, timestamp });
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
        env.storage().instance().extend_ttl(30 * 17_280, 90 * 17_280);
        env.storage().instance().get(&ORACLE).unwrap()
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::testutils::Address as _;

    #[contract]
    struct Fake;
    #[contractimpl]
    impl Fake {
        pub fn price(env: Env, asset: Asset, timestamp: u64) -> Option<PriceData> {
            if asset == Asset::Other(Symbol::new(&env, "BTC")) && timestamp == 600 { Some(PriceData { price: 7 * ONE, timestamp }) } else { None }
        }
        pub fn resolution(_env: Env) -> u32 { 300 }
        pub fn decimals(env: Env) -> u32 { env.storage().instance().get(&symbol_short!("D")).unwrap_or(14) }
        pub fn set(env: Env, d: u32) { env.storage().instance().set(&symbol_short!("D"), &d); }
    }

    #[test]
    fn dollar_is_constant_and_everything_else_comes_from_the_oracle() {
        let env = Env::default();
        let fake = env.register(Fake, ());
        let c = UpDownOracleClient::new(&env, &env.register(UpDownOracle, (fake.clone(),)));
        let other = |s: &str| Asset::Other(Symbol::new(&env, s));
        for t in [0u64, 300, 600, u64::MAX] { assert_eq!(c.price(&other("USD"), &t), Some(PriceData { price: ONE, timestamp: t })); }
        assert_eq!(c.price(&other("BTC"), &600), Some(PriceData { price: 7 * ONE, timestamp: 600 }));
        assert_eq!(c.price(&other("BTC"), &300), None);
        assert_eq!(c.price(&other("ETH"), &600), None);
        assert_eq!(c.price(&other("USDC"), &600), None);
        assert_eq!(c.price(&Asset::Stellar(Address::generate(&env)), &600), None);
        assert_eq!((c.resolution(), c.decimals(), c.oracle()), (300, 14, fake));
    }
    #[test]
    #[should_panic]
    fn refuses_an_oracle_with_another_unit() {
        let env = Env::default();
        let fake = env.register(Fake, ());
        FakeClient::new(&env, &fake).set(&8);
        env.register(UpDownOracle, (fake,));
    }
}
