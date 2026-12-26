//! CiphDocks Soroban sealed-bid USDC auction escrow.
//!
//! Supports forward token launches (uniform clearing price, pro-rata fill) and
//! reverse agent auctions (lowest valid revealed bid wins). Bids are committed
//! with a BN254 Groth16 proof of the CiphDocks bid-validity circuit, bound to
//! `chain_id` (configured at deployment) and `contract_id` (derived from this
//! contract's address), so a proof cannot be replayed on another chain or
//! another deployment.
//!
//! Security invariants:
//! - No admin withdrawal path. Every payout is a pull credit claimed by the
//!   account that is owed it.
//! - `set_pause_new_auctions` blocks only new auctions.
//! - `clear_auction` is permissionless after the reveal deadline.
//! - `emergency_cancel` is permissionless after `cancel_after`, including when
//!   `clear_auction` is never called, so poster and bidder funds cannot be trapped.
//! - Checked arithmetic throughout (release profile enables overflow checks).
#![no_std]

extern crate alloc;

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, xdr::ToXdr, Address,
    BytesN, Env, Vec,
};

mod groth16;
mod poseidon;
mod poseidon_t7;
mod vk;

pub use groth16::Groth16Proof;

const CANCEL_GRACE: u64 = 24 * 60 * 60;
const MAX_BIDDERS: u32 = 64;
const TTL_THRESHOLD: u32 = 17_280;
const TTL_BUMP: u32 = 518_400;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    Paused = 1,
    Unauthorized = 2,
    InvalidDeadlines = 3,
    InvalidAmount = 4,
    AuctionNotFound = 5,
    BidNotFound = 6,
    WrongStatus = 7,
    CommitClosed = 8,
    RevealNotOpen = 9,
    RevealClosed = 10,
    ClearTooEarly = 11,
    CancelTooEarly = 12,
    AlreadyBid = 13,
    AlreadyRevealed = 14,
    TooManyBidders = 15,
    InvalidProof = 16,
    InvalidPublicInput = 17,
    CommitmentMismatch = 18,
    InvalidReveal = 19,
    NothingToClaim = 20,
    Overflow = 21,
    EmptyCommitment = 22,
    InvalidToken = 23,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Kind {
    ForwardLaunch,
    ReverseAgent,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Status {
    Open,
    Cleared,
    Cancelled,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Auction {
    pub id: u64,
    pub kind: Kind,
    pub creator: Address,
    pub launch_token: Option<Address>,
    pub max_budget: i128,
    pub sale_supply: i128,
    pub commit_deadline: u64,
    pub reveal_deadline: u64,
    pub cancel_after: u64,
    pub status: Status,
    pub clearing_price: i128,
    pub raised: i128,
    pub sold: i128,
    pub winner: Option<Address>,
    pub winning_bid: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Bid {
    pub bidder: Address,
    pub bidder_hash: BytesN<32>,
    pub commitment: BytesN<32>,
    pub escrowed: i128,
    pub revealed: bool,
    pub amount: i128,
    pub allocation: i128,
    pub payment: i128,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Usdc,
    ChainId,
    PauseAuthority,
    PausedNew,
    NextId,
    Auction(u64),
    Bid(u64, Address),
    Bidders(u64),
    Credit(u64, Address, Address),
}

#[contractevent]
pub struct AuctionCreated {
    #[topic]
    pub auction_id: u64,
    #[topic]
    pub creator: Address,
    pub max_budget: i128,
}

#[contractevent]
pub struct BidCommitted {
    #[topic]
    pub auction_id: u64,
    #[topic]
    pub bidder: Address,
    pub commitment: BytesN<32>,
}

#[contractevent]
pub struct AuctionCleared {
    #[topic]
    pub auction_id: u64,
    pub clearing_price: i128,
    pub winner: Option<Address>,
}

#[contractevent]
pub struct AuctionCancelled {
    #[topic]
    pub auction_id: u64,
}

#[contract]
pub struct CiphDocksAuction;

fn usdc(env: &Env) -> Address {
    env.storage().instance().get(&DataKey::Usdc).unwrap()
}

fn chain_id(env: &Env) -> u64 {
    env.storage().instance().get(&DataKey::ChainId).unwrap()
}

/// 248-bit canonical field element derived from SHA-256(XDR(address))[..31].
fn address_binding(env: &Env, addr: &Address) -> BytesN<32> {
    let xdr = addr.to_xdr(env);
    let digest: BytesN<32> = env.crypto().sha256(&xdr).into();
    let d = digest.to_array();
    let mut out = [0u8; 32];
    out[1..].copy_from_slice(&d[..31]);
    BytesN::from_array(env, &out)
}

fn contract_id(env: &Env) -> BytesN<32> {
    address_binding(env, &env.current_contract_address())
}

fn bump_instance(env: &Env) {
    env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_BUMP);
}

fn bump_persistent(env: &Env, key: &DataKey) {
    env.storage().persistent().extend_ttl(key, TTL_THRESHOLD, TTL_BUMP);
}

fn load(env: &Env, id: u64) -> Result<Auction, Error> {
    env.storage()
        .persistent()
        .get(&DataKey::Auction(id))
        .ok_or(Error::AuctionNotFound)
}

fn save(env: &Env, a: &Auction) {
    let k = DataKey::Auction(a.id);
    env.storage().persistent().set(&k, a);
    bump_persistent(env, &k);
}

fn bidders(env: &Env, id: u64) -> Vec<Address> {
    env.storage()
        .persistent()
        .get(&DataKey::Bidders(id))
        .unwrap_or(Vec::new(env))
}

fn credit_of(env: &Env, id: u64, owner: &Address, token: &Address) -> i128 {
    env.storage()
        .persistent()
        .get(&DataKey::Credit(id, owner.clone(), token.clone()))
        .unwrap_or(0)
}

fn add_credit(env: &Env, id: u64, owner: &Address, token: &Address, amount: i128) -> Result<(), Error> {
    if amount == 0 {
        return Ok(());
    }
    let c = credit_of(env, id, owner, token)
        .checked_add(amount)
        .ok_or(Error::Overflow)?;
    let k = DataKey::Credit(id, owner.clone(), token.clone());
    env.storage().persistent().set(&k, &c);
    bump_persistent(env, &k);
    Ok(())
}

fn next_id(env: &Env) -> u64 {
    let id: u64 = env.storage().instance().get(&DataKey::NextId).unwrap_or(1);
    env.storage().instance().set(&DataKey::NextId, &(id + 1));
    bump_instance(env);
    id
}

fn check_deadlines(env: &Env, commit: u64, reveal: u64) -> Result<(), Error> {
    if commit <= env.ledger().timestamp() || reveal <= commit {
        return Err(Error::InvalidDeadlines);
    }
    Ok(())
}

fn paused(env: &Env) -> bool {
    env.storage().instance().get(&DataKey::PausedNew).unwrap_or(false)
}

fn u64_amount(v: i128) -> Result<u64, Error> {
    if v < 0 || v > u64::MAX as i128 {
        return Err(Error::InvalidAmount);
    }
    Ok(v as u64)
}

#[contractimpl]
impl CiphDocksAuction {
    pub fn __constructor(env: Env, usdc: Address, chain_id: u64, pause_authority: Address) {
        env.storage().instance().set(&DataKey::Usdc, &usdc);
        env.storage().instance().set(&DataKey::ChainId, &chain_id);
        env.storage().instance().set(&DataKey::PauseAuthority, &pause_authority);
        env.storage().instance().set(&DataKey::PausedNew, &false);
        bump_instance(&env);
    }

    /// Binding value used as `contract_id` in proofs for this deployment.
    pub fn contract_binding(env: Env) -> BytesN<32> {
        contract_id(&env)
    }

    pub fn chain_binding(env: Env) -> u64 {
        chain_id(&env)
    }

    /// Binding value used as `bidder_hash` in proofs for a given bidder address.
    pub fn bidder_binding(env: Env, bidder: Address) -> BytesN<32> {
        address_binding(&env, &bidder)
    }

    /// Pause or unpause creation of new auctions only.
    pub fn set_pause_new_auctions(env: Env, paused_new: bool) -> Result<(), Error> {
        let authority: Address = env.storage().instance().get(&DataKey::PauseAuthority).unwrap();
        authority.require_auth();
        env.storage().instance().set(&DataKey::PausedNew, &paused_new);
        Ok(())
    }

    pub fn is_paused_new(env: Env) -> bool {
        paused(&env)
    }

    /// Forward launch: seller deposits sale_supply of the launch token.
    pub fn create_forward_launch(
        env: Env,
        seller: Address,
        launch_token: Address,
        sale_supply: i128,
        max_budget: i128,
        commit_deadline: u64,
        reveal_deadline: u64,
    ) -> Result<u64, Error> {
        seller.require_auth();
        if paused(&env) {
            return Err(Error::Paused);
        }
        if launch_token == usdc(&env) {
            return Err(Error::InvalidToken);
        }
        if sale_supply <= 0 || max_budget <= 0 {
            return Err(Error::InvalidAmount);
        }
        u64_amount(sale_supply)?;
        u64_amount(max_budget)?;
        check_deadlines(&env, commit_deadline, reveal_deadline)?;
        token::Client::new(&env, &launch_token).transfer(
            &seller,
            env.current_contract_address(),
            &sale_supply,
        );
        let id = next_id(&env);
        let a = Auction {
            id,
            kind: Kind::ForwardLaunch,
            creator: seller.clone(),
            launch_token: Some(launch_token),
            max_budget,
            sale_supply,
            commit_deadline,
            reveal_deadline,
            cancel_after: reveal_deadline.checked_add(CANCEL_GRACE).ok_or(Error::Overflow)?,
            status: Status::Open,
            clearing_price: 0,
            raised: 0,
            sold: 0,
            winner: None,
            winning_bid: 0,
        };
        save(&env, &a);
        env.storage().persistent().set(&DataKey::Bidders(id), &Vec::<Address>::new(&env));
        AuctionCreated { auction_id: id, creator: seller, max_budget }.publish(&env);
        Ok(id)
    }

    /// Reverse agent auction: poster escrows max_budget USDC.
    pub fn create_reverse_auction(
        env: Env,
        poster: Address,
        max_budget: i128,
        commit_deadline: u64,
        reveal_deadline: u64,
    ) -> Result<u64, Error> {
        poster.require_auth();
        if paused(&env) {
            return Err(Error::Paused);
        }
        if max_budget <= 0 {
            return Err(Error::InvalidAmount);
        }
        u64_amount(max_budget)?;
        check_deadlines(&env, commit_deadline, reveal_deadline)?;
        token::Client::new(&env, &usdc(&env)).transfer(
            &poster,
            env.current_contract_address(),
            &max_budget,
        );
        let id = next_id(&env);
        let a = Auction {
            id,
            kind: Kind::ReverseAgent,
            creator: poster.clone(),
            launch_token: None,
            max_budget,
            sale_supply: 0,
            commit_deadline,
            reveal_deadline,
            cancel_after: reveal_deadline.checked_add(CANCEL_GRACE).ok_or(Error::Overflow)?,
            status: Status::Open,
            clearing_price: 0,
            raised: 0,
            sold: 0,
            winner: None,
            winning_bid: 0,
        };
        save(&env, &a);
        env.storage().persistent().set(&DataKey::Bidders(id), &Vec::<Address>::new(&env));
        AuctionCreated { auction_id: id, creator: poster, max_budget }.publish(&env);
        Ok(id)
    }

    /// Commit a sealed bid with its Groth16 proof.
    /// Forward bidders escrow max_budget USDC; reverse bidders escrow nothing.
    pub fn commit_bid(
        env: Env,
        auction_id: u64,
        bidder: Address,
        commitment: BytesN<32>,
        proof: Groth16Proof,
    ) -> Result<(), Error> {
        bidder.require_auth();
        let a = load(&env, auction_id)?;
        if a.status != Status::Open {
            return Err(Error::WrongStatus);
        }
        if env.ledger().timestamp() >= a.commit_deadline {
            return Err(Error::CommitClosed);
        }
        let key = DataKey::Bid(auction_id, bidder.clone());
        if env.storage().persistent().has(&key) {
            return Err(Error::AlreadyBid);
        }
        let mut list = bidders(&env, auction_id);
        if list.len() >= MAX_BIDDERS {
            return Err(Error::TooManyBidders);
        }
        if commitment.to_array() == [0u8; 32] {
            return Err(Error::EmptyCommitment);
        }
        let bidder_hash = address_binding(&env, &bidder);
        groth16::canonical_fr(&commitment)?;
        groth16::canonical_fr(&bidder_hash)?;

        let mut inputs = Vec::new(&env);
        inputs.push_back(commitment.clone());
        inputs.push_back(groth16::fr_from_u64(&env, chain_id(&env)));
        inputs.push_back(contract_id(&env));
        inputs.push_back(groth16::fr_from_u64(&env, auction_id));
        inputs.push_back(groth16::fr_from_u64(&env, u64_amount(a.max_budget)?));
        inputs.push_back(bidder_hash.clone());
        groth16::verify_groth16(&env, &proof, &inputs)?;

        let escrowed = if a.kind == Kind::ForwardLaunch {
            token::Client::new(&env, &usdc(&env)).transfer(
                &bidder,
                env.current_contract_address(),
                &a.max_budget,
            );
            a.max_budget
        } else {
            0
        };
        env.storage().persistent().set(
            &key,
            &Bid {
                bidder: bidder.clone(),
                bidder_hash,
                commitment: commitment.clone(),
                escrowed,
                revealed: false,
                amount: 0,
                allocation: 0,
                payment: 0,
            },
        );
        bump_persistent(&env, &key);
        list.push_back(bidder.clone());
        let bk = DataKey::Bidders(auction_id);
        env.storage().persistent().set(&bk, &list);
        bump_persistent(&env, &bk);
        BidCommitted { auction_id, bidder, commitment }.publish(&env);
        Ok(())
    }

    /// Reveal: recompute Poseidon(chain_id, contract_id, auction_id, bidder_hash, amount, salt).
    pub fn reveal_bid(
        env: Env,
        auction_id: u64,
        bidder: Address,
        amount: i128,
        salt: BytesN<32>,
    ) -> Result<(), Error> {
        bidder.require_auth();
        let a = load(&env, auction_id)?;
        if a.status != Status::Open {
            return Err(Error::WrongStatus);
        }
        let now = env.ledger().timestamp();
        if now < a.commit_deadline {
            return Err(Error::RevealNotOpen);
        }
        if now >= a.reveal_deadline {
            return Err(Error::RevealClosed);
        }
        if amount <= 0 || amount > a.max_budget {
            return Err(Error::InvalidReveal);
        }
        let key = DataKey::Bid(auction_id, bidder.clone());
        let mut bid: Bid = env.storage().persistent().get(&key).ok_or(Error::BidNotFound)?;
        if bid.revealed {
            return Err(Error::AlreadyRevealed);
        }
        let expected = poseidon::poseidon6(
            &env,
            &[
                groth16::fr_from_u64(&env, chain_id(&env)),
                contract_id(&env),
                groth16::fr_from_u64(&env, auction_id),
                bid.bidder_hash.clone(),
                groth16::fr_from_u64(&env, u64_amount(amount)?),
                salt,
            ],
        )
        .ok_or(Error::InvalidPublicInput)?;
        if expected != bid.commitment {
            return Err(Error::CommitmentMismatch);
        }
        bid.revealed = true;
        bid.amount = amount;
        env.storage().persistent().set(&key, &bid);
        Ok(())
    }

    /// Permissionless clearing after the reveal deadline.
    pub fn clear_auction(env: Env, auction_id: u64) -> Result<(), Error> {
        let mut a = load(&env, auction_id)?;
        if a.status != Status::Open {
            return Err(Error::WrongStatus);
        }
        if env.ledger().timestamp() < a.reveal_deadline {
            return Err(Error::ClearTooEarly);
        }
        match a.kind {
            Kind::ForwardLaunch => clear_forward(&env, &mut a)?,
            Kind::ReverseAgent => clear_reverse(&env, &mut a)?,
        }
        Ok(())
    }

    /// Permissionless timeout cancel. Refunds all escrow as pull credits.
    pub fn emergency_cancel(env: Env, auction_id: u64) -> Result<(), Error> {
        let mut a = load(&env, auction_id)?;
        if a.status != Status::Open {
            return Err(Error::WrongStatus);
        }
        if env.ledger().timestamp() < a.cancel_after {
            return Err(Error::CancelTooEarly);
        }
        let usdc = usdc(&env);
        match a.kind {
            Kind::ForwardLaunch => {
                for bidder in bidders(&env, auction_id).iter() {
                    let bid: Bid = env
                        .storage()
                        .persistent()
                        .get(&DataKey::Bid(auction_id, bidder.clone()))
                        .unwrap();
                    add_credit(&env, auction_id, &bidder, &usdc, bid.escrowed)?;
                }
                let launch = a.launch_token.clone().unwrap();
                add_credit(&env, auction_id, &a.creator, &launch, a.sale_supply)?;
            }
            Kind::ReverseAgent => {
                add_credit(&env, auction_id, &a.creator, &usdc, a.max_budget)?;
            }
        }
        a.status = Status::Cancelled;
        save(&env, &a);
        AuctionCancelled { auction_id }.publish(&env);
        Ok(())
    }

    /// Withdraw-always pull claim.
    pub fn claim(env: Env, auction_id: u64, owner: Address, token_addr: Address) -> Result<i128, Error> {
        owner.require_auth();
        let c = credit_of(&env, auction_id, &owner, &token_addr);
        if c <= 0 {
            return Err(Error::NothingToClaim);
        }
        env.storage()
            .persistent()
            .set(&DataKey::Credit(auction_id, owner.clone(), token_addr.clone()), &0i128);
        token::Client::new(&env, &token_addr).transfer(&env.current_contract_address(), &owner, &c);
        Ok(c)
    }

    pub fn claimable(env: Env, auction_id: u64, owner: Address, token_addr: Address) -> i128 {
        credit_of(&env, auction_id, &owner, &token_addr)
    }

    pub fn get_auction(env: Env, auction_id: u64) -> Result<Auction, Error> {
        load(&env, auction_id)
    }

    pub fn get_bid(env: Env, auction_id: u64, bidder: Address) -> Result<Bid, Error> {
        env.storage()
            .persistent()
            .get(&DataKey::Bid(auction_id, bidder))
            .ok_or(Error::BidNotFound)
    }
}

fn load_bid(env: &Env, id: u64, bidder: &Address) -> Bid {
    env.storage()
        .persistent()
        .get(&DataKey::Bid(id, bidder.clone()))
        .unwrap()
}

fn clear_forward(env: &Env, a: &mut Auction) -> Result<(), Error> {
    let usdc = usdc(env);
    let launch = a.launch_token.clone().unwrap();
    let list = bidders(env, a.id);

    // Revealed bids: (bidder, price, demand)
    let mut rb: alloc::vec::Vec<(Address, i128, i128)> = alloc::vec::Vec::new();
    for bidder in list.iter() {
        let b = load_bid(env, a.id, &bidder);
        if b.revealed {
            rb.push((bidder, b.amount, b.escrowed / b.amount));
        }
    }
    rb.sort_by(|x, y| y.1.cmp(&x.1).then(x.0.cmp(&y.0)));

    let mut total_demand: i128 = 0;
    for r in rb.iter() {
        total_demand = total_demand.checked_add(r.2).ok_or(Error::Overflow)?;
    }

    let supply = a.sale_supply;
    let mut clearing: i128 = 0;
    let mut allocs: alloc::vec::Vec<(Address, i128)> = alloc::vec::Vec::new();
    if total_demand > 0 && total_demand <= supply {
        clearing = rb.last().map(|r| r.1).unwrap_or(0);
        for r in rb.iter() {
            allocs.push((r.0.clone(), r.2));
        }
    } else if total_demand > supply {
        let mut cum: i128 = 0;
        for r in rb.iter() {
            cum = cum.checked_add(r.2).ok_or(Error::Overflow)?;
            if cum >= supply {
                clearing = r.1;
                break;
            }
        }
        let mut above: i128 = 0;
        let mut at: i128 = 0;
        for r in rb.iter() {
            if r.1 > clearing {
                above = above.checked_add(r.2).ok_or(Error::Overflow)?;
            } else if r.1 == clearing {
                at = at.checked_add(r.2).ok_or(Error::Overflow)?;
            }
        }
        let remaining = supply.checked_sub(above).ok_or(Error::Overflow)?;
        for r in rb.iter() {
            let tokens = if r.1 > clearing {
                r.2
            } else if r.1 == clearing {
                remaining.checked_mul(r.2).ok_or(Error::Overflow)? / at
            } else {
                0
            };
            allocs.push((r.0.clone(), tokens));
        }
    }

    let mut sold: i128 = 0;
    let mut raised: i128 = 0;
    for bidder in list.iter() {
        let mut b = load_bid(env, a.id, &bidder);
        let tokens = allocs
            .iter()
            .find(|(addr, _)| *addr == bidder)
            .map(|(_, t)| *t)
            .unwrap_or(0);
        let pay = tokens.checked_mul(clearing).ok_or(Error::Overflow)?;
        if pay > b.escrowed {
            return Err(Error::Overflow);
        }
        b.allocation = tokens;
        b.payment = pay;
        env.storage().persistent().set(&DataKey::Bid(a.id, bidder.clone()), &b);
        add_credit(env, a.id, &bidder, &launch, tokens)?;
        add_credit(env, a.id, &bidder, &usdc, b.escrowed - pay)?;
        sold = sold.checked_add(tokens).ok_or(Error::Overflow)?;
        raised = raised.checked_add(pay).ok_or(Error::Overflow)?;
    }
    add_credit(env, a.id, &a.creator, &usdc, raised)?;
    add_credit(env, a.id, &a.creator, &launch, supply.checked_sub(sold).ok_or(Error::Overflow)?)?;

    a.status = Status::Cleared;
    a.clearing_price = clearing;
    a.raised = raised;
    a.sold = sold;
    save(env, a);
    AuctionCleared { auction_id: a.id, clearing_price: clearing, winner: None }.publish(env);
    Ok(())
}

fn clear_reverse(env: &Env, a: &mut Auction) -> Result<(), Error> {
    let usdc = usdc(env);
    let mut winner: Option<(Address, i128)> = None;
    for bidder in bidders(env, a.id).iter() {
        let b = load_bid(env, a.id, &bidder);
        if !b.revealed {
            continue;
        }
        let better = match &winner {
            None => true,
            Some((w, amt)) => b.amount < *amt || (b.amount == *amt && bidder < *w),
        };
        if better {
            winner = Some((bidder, b.amount));
        }
    }
    match winner {
        Some((w, amt)) => {
            add_credit(env, a.id, &w, &usdc, amt)?;
            add_credit(env, a.id, &a.creator, &usdc, a.max_budget.checked_sub(amt).ok_or(Error::Overflow)?)?;
            a.status = Status::Cleared;
            a.winner = Some(w.clone());
            a.winning_bid = amt;
            save(env, a);
            AuctionCleared { auction_id: a.id, clearing_price: amt, winner: Some(w) }.publish(env);
        }
        None => {
            add_credit(env, a.id, &a.creator, &usdc, a.max_budget)?;
            a.status = Status::Cancelled;
            save(env, a);
            AuctionCancelled { auction_id: a.id }.publish(env);
        }
    }
    Ok(())
}

#[cfg(test)]
extern crate std;

#[cfg(test)]
mod test;
