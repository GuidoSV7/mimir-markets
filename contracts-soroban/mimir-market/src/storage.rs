//! Storage keys and typed accessors.
//!
//! Globals live in instance storage (small, always loaded with the contract).
//! Per-claim and per-address rows live in persistent storage.

use soroban_sdk::{contracttype, Address, Env, Vec};

use crate::types::{
    Challenger, ChallengerPage, Claim, ClaimHistoryHead, ClaimTransition, Error, FeePolicy,
    FeeRecipientClass, PendingFeePolicy, PendingOracle,
    RematchStatus, Verdict,
};

/// Maximum number of addresses accepted by [`get_withdrawable_batch`].
///
/// Keeps the ledger-entry footprint of a single read bounded.
pub const MAX_BATCH_SIZE: u32 = 50;

/// Number of claim ids packed into a single per-creator index page.
///
/// Keeps each persistent entry small while amortising the per-entry overhead.
pub const CREATOR_PAGE_SIZE: u32 = 100;

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    /// One-time initialisation guard.
    Init,
    Owner,
    Oracle,
    Usdc,
    Policy,
    Pending,
    /// Active fee-policy revision when the current pending policy was queued.
    /// Kept separate from `PendingFeePolicy` so adding this guard does not
    /// change the serialized shape of an already queued policy.
    PendingPolicyBaseRevision,
    /// Queued oracle rotation (separate from fee-policy Pending).
    PendingOracle,
    ClaimCount,
    TotalResolved,
    FeesAccrued,
    FeesClaimed,
    /// Cumulative platform fees accrued.
    PlatformFeesAccrued,
    /// Cumulative platform fees claimed.
    PlatformFeesClaimed,
    /// Cumulative agent owner fees accrued.
    AgentOwnerFeesAccrued,
    /// Cumulative agent owner fees claimed.
    AgentOwnerFeesClaimed,
    /// Total current withdrawable balance across all accounts.
    TotalWithdrawable,
    Claim(u64),
    Challengers(u64),
    /// Versioned verdict written at resolution. Absent on claims resolved
    /// before verdicts were versioned; readers fall back to `Claim.winner_side`
    /// for those.
    Verdict(u64),
    /// Pull-payment fallback for failed payout pushes.
    Withdrawable(Address),
    /// Lifetime fees already pulled by one recipient (monotonic).
    ClaimedFees(Address),
    /// Accrued platform fees per recipient.
    AccruedPlatform(Address),
    /// Accrued agent owner fees per recipient.
    AccruedAgentOwner(Address),
    /// Accrued, unclaimed fees. Always pulled, never pushed.
    Accrued(Address),
    /// Rematch parent link validation cache: (parent_id, child_id) -> RematchStatus
    RematchParent(u64, u64),
    /// Per-creator claim index page: (creator, page_index) -> Vec<u64> of claim ids.
    CreatorClaims(Address, u32),
    /// Per-creator total claim count, used to derive the page layout.
    CreatorClaimCount(Address),
    /// Per-claim history head (#781): latest seq + genesis flag.
    ClaimHistoryHead(u64),
    /// One recorded claim transition (#781), keyed by (claim_id, seq).
    ClaimHistoryEntry(u64, u32),
}

/// Persistent entries are bumped to roughly 30 days of ledgers on touch so an
/// open market cannot be archived out from under its participants.
const BUMP_THRESHOLD: u32 = 120_960;
const BUMP_EXTEND: u32 = 518_400;

// ── Globals ──────────────────────────────────────────────────────────────────

pub fn is_initialized(env: &Env) -> bool {
    env.storage().instance().has(&DataKey::Init)
}

pub fn mark_initialized(env: &Env) {
    env.storage().instance().set(&DataKey::Init, &true);
}

pub fn owner(env: &Env) -> Result<Address, Error> {
    env.storage()
        .instance()
        .get(&DataKey::Owner)
        .ok_or(Error::NotInitialized)
}

pub fn set_owner(env: &Env, who: &Address) {
    env.storage().instance().set(&DataKey::Owner, who);
}

pub fn oracle(env: &Env) -> Result<Address, Error> {
    env.storage()
        .instance()
        .get(&DataKey::Oracle)
        .ok_or(Error::NotInitialized)
}

pub fn set_oracle(env: &Env, who: &Address) {
    env.storage().instance().set(&DataKey::Oracle, who);
}

pub fn usdc(env: &Env) -> Result<Address, Error> {
    env.storage()
        .instance()
        .get(&DataKey::Usdc)
        .ok_or(Error::NotInitialized)
}

pub fn set_usdc(env: &Env, who: &Address) {
    env.storage().instance().set(&DataKey::Usdc, who);
}

pub fn fee_policy(env: &Env) -> Result<FeePolicy, Error> {
    env.storage()
        .instance()
        .get(&DataKey::Policy)
        .ok_or(Error::NotInitialized)
}

pub fn set_fee_policy(env: &Env, policy: &FeePolicy) {
    env.storage().instance().set(&DataKey::Policy, policy);
}

pub fn fee_policy_revision(env: &Env) -> Result<u64, Error> {
    Ok(fee_policy(env)?.revision)
}

pub fn pending_fee_policy(env: &Env) -> Option<PendingFeePolicy> {
    env.storage().instance().get(&DataKey::Pending)
}

pub fn set_pending_fee_policy(env: &Env, pending: &PendingFeePolicy) {
    env.storage().instance().set(&DataKey::Pending, pending);
}

pub fn pending_fee_policy_base_revision(env: &Env) -> Option<u64> {
    env.storage()
        .instance()
        .get(&DataKey::PendingPolicyBaseRevision)
}

pub fn set_pending_fee_policy_base_revision(env: &Env, revision: u64) {
    env.storage()
        .instance()
        .set(&DataKey::PendingPolicyBaseRevision, &revision);
}

pub fn clear_pending_fee_policy(env: &Env) {
    env.storage().instance().remove(&DataKey::Pending);
    env.storage()
        .instance()
        .remove(&DataKey::PendingPolicyBaseRevision);
}

pub fn pending_oracle(env: &Env) -> Option<PendingOracle> {
    env.storage().instance().get(&DataKey::PendingOracle)
}

pub fn set_pending_oracle(env: &Env, pending: &PendingOracle) {
    env.storage().instance().set(&DataKey::PendingOracle, pending);
}

pub fn clear_pending_oracle(env: &Env) {
    env.storage().instance().remove(&DataKey::PendingOracle);
}

fn counter(env: &Env, key: DataKey) -> u64 {
    env.storage().instance().get(&key).unwrap_or(0)
}

fn set_counter(env: &Env, key: DataKey, value: u64) {
    env.storage().instance().set(&key, &value);
}

pub fn claim_count(env: &Env) -> u64 {
    counter(env, DataKey::ClaimCount)
}

pub fn set_claim_count(env: &Env, value: u64) {
    set_counter(env, DataKey::ClaimCount, value);
}

pub fn total_resolved(env: &Env) -> u64 {
    counter(env, DataKey::TotalResolved)
}

pub fn bump_total_resolved(env: &Env) {
    let next = total_resolved(env) + 1;
    set_counter(env, DataKey::TotalResolved, next);
}

fn amount(env: &Env, key: DataKey) -> i128 {
    env.storage().instance().get(&key).unwrap_or(0)
}

pub fn lifetime_fees_accrued(env: &Env) -> i128 {
    amount(env, DataKey::FeesAccrued)
}

pub fn add_lifetime_fees_accrued(env: &Env, delta: i128) {
    let next = lifetime_fees_accrued(env) + delta;
    env.storage().instance().set(&DataKey::FeesAccrued, &next);
}

pub fn lifetime_fees_claimed(env: &Env) -> i128 {
    amount(env, DataKey::FeesClaimed)
}

pub fn add_lifetime_fees_claimed(env: &Env, delta: i128) {
    let next = lifetime_fees_claimed(env) + delta;
    env.storage().instance().set(&DataKey::FeesClaimed, &next);
}

pub fn platform_fees_accrued(env: &Env) -> i128 {
    amount(env, DataKey::PlatformFeesAccrued)
}

pub fn add_platform_fees_accrued(env: &Env, delta: i128) {
    let next = platform_fees_accrued(env) + delta;
    env.storage().instance().set(&DataKey::PlatformFeesAccrued, &next);
}

pub fn platform_fees_claimed(env: &Env) -> i128 {
    amount(env, DataKey::PlatformFeesClaimed)
}

pub fn add_platform_fees_claimed(env: &Env, delta: i128) {
    let next = platform_fees_claimed(env) + delta;
    env.storage().instance().set(&DataKey::PlatformFeesClaimed, &next);
}

pub fn agent_owner_fees_accrued(env: &Env) -> i128 {
    amount(env, DataKey::AgentOwnerFeesAccrued)
}

pub fn add_agent_owner_fees_accrued(env: &Env, delta: i128) {
    let next = agent_owner_fees_accrued(env) + delta;
    env.storage().instance().set(&DataKey::AgentOwnerFeesAccrued, &next);
}

pub fn agent_owner_fees_claimed(env: &Env) -> i128 {
    amount(env, DataKey::AgentOwnerFeesClaimed)
}

pub fn add_agent_owner_fees_claimed(env: &Env, delta: i128) {
    let next = agent_owner_fees_claimed(env) + delta;
    env.storage().instance().set(&DataKey::AgentOwnerFeesClaimed, &next);
}

pub fn total_withdrawable(env: &Env) -> i128 {
    amount(env, DataKey::TotalWithdrawable)
}

pub fn add_total_withdrawable(env: &Env, delta: i128) {
    let next = total_withdrawable(env) + delta;
    env.storage().instance().set(&DataKey::TotalWithdrawable, &next);
}

pub fn sub_total_withdrawable(env: &Env, delta: i128) {
    let next = (total_withdrawable(env) - delta).max(0);
    env.storage().instance().set(&DataKey::TotalWithdrawable, &next);
}

// ── Claims ───────────────────────────────────────────────────────────────────

pub fn get_claim(env: &Env, id: u64) -> Result<Claim, Error> {
    let key = DataKey::Claim(id);
    let claim: Claim = env
        .storage()
        .persistent()
        .get(&key)
        .ok_or(Error::ClaimNotFound)?;
    env.storage()
        .persistent()
        .extend_ttl(&key, BUMP_THRESHOLD, BUMP_EXTEND);
    Ok(claim)
}

/// Return `Some(claim)` if the entry exists, `None` if it does not.
///
/// Unlike [`get_claim`], a miss does NOT bump the TTL (there is nothing to
/// extend) and does NOT return an error, so it is the right primitive for
/// batch reads where a missing id is a normal, non-fatal answer.
///
/// A present entry still receives its usual TTL extension so an open market
/// cannot expire while a batch is being constructed.
pub fn get_claim_opt(env: &Env, id: u64) -> Option<Claim> {
    let key = DataKey::Claim(id);
    match env.storage().persistent().get::<_, Claim>(&key) {
        Some(claim) => {
            env.storage()
                .persistent()
                .extend_ttl(&key, BUMP_THRESHOLD, BUMP_EXTEND);
            Some(claim)
        }
        None => None,
    }
}

pub fn has_claim(env: &Env, id: u64) -> bool {
    env.storage().persistent().has(&DataKey::Claim(id))
}

pub fn set_claim(env: &Env, id: u64, claim: &Claim) {
    let key = DataKey::Claim(id);
    env.storage().persistent().set(&key, claim);
    env.storage()
        .persistent()
        .extend_ttl(&key, BUMP_THRESHOLD, BUMP_EXTEND);
}

pub fn challengers(env: &Env, id: u64) -> Vec<Challenger> {
    let key = DataKey::Challengers(id);
    match env.storage().persistent().get::<_, Vec<Challenger>>(&key) {
        Some(list) => {
            env.storage()
                .persistent()
                .extend_ttl(&key, BUMP_THRESHOLD, BUMP_EXTEND);
            list
        }
        None => Vec::new(env),
    }
}

/// Return a page of the challenger roster starting at `offset`, up to `limit`
/// entries. `limit = 0` is treated as "return all remaining entries from
/// `offset`". Callers should use a non-zero limit in production to bound
/// ledger-entry footprint.
///
/// Never panics: if `offset` is beyond the end of the roster the returned
/// `items` slice is empty and `total` carries the actual roster length.
pub fn challengers_page(env: &Env, id: u64, offset: u32, limit: u32) -> ChallengerPage {
    let list = challengers(env, id);
    let total = list.len();
    let start = offset.min(total);
    let remaining = total - start;
    let take = if limit == 0 {
        remaining
    } else {
        limit.min(remaining)
    };

    let mut items = Vec::new(env);
    for i in start..start + take {
        items.push_back(list.get(i).unwrap());
    }

    ChallengerPage {
        items,
        offset: start,
        total,
    }
}

pub fn set_challengers(env: &Env, id: u64, list: &Vec<Challenger>) {
    let key = DataKey::Challengers(id);
    env.storage().persistent().set(&key, list);
    env.storage()
        .persistent()
        .extend_ttl(&key, BUMP_THRESHOLD, BUMP_EXTEND);
}

// ── Per-creator claim index ──────────────────────────────────────────────────

/// Total number of claims ever created by `creator`.
///
/// This is the authoritative length of the creator's index; pages are derived
/// from it on read, so a partially-written tail page is never observed.
pub fn creator_claim_count(env: &Env, creator: &Address) -> u64 {
    let key = DataKey::CreatorClaimCount(creator.clone());
    match env.storage().persistent().get::<_, u64>(&key) {
        Some(count) => {
            env.storage()
                .persistent()
                .extend_ttl(&key, BUMP_THRESHOLD, BUMP_EXTEND);
            count
        }
        None => 0,
    }
}

fn creator_page(env: &Env, creator: &Address, page: u32) -> Vec<u64> {
    let key = DataKey::CreatorClaims(creator.clone(), page);
    match env.storage().persistent().get::<_, Vec<u64>>(&key) {
        Some(list) => {
            env.storage()
                .persistent()
                .extend_ttl(&key, BUMP_THRESHOLD, BUMP_EXTEND);
            list
        }
        None => Vec::new(env),
    }
}

fn set_creator_page(env: &Env, creator: &Address, page: u32, list: &Vec<u64>) {
    let key = DataKey::CreatorClaims(creator.clone(), page);
    env.storage().persistent().set(&key, list);
    env.storage()
        .persistent()
        .extend_ttl(&key, BUMP_THRESHOLD, BUMP_EXTEND);
}

/// Append `id` to the creator's index, writing at most one page entry.
///
/// The page is only rewritten when the current tail page is full and a new
/// page must be started; otherwise the existing tail page is read, extended,
/// and written back, so `create_claim` grows its footprint by at most one
/// persistent entry.
pub fn append_creator_claim(env: &Env, creator: &Address, id: u64) {
    let count = creator_claim_count(env, creator);
    let page = (count / CREATOR_PAGE_SIZE as u64) as u32;
    let mut list = creator_page(env, creator, page);
    list.push_back(id);
    set_creator_page(env, creator, page, &list);

    let count_key = DataKey::CreatorClaimCount(creator.clone());
    env.storage().persistent().set(&count_key, &(count + 1));
    env.storage()
        .persistent()
        .extend_ttl(&count_key, BUMP_THRESHOLD, BUMP_EXTEND);
}

/// Return a page of claim ids created by `creator`, starting at `offset`, up to
/// `limit` entries, along with the creator's total claim count.
///
/// `limit = 0` is treated as "return all remaining entries from `offset`".
/// Never panics: an `offset` beyond the end yields an empty slice and the
/// actual total.
pub fn get_creator_claims(
    env: &Env,
    creator: &Address,
    offset: u32,
    limit: u32,
) -> (Vec<u64>, u64) {
    let total = creator_claim_count(env, creator);
    let start = (offset as u64).min(total);
    let remaining = total - start;
    let take = if limit == 0 {
        remaining
    } else {
        (limit as u64).min(remaining)
    };

    let mut out = Vec::new(env);
    let mut cursor = start;
    let end = start + take;
    while cursor < end {
        let page = (cursor / CREATOR_PAGE_SIZE as u64) as u32;
        let page_start = (page as u64) * CREATOR_PAGE_SIZE as u64;
        let list = creator_page(env, creator, page);
        let local = (cursor - page_start) as u32;
        let page_len = list.len();
        let mut i = local;
        while i < page_len && cursor < end {
            out.push_back(list.get(i).unwrap());
            i += 1;
            cursor += 1;
        }
        if i >= page_len {
            // Guard against a short/missing page: advance to the next page
            // boundary so the loop always terminates.
            cursor = page_start + CREATOR_PAGE_SIZE as u64;
        }
    }

    (out, total)
}

pub fn creator_claims_page(
    env: &Env,
    creator: &Address,
    offset: u32,
    limit: u32,
) -> (Vec<u64>, u32) {
    let (ids, total) = get_creator_claims(env, creator, offset, limit);
    (ids, total as u32)
}

// ── Versioned verdicts ───────────────────────────────────────────────────────

/// The versioned verdict stored for a resolved claim, if one was written.
///
/// `None` is the pre-versioning case: the claim was resolved by a contract
/// build that stored only `Claim.winner_side`. Callers must fall back to that
/// field rather than treating the claim as unresolved.
pub fn verdict(env: &Env, id: u64) -> Option<Verdict> {
    let key = DataKey::Verdict(id);
    let stored: Option<Verdict> = env.storage().persistent().get(&key);
    if stored.is_some() {
        env.storage()
            .persistent()
            .extend_ttl(&key, BUMP_THRESHOLD, BUMP_EXTEND);
    }
    stored
}

pub fn set_verdict(env: &Env, id: u64, verdict: &Verdict) {
    let key = DataKey::Verdict(id);
    env.storage().persistent().set(&key, verdict);
    env.storage()
        .persistent()
        .extend_ttl(&key, BUMP_THRESHOLD, BUMP_EXTEND);
}

// ── Per-address rows ─────────────────────────────────────────────────────────

fn address_i128(env: &Env, key: DataKey) -> i128 {
    env.storage().persistent().get(&key).unwrap_or(0)
}

fn set_address_i128(env: &Env, key: DataKey, value: i128) {
    if value == 0 {
        env.storage().persistent().remove(&key);
        return;
    }
    env.storage().persistent().set(&key, &value);
    env.storage()
        .persistent()
        .extend_ttl(&key, BUMP_THRESHOLD, BUMP_EXTEND);
}

pub fn withdrawable(env: &Env, who: &Address) -> i128 {
    address_i128(env, DataKey::Withdrawable(who.clone()))
}

pub fn add_withdrawable(env: &Env, who: &Address, delta: i128) {
    let key = DataKey::Withdrawable(who.clone());
    let next = address_i128(env, key.clone()) + delta;
    set_address_i128(env, key, next);
    add_total_withdrawable(env, delta);
}

pub fn clear_withdrawable(env: &Env, who: &Address) {
    let current = withdrawable(env, who);
    if current > 0 {
        set_address_i128(env, DataKey::Withdrawable(who.clone()), 0);
        sub_total_withdrawable(env, current);
    }
}

/// Batched read of withdrawable balances keyed by an address list.
///
/// Returns one entry per input address, in the same order as `addrs`.
/// Addresses with no parked balance (or never seen) return `0`.
///
/// Rejects inputs longer than [`MAX_BATCH_SIZE`] with [`Error::BatchTooLarge`]
/// *before* touching storage, so an over-sized call costs no ledger reads.
///
/// Sits next to `get_claims_batch` as the operator-facing batch primitive for
/// finding parked payouts without replaying `WithdrawalPending` events.
pub fn get_withdrawable_batch(env: &Env, addrs: Vec<Address>) -> Result<Vec<i128>, Error> {
    if addrs.len() > MAX_BATCH_SIZE {
        return Err(Error::BatchTooLarge);
    }

    let mut out = Vec::new(env);
    for who in addrs.iter() {
        out.push_back(withdrawable(env, &who));
    }
    Ok(out)
}

pub fn accrued_fees(env: &Env, who: &Address) -> i128 {
    address_i128(env, DataKey::Accrued(who.clone()))
}

pub fn add_accrued_fees(env: &Env, who: &Address, delta: i128) {
    let key = DataKey::Accrued(who.clone());
    let next = address_i128(env, key.clone()) + delta;
    set_address_i128(env, key, next);
}

pub fn clear_accrued_fees(env: &Env, who: &Address) {
    set_address_i128(env, DataKey::Accrued(who.clone()), 0);
}

/// Lifetime fees credited to `who`. Same value as [`accrued_fees`], named for
/// the fee-ledger readers that report accrued/claimed/outstanding together.
pub fn get_accrued_fees(env: &Env, who: &Address) -> i128 {
    accrued_fees(env, who)
}

/// Lifetime fees `who` has already pulled.
pub fn get_claimed_fees(env: &Env, who: &Address) -> i128 {
    address_i128(env, DataKey::ClaimedFees(who.clone()))
}

pub fn add_claimed_fees(env: &Env, who: &Address, delta: i128) {
    let key = DataKey::ClaimedFees(who.clone());
    let next = address_i128(env, key.clone()) + delta;
    set_address_i128(env, key, next);
}

pub fn accrued_class_fees(env: &Env, who: &Address, class: FeeRecipientClass) -> i128 {
    match class {
        FeeRecipientClass::Platform => address_i128(env, DataKey::AccruedPlatform(who.clone())),
        FeeRecipientClass::AgentOwner => address_i128(env, DataKey::AccruedAgentOwner(who.clone())),
    }
}

pub fn add_accrued_class_fees(env: &Env, who: &Address, class: FeeRecipientClass, delta: i128) {
    match class {
        FeeRecipientClass::Platform => {
            let key = DataKey::AccruedPlatform(who.clone());
            let next = address_i128(env, key.clone()) + delta;
            set_address_i128(env, key, next);
        }
        FeeRecipientClass::AgentOwner => {
            let key = DataKey::AccruedAgentOwner(who.clone());
            let next = address_i128(env, key.clone()) + delta;
            set_address_i128(env, key, next);
        }
    }
}

pub fn clear_accrued_class_fees(env: &Env, who: &Address) -> (i128, i128) {
    let plat_key = DataKey::AccruedPlatform(who.clone());
    let owner_key = DataKey::AccruedAgentOwner(who.clone());
    let plat_amt = address_i128(env, plat_key.clone());
    let owner_amt = address_i128(env, owner_key.clone());
    if plat_amt > 0 {
        set_address_i128(env, plat_key, 0);
    }
    if owner_amt > 0 {
        set_address_i128(env, owner_key, 0);
    }
    (plat_amt, owner_amt)
}

// ── Rematch Parent Link Validation ───────────────────────────────────────────

pub fn get_rematch_parent_status(
    env: &Env,
    parent_id: u64,
    child_id: u64,
) -> Option<RematchStatus> {
    let key = DataKey::RematchParent(parent_id, child_id);
    env.storage().persistent().get(&key)
}

pub fn set_rematch_parent_status(
    env: &Env,
    parent_id: u64,
    child_id: u64,
    status: &RematchStatus,
) {
    let key = DataKey::RematchParent(parent_id, child_id);
    env.storage().persistent().set(&key, status);
    env.storage()
        .persistent()
        .extend_ttl(&key, BUMP_THRESHOLD, BUMP_EXTEND);
}

pub fn clear_rematch_parent_status(env: &Env, parent_id: u64, child_id: u64) {
    let key = DataKey::RematchParent(parent_id, child_id);
    env.storage().persistent().remove(&key);
}

pub fn claim_history_head(env: &Env, id: u64) -> Option<ClaimHistoryHead> {
    let key = DataKey::ClaimHistoryHead(id);
    let head: Option<ClaimHistoryHead> = env.storage().persistent().get(&key);
    if head.is_some() {
        env.storage()
            .persistent()
            .extend_ttl(&key, BUMP_THRESHOLD, BUMP_EXTEND);
    }
    head
}

pub fn set_claim_history_head(env: &Env, id: u64, head: &ClaimHistoryHead) {
    let key = DataKey::ClaimHistoryHead(id);
    env.storage().persistent().set(&key, head);
    env.storage()
        .persistent()
        .extend_ttl(&key, BUMP_THRESHOLD, BUMP_EXTEND);
}

/// One recorded transition, or `None` when the entry is absent (never written,
/// or archived after its TTL lapsed). A present entry gets the usual TTL bump.
pub fn claim_history_entry(env: &Env, id: u64, seq: u32) -> Option<ClaimTransition> {
    let key = DataKey::ClaimHistoryEntry(id, seq);
    let entry: Option<ClaimTransition> = env.storage().persistent().get(&key);
    if entry.is_some() {
        env.storage()
            .persistent()
            .extend_ttl(&key, BUMP_THRESHOLD, BUMP_EXTEND);
    }
    entry
}

pub fn set_claim_history_entry(env: &Env, entry: &ClaimTransition) {
    let key = DataKey::ClaimHistoryEntry(entry.claim_id, entry.seq);
    env.storage().persistent().set(&key, entry);
    env.storage()
        .persistent()
        .extend_ttl(&key, BUMP_THRESHOLD, BUMP_EXTEND);
}
