#![cfg(test)]
extern crate std;

use ml_dsa::{ExpandedSigningKey, MlDsa65};
use soroban_sdk::xdr::{ScErrorCode, ScErrorType};
use soroban_sdk::{
    auth::{Context, ContractContext},
    testutils::{Address as _, BytesN as _, Ledger},
    token::{StellarAssetClient, TokenClient},
    vec, Address, BytesN, Env, Error, IntoVal, Symbol, Val, Vec,
};

use super::{MlDsaAccountV2, MlDsaAccountV2Client, CONTEXT, DAY_SECS, PUBLIC_KEY_LEN, SIGNATURE_LEN};

fn keypair(seed: u8) -> ExpandedSigningKey<MlDsa65> {
    ExpandedSigningKey::from_seed(&[seed; 32].into())
}

fn pubkey(e: &Env, signer: &ExpandedSigningKey<MlDsa65>) -> BytesN<PUBLIC_KEY_LEN> {
    BytesN::from_array(e, &signer.verifying_key().encode().into())
}

fn sign(e: &Env, signer: &ExpandedSigningKey<MlDsa65>, payload: &BytesN<32>, context: &[u8]) -> Val {
    let signature = signer
        .sign_deterministic(payload.to_array().as_slice(), context)
        .unwrap();
    BytesN::<SIGNATURE_LEN>::from_array(e, &signature.encode().into()).into_val(e)
}

struct Setup {
    env: Env,
    account: Address,
    client: MlDsaAccountV2Client<'static>,
    token: TokenClient<'static>,
    token_addr: Address,
    signer: ExpandedSigningKey<MlDsa65>,
}

fn setup() -> Setup {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|li| li.timestamp = 10_000);
    let admin = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(admin);
    let token_addr = sac.address();
    StellarAssetClient::new(&env, &token_addr);
    let signer = keypair(1);
    let account = env.register(
        MlDsaAccountV2,
        (pubkey(&env, &signer), token_addr.clone(), 100i128, 250i128),
    );
    StellarAssetClient::new(&env, &token_addr).mint(&account, &10_000i128);
    let client = MlDsaAccountV2Client::new(&env, &account);
    let token = TokenClient::new(&env, &token_addr);
    Setup { env, account, client, token, token_addr, signer }
}

fn self_ctx(env: &Env, account: &Address, name: &str) -> Context {
    Context::Contract(ContractContext {
        contract: account.clone(),
        fn_name: Symbol::new(env, name),
        args: Vec::new(env),
    })
}

#[test]
fn constructor_rejects_bad_caps() {
    let env = Env::default();
    let signer = keypair(1);
    let usdc = Address::generate(&env);
    let pk = pubkey(&env, &signer);
    let bad_zero = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        env.register(MlDsaAccountV2, (pk.clone(), usdc.clone(), 0i128, 10i128))
    }));
    assert!(bad_zero.is_err());
    let bad_order = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        env.register(MlDsaAccountV2, (pk, usdc, 20i128, 10i128))
    }));
    assert!(bad_order.is_err());
}

#[test]
fn spend_within_caps_transfers_usdc() {
    let s = setup();
    let to = Address::generate(&s.env);
    s.client.spend(&to, &100);
    assert_eq!(s.token.balance(&to), 100);
    assert_eq!(s.client.spent_last_24h(), 100);
    assert_eq!(s.client.total_spent(), 100);
}

#[test]
fn per_call_cap_is_enforced() {
    let s = setup();
    let to = Address::generate(&s.env);
    assert!(s.client.try_spend(&to, &101).is_err());
    assert_eq!(s.token.balance(&to), 0);
    assert!(s.client.try_spend(&to, &0).is_err());
    assert!(s.client.try_spend(&to, &-5).is_err());
}

#[test]
fn daily_cap_is_rolling_24h() {
    let s = setup();
    let to = Address::generate(&s.env);
    s.client.spend(&to, &100);
    s.client.spend(&to, &100);
    // 200 spent; another 100 would exceed the 250 daily cap.
    assert!(s.client.try_spend(&to, &100).is_err());
    s.client.spend(&to, &50);
    assert_eq!(s.client.spent_last_24h(), 250);

    // Just before 24h the window still holds the earlier spends.
    s.env.ledger().with_mut(|li| li.timestamp = 10_000 + DAY_SECS - 1);
    assert_eq!(s.client.spent_last_24h(), 250);
    assert!(s.client.try_spend(&to, &1).is_err());

    // At 24h the window rolls off and spending is allowed again.
    s.env.ledger().with_mut(|li| li.timestamp = 10_000 + DAY_SECS + 3_600);
    assert_eq!(s.client.spent_last_24h(), 0);
    s.client.spend(&to, &100);
    assert_eq!(s.token.balance(&to), 350);
    assert_eq!(s.client.total_spent(), 350);
}

#[test]
fn owner_withdraw_is_not_capped() {
    let s = setup();
    let to = Address::generate(&s.env);
    s.client.owner_withdraw(&to, &5_000);
    assert_eq!(s.token.balance(&to), 5_000);
    // Withdrawals do not consume the agent spend window.
    assert_eq!(s.client.spent_last_24h(), 0);
}

#[test]
fn rotate_key_preserves_address_balance_and_history() {
    let s = setup();
    let to = Address::generate(&s.env);
    s.client.spend(&to, &40);
    let before_addr = s.account.clone();
    let old_hash = s.client.owner_pubkey_hash();

    let next = keypair(2);
    s.client.rotate_key(&pubkey(&s.env, &next));

    assert_eq!(s.client.address, before_addr);
    assert_eq!(s.client.owner(), pubkey(&s.env, &next));
    assert_ne!(s.client.owner_pubkey_hash(), old_hash);
    assert_eq!(s.client.rotation_count(), 1);
    assert_eq!(s.client.total_spent(), 40);
    assert_eq!(s.client.spent_last_24h(), 40);
    assert_eq!(s.token.balance(&s.account), 10_000 - 40);
    assert!(s.client.try_rotate_key(&pubkey(&s.env, &next)).is_err());

    // Old key no longer verifies; new key does.
    let payload = BytesN::random(&s.env);
    let ctx = vec![&s.env, self_ctx(&s.env, &s.account, "spend")];
    let bad = s.env.try_invoke_contract_check_auth::<Error>(
        &s.account,
        &payload,
        sign(&s.env, &s.signer, &payload, CONTEXT),
        &ctx,
    );
    assert!(bad.is_err());
    let good = s.env.try_invoke_contract_check_auth::<Error>(
        &s.account,
        &payload,
        sign(&s.env, &next, &payload, CONTEXT),
        &ctx,
    );
    assert_eq!(good, Ok(()));
}

#[test]
fn set_caps_updates_limits() {
    let s = setup();
    let to = Address::generate(&s.env);
    assert!(s.client.try_set_caps(&0, &10).is_err());
    s.client.set_caps(&500, &500);
    assert_eq!(s.client.per_call_cap(), 500);
    s.client.spend(&to, &500);
    assert_eq!(s.token.balance(&to), 500);
}

#[test]
fn check_auth_accepts_owner_signature_for_self_calls() {
    let s = setup();
    let payload = BytesN::random(&s.env);
    for name in ["spend", "owner_withdraw", "rotate_key", "set_caps"] {
        let ctx = vec![&s.env, self_ctx(&s.env, &s.account, name)];
        let r = s.env.try_invoke_contract_check_auth::<Error>(
            &s.account,
            &payload,
            sign(&s.env, &s.signer, &payload, CONTEXT),
            &ctx,
        );
        assert_eq!(r, Ok(()), "{name}");
    }
}

#[test]
fn check_auth_rejects_wrong_key_payload_and_context_string() {
    let s = setup();
    let payload = BytesN::random(&s.env);
    let ctx = vec![&s.env, self_ctx(&s.env, &s.account, "spend")];
    let invalid = Err(Ok(Error::from_type_and_code(
        ScErrorType::Crypto,
        ScErrorCode::InvalidInput,
    )));
    assert_eq!(
        s.env.try_invoke_contract_check_auth::<Error>(
            &s.account,
            &payload,
            sign(&s.env, &keypair(9), &payload, CONTEXT),
            &ctx,
        ),
        invalid
    );
    let other = BytesN::random(&s.env);
    assert_eq!(
        s.env.try_invoke_contract_check_auth::<Error>(
            &s.account,
            &payload,
            sign(&s.env, &s.signer, &other, CONTEXT),
            &ctx,
        ),
        invalid
    );
    assert_eq!(
        s.env.try_invoke_contract_check_auth::<Error>(
            &s.account,
            &payload,
            sign(&s.env, &s.signer, &payload, b"agentvault-mldsa-v1"),
            &ctx,
        ),
        invalid
    );
}

#[test]
fn check_auth_rejects_direct_token_authorization() {
    let s = setup();
    let payload = BytesN::random(&s.env);
    let to = Address::generate(&s.env);
    for name in ["transfer", "approve", "transfer_from", "burn"] {
        let ctx = vec![
            &s.env,
            Context::Contract(ContractContext {
                contract: s.token_addr.clone(),
                fn_name: Symbol::new(&s.env, name),
                args: vec![&s.env, s.account.into_val(&s.env), to.into_val(&s.env), 9_000i128.into_val(&s.env)],
            }),
        ];
        let r = s.env.try_invoke_contract_check_auth::<Error>(
            &s.account,
            &payload,
            sign(&s.env, &s.signer, &payload, CONTEXT),
            &ctx,
        );
        assert!(r.is_err(), "{name} must not be authorizable directly");
    }

    // A self spend bundled with a direct token transfer is also rejected.
    let mixed = vec![
        &s.env,
        self_ctx(&s.env, &s.account, "spend"),
        Context::Contract(ContractContext {
            contract: s.token_addr.clone(),
            fn_name: Symbol::new(&s.env, "transfer"),
            args: Vec::new(&s.env),
        }),
    ];
    assert!(s
        .env
        .try_invoke_contract_check_auth::<Error>(
            &s.account,
            &payload,
            sign(&s.env, &s.signer, &payload, CONTEXT),
            &mixed,
        )
        .is_err());

    // Unknown self functions and empty context lists are rejected.
    let unknown = vec![&s.env, self_ctx(&s.env, &s.account, "upgrade")];
    assert!(s
        .env
        .try_invoke_contract_check_auth::<Error>(
            &s.account,
            &payload,
            sign(&s.env, &s.signer, &payload, CONTEXT),
            &unknown,
        )
        .is_err());
    assert!(s
        .env
        .try_invoke_contract_check_auth::<Error>(
            &s.account,
            &payload,
            sign(&s.env, &s.signer, &payload, CONTEXT),
            &vec![&s.env],
        )
        .is_err());
}

#[test]
fn direct_usdc_transfer_cannot_bypass_caps_without_mocked_auth() {
    // With real auth enforcement, a direct token transfer authorized by the
    // account has no signature attached here and must fail; the account never
    // exposes a path that authorizes the token directly.
    let s = setup();
    s.env.set_auths(&[]);
    let to = Address::generate(&s.env);
    assert!(s.token.try_transfer(&s.account, &to, &9_000).is_err());
    assert!(s.client.try_spend(&to, &10).is_err());
    assert_eq!(s.token.balance(&s.account), 10_000);
}

#[test]
fn exploit_tiny_spend_spam_stays_bounded_and_self_spend_rejected() {
    let s = setup();
    let to = Address::generate(&s.env);
    // Self-spend rejected
    assert!(s.client.try_spend(&s.account, &1).is_err());
    assert!(s.client.try_owner_withdraw(&s.account, &1).is_err());
    // 50 tiny 1-unit spends stay bounded in O(24) ring buffer
    for _ in 0..50 {
        s.client.spend(&to, &1);
    }
    assert_eq!(s.client.spent_last_24h(), 50);
    assert_eq!(s.client.total_spent(), 50);
    // After 24h window rolls off cleanly
    s.env.ledger().with_mut(|li| li.timestamp = 10_000 + DAY_SECS + 3_600);
    assert_eq!(s.client.spent_last_24h(), 0);
}

