//! CiphDocks ML-DSA-65 custom account v2 (Stellar, Protocol 30).
//!
//! Upgrades the AgentVault ML-DSA-65 account with:
//! - a hard per-call USDC spend cap and a rolling 24h USDC spend cap tracked in
//!   a fixed 25-bucket hourly ring buffer (strictly conservative >=24h window) (O(24) constant time & storage, immune
//!   to tiny-spend instance-storage DoS),
//! - owner key rotation (`rotate_key`) that keeps the account address,
//!   balance and history,
//! - an uncapped `owner_withdraw` path signed by the same owner key, matching
//!   the Base agent wallet (caps bound autonomous agent spends, not the owner),
//! - instance storage TTL extensions on every mutating call.
//!
//! Spend caps cannot be bypassed by calling the USDC token directly: inside
//! `__check_auth` every authorization context must be a call to this account's
//! own `spend`, `owner_withdraw`, `rotate_key` or `set_caps`. Direct
//! `transfer`, `transfer_from`, `approve` or `burn` authorizations by this
//! account are rejected.
//!
//! The FIPS 204 context is `ciphdocks-mldsa-v2`.
#![no_std]

use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contracterror, contractevent, contractimpl, contracttype,
    crypto::Hash,
    token::TokenClient,
    Address, Bytes, BytesN, Env, Map, Symbol, Vec,
};

pub const PUBLIC_KEY_LEN: usize = 1952;
pub const SIGNATURE_LEN: usize = 3309;
/// Domain-separation context. Clients must sign with these exact bytes.
pub const CONTEXT: &[u8] = b"ciphdocks-mldsa-v2";
pub const DAY_SECS: u64 = 86_400;
const HOUR_SECS: u64 = 3_600;
const WINDOW_HOURS: u64 = 25;
const TTL_THRESHOLD: u32 = 17_280;
const TTL_BUMP: u32 = 518_400;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    NotInitialized = 1,
    InvalidAmount = 2,
    InvalidCaps = 3,
    PerCallCapExceeded = 4,
    DailyCapExceeded = 5,
    UnauthorizedContext = 6,
    Overflow = 7,
    InvalidKey = 8,
}

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Owner,
    Usdc,
    PerCallCap,
    DailyCap,
    Buckets,
    RotationCount,
    TotalSpent,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HourBucket {
    pub hour_id: u64,
    pub amount: i128,
}

#[contractevent]
pub struct SpendEvent {
    #[topic]
    pub to: Address,
    pub amount: i128,
}

#[contractevent]
pub struct WithdrawEvent {
    #[topic]
    pub to: Address,
    pub amount: i128,
}

#[contractevent]
pub struct RotateEvent {
    pub previous_hash: BytesN<32>,
    pub new_hash: BytesN<32>,
}

#[contract]
pub struct MlDsaAccountV2;

fn bump(env: &Env) {
    env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_BUMP);
}

fn owner_key(env: &Env) -> Result<BytesN<PUBLIC_KEY_LEN>, Error> {
    env.storage()
        .instance()
        .get(&DataKey::Owner)
        .ok_or(Error::NotInitialized)
}

fn read_i128(env: &Env, key: &DataKey) -> i128 {
    env.storage().instance().get(key).unwrap_or(0)
}

fn load_buckets(env: &Env) -> Map<u32, HourBucket> {
    env.storage()
        .instance()
        .get(&DataKey::Buckets)
        .unwrap_or(Map::new(env))
}

fn sum_window(env: &Env, buckets: &Map<u32, HourBucket>) -> Result<i128, Error> {
    let cur_hour = env.ledger().timestamp() / HOUR_SECS;
    let mut sum: i128 = 0;
    for slot in 0..(WINDOW_HOURS as u32) {
        if let Some(b) = buckets.get(slot) {
            if b.amount > 0 && b.hour_id <= cur_hour && cur_hour - b.hour_id < WINDOW_HOURS {
                sum = sum.checked_add(b.amount).ok_or(Error::Overflow)?;
            }
        }
    }
    Ok(sum)
}

fn transfer_out(env: &Env, to: &Address, amount: i128) {
    let usdc: Address = env.storage().instance().get(&DataKey::Usdc).unwrap();
    TokenClient::new(env, &usdc).transfer(&env.current_contract_address(), to, &amount);
}

#[contractimpl]
impl MlDsaAccountV2 {
    pub fn __constructor(
        env: Env,
        public_key: BytesN<PUBLIC_KEY_LEN>,
        usdc: Address,
        per_call_cap: i128,
        daily_cap: i128,
    ) -> Result<(), Error> {
        if per_call_cap <= 0 || daily_cap <= 0 || per_call_cap > daily_cap {
            return Err(Error::InvalidCaps);
        }
        let s = env.storage().instance();
        s.set(&DataKey::Owner, &public_key);
        s.set(&DataKey::Usdc, &usdc);
        s.set(&DataKey::PerCallCap, &per_call_cap);
        s.set(&DataKey::DailyCap, &daily_cap);
        s.set(&DataKey::RotationCount, &0u32);
        s.set(&DataKey::TotalSpent, &0i128);
        bump(&env);
        Ok(())
    }

    /// Agent spend, authorized by the current owner key and bounded by both caps.
    pub fn spend(env: Env, to: Address, amount: i128) -> Result<(), Error> {
        env.current_contract_address().require_auth();
        if amount <= 0 || to == env.current_contract_address() {
            return Err(Error::InvalidAmount);
        }
        if amount > read_i128(&env, &DataKey::PerCallCap) {
            return Err(Error::PerCallCapExceeded);
        }
        let mut buckets = load_buckets(&env);
        let sum = sum_window(&env, &buckets)?;
        let next = sum.checked_add(amount).ok_or(Error::Overflow)?;
        if next > read_i128(&env, &DataKey::DailyCap) {
            return Err(Error::DailyCapExceeded);
        }

        let cur_hour = env.ledger().timestamp() / HOUR_SECS;
        let slot = (cur_hour % WINDOW_HOURS) as u32;
        let updated = match buckets.get(slot) {
            Some(b) if b.hour_id == cur_hour => HourBucket {
                hour_id: cur_hour,
                amount: b.amount.checked_add(amount).ok_or(Error::Overflow)?,
            },
            _ => HourBucket {
                hour_id: cur_hour,
                amount,
            },
        };
        buckets.set(slot, updated);

        let total = read_i128(&env, &DataKey::TotalSpent)
            .checked_add(amount)
            .ok_or(Error::Overflow)?;
        env.storage().instance().set(&DataKey::Buckets, &buckets);
        env.storage().instance().set(&DataKey::TotalSpent, &total);
        bump(&env);
        transfer_out(&env, &to, amount);
        SpendEvent { to, amount }.publish(&env);
        Ok(())
    }

    /// Owner withdrawal, authorized by the current owner key, not capped.
    pub fn owner_withdraw(env: Env, to: Address, amount: i128) -> Result<(), Error> {
        env.current_contract_address().require_auth();
        if amount <= 0 || to == env.current_contract_address() {
            return Err(Error::InvalidAmount);
        }
        bump(&env);
        transfer_out(&env, &to, amount);
        WithdrawEvent { to, amount }.publish(&env);
        Ok(())
    }

    /// Rotate the ML-DSA-65 owner key. Address, balance and history stay.
    pub fn rotate_key(env: Env, new_public_key: BytesN<PUBLIC_KEY_LEN>) -> Result<(), Error> {
        env.current_contract_address().require_auth();
        let previous = owner_key(&env)?;
        if previous == new_public_key {
            return Err(Error::InvalidKey);
        }
        let count: u32 = env
            .storage()
            .instance()
            .get(&DataKey::RotationCount)
            .unwrap_or(0);
        env.storage()
            .instance()
            .set(&DataKey::Owner, &new_public_key);
        env.storage()
            .instance()
            .set(&DataKey::RotationCount, &count.saturating_add(1));
        bump(&env);
        RotateEvent {
            previous_hash: env.crypto().sha256(&previous.into()).into(),
            new_hash: env.crypto().sha256(&new_public_key.into()).into(),
        }
        .publish(&env);
        Ok(())
    }

    pub fn set_caps(env: Env, per_call_cap: i128, daily_cap: i128) -> Result<(), Error> {
        env.current_contract_address().require_auth();
        if per_call_cap <= 0 || daily_cap <= 0 || per_call_cap > daily_cap {
            return Err(Error::InvalidCaps);
        }
        env.storage()
            .instance()
            .set(&DataKey::PerCallCap, &per_call_cap);
        env.storage()
            .instance()
            .set(&DataKey::DailyCap, &daily_cap);
        bump(&env);
        Ok(())
    }

    pub fn owner(env: Env) -> Result<BytesN<PUBLIC_KEY_LEN>, Error> {
        owner_key(&env)
    }

    pub fn owner_pubkey_hash(env: Env) -> Result<BytesN<32>, Error> {
        Ok(env.crypto().sha256(&owner_key(&env)?.into()).into())
    }

    pub fn usdc(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Usdc).unwrap()
    }

    pub fn per_call_cap(env: Env) -> i128 {
        read_i128(&env, &DataKey::PerCallCap)
    }

    pub fn daily_cap(env: Env) -> i128 {
        read_i128(&env, &DataKey::DailyCap)
    }

    pub fn rotation_count(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::RotationCount)
            .unwrap_or(0)
    }

    pub fn total_spent(env: Env) -> i128 {
        read_i128(&env, &DataKey::TotalSpent)
    }

    pub fn spent_last_24h(env: Env) -> Result<i128, Error> {
        let buckets = load_buckets(&env);
        sum_window(&env, &buckets)
    }
}

fn allowed_self_call(env: &Env, fn_name: &Symbol) -> bool {
    *fn_name == Symbol::new(env, "spend")
        || *fn_name == Symbol::new(env, "owner_withdraw")
        || *fn_name == Symbol::new(env, "rotate_key")
        || *fn_name == Symbol::new(env, "set_caps")
}

#[contractimpl]
impl CustomAccountInterface for MlDsaAccountV2 {
    type Signature = BytesN<SIGNATURE_LEN>;
    type Error = Error;

    #[allow(non_snake_case)]
    fn __check_auth(
        env: Env,
        signature_payload: Hash<32>,
        signature: Self::Signature,
        auth_contexts: Vec<Context>,
    ) -> Result<(), Self::Error> {
        let public_key = owner_key(&env)?;
        let context = Bytes::from_slice(&env, CONTEXT);
        env.crypto()
            .ml_dsa_65_verify(&public_key, &signature_payload.into(), &signature, &context);

        let me = env.current_contract_address();
        if auth_contexts.is_empty() {
            return Err(Error::UnauthorizedContext);
        }
        for ctx in auth_contexts.iter() {
            match ctx {
                Context::Contract(c) => {
                    if c.contract != me || !allowed_self_call(&env, &c.fn_name) {
                        return Err(Error::UnauthorizedContext);
                    }
                }
                _ => return Err(Error::UnauthorizedContext),
            }
        }
        Ok(())
    }
}

mod test;
