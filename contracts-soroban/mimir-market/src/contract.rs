//! Public contract surface. Bodies live in `admin`, `claims` and `resolve`; this
//! file is the single `#[contractimpl]` block plus the read-only views.

use soroban_sdk::{contract, contractimpl, Address, BytesN, Env, String, Vec};

use crate::admin;
use crate::claim_history;
use crate::claims;
use crate::escrow;
use crate::fees;
use crate::resolve;
use crate::storage;
use crate::types::{
    Challenger, ChallengerPage, Claim, ClaimFeeView, ClaimHistoryPage, ClaimStatement, CreateParams, Error, FeeClassLiability,
    FeeLiabilitySummary, FeePolicy, FeeRecipientClass,
    FeePolicyCompatibility, MarketConfig, PayoutPreview, PayoutQuote, PendingFeePolicy, PendingOracle, PlatformStats,
    ResolutionExpirationPolicy, Verdict, VersionedPayoutQuote,
    WinnerSide, ContractLimits, ClaimPreflight, FEE_TIMELOCK_SECONDS, LIMITS_VERSION_V1, MAX_BATCH_SIZE,
    MAX_CHALLENGERS, MAX_CLAIM_METADATA_BYTES, MAX_INVITE_KEY_BYTES, MAX_METADATA_BYTES,
    MAX_TOTAL_FEE_BPS, ORACLE_TIMELOCK_SECONDS,
};

#[contract]
pub struct MimirMarket;

#[contractimpl]
impl MimirMarket {
    // ── Init & admin ─────────────────────────────────────────────────────────

    /// Constructor equivalent, callable once.
    pub fn initialize(
        env: Env,
        owner: Address,
        oracle: Address,
        usdc_token: Address,
        platform_fee_bps: u32,
        agent_owner_fee_bps: u32,
        platform_recipient: Option<Address>,
    ) -> Result<(), Error> {
        admin::initialize(
            &env,
            owner,
            oracle,
            usdc_token,
            platform_fee_bps,
            agent_owner_fee_bps,
            platform_recipient,
        )
    }

    pub fn queue_oracle(env: Env, new_oracle: Address) -> Result<(), Error> {
        admin::queue_oracle(&env, new_oracle)
    }

    pub fn cancel_oracle(env: Env) -> Result<(), Error> {
        admin::cancel_oracle(&env)
    }

    /// Permissionless once the timelock has elapsed.
    pub fn execute_oracle(env: Env) -> Result<(), Error> {
        admin::execute_oracle(&env)
    }

    pub fn transfer_ownership(env: Env, new_owner: Address) -> Result<(), Error> {
        admin::transfer_ownership(&env, new_owner)
    }

    pub fn queue_fee_policy(
        env: Env,
        platform_fee_bps: u32,
        agent_owner_fee_bps: u32,
        platform_recipient: Option<Address>,
    ) -> Result<(), Error> {
        admin::queue_fee_policy(
            &env,
            platform_fee_bps,
            agent_owner_fee_bps,
            platform_recipient,
        )
    }

    pub fn cancel_fee_policy(env: Env) -> Result<(), Error> {
        admin::cancel_fee_policy(&env)
    }

    /// Permissionless once the timelock has elapsed.
    pub fn execute_fee_policy(env: Env) -> Result<(), Error> {
        admin::execute_fee_policy(&env)
    }

    // ── Claim lifecycle ──────────────────────────────────────────────────────

    pub fn create_claim(env: Env, creator: Address, params: CreateParams) -> Result<u64, Error> {
        claims::create_claim(&env, creator, params)
    }

    pub fn challenge_claim(
        env: Env,
        challenger: Address,
        claim_id: u64,
        stake_amount: i128,
        invite_key: Option<String>,
    ) -> Result<(), Error> {
        claims::challenge_claim(&env, challenger, claim_id, stake_amount, invite_key)
    }

    pub fn resolve_claim(
        env: Env,
        claim_id: u64,
        winner_side: WinnerSide,
        summary: String,
        confidence: u32,
        evidence_hash: BytesN<32>,
    ) -> Result<(), Error> {
        resolve::resolve_claim(&env, claim_id, winner_side, summary, confidence, evidence_hash)
    }

    /// Versioned verdict entry point. Identical settlement semantics to
    /// `resolve_claim`, but the oracle submits a `Verdict` carrying its explicit
    /// encoding version. Unknown versions are refused with
    /// `Error::UnsupportedVerdictVersion` and leave the claim untouched.
    pub fn resolve_claim_versioned(
        env: Env,
        claim_id: u64,
        verdict: Verdict,
        summary: String,
        confidence: u32,
        evidence_hash: BytesN<32>,
    ) -> Result<(), Error> {
        resolve::resolve_claim_versioned(
            &env,
            claim_id,
            &verdict,
            summary,
            confidence,
            evidence_hash,
        )
    }

    
    pub fn transition_deadline(env: Env, claim_id: u64) -> Result<(), Error> {
        claims::transition_deadline(&env, claim_id)
    }

    pub fn cancel_claim(env: Env, claim_id: u64) -> Result<(), Error> {
        claims::cancel_claim(&env, claim_id)
    }

    /// Settle one challenger's winning or refunded position. Callable once per
    /// challenger after resolution, and O(1) in the number of challengers, so a
    /// market filled to MAX_CHALLENGERS can always be paid out in full.
    ///
    /// `resolve_claim` deliberately does NOT loop over challengers: a Stellar
    /// transaction is capped on its ledger-entry footprint, and paying ~100
    /// challengers at once does not fit. Returns the net amount credited.
    pub fn claim_challenger_payout(
        env: Env,
        challenger: Address,
        claim_id: u64,
    ) -> Result<i128, Error> {
        resolve::claim_challenger_payout(&env, challenger, claim_id)
    }

    // ── Pull payments ────────────────────────────────────────────────────────

    /// Solidity used `msg.sender`; Soroban has no equivalent for a top-level
    /// call, so the beneficiary is an explicit argument that must authorize.
    pub fn withdraw(env: Env, who: Address) -> Result<i128, Error> {
        resolve::withdraw(&env, who)
    }

    pub fn claim_fees(env: Env, who: Address) -> Result<i128, Error> {
        resolve::claim_fees(&env, who)
    }

    // ── Views ────────────────────────────────────────────────────────────────

    /// Read-only preflight for a claim resolution (#779).
    ///
    /// Returns structural eligibility (lifecycle + constraints) separately
    /// from the "a signed submission will still need the oracle's auth"
    /// signal. **Never mutates state**: no `require_auth`, no storage write,
    /// no TTL bump, no event. Callers that want to know whether a later
    /// `resolve_claim` *will succeed* must still treat a successful
    /// preflight as necessary, not sufficient — `preflight_claim` says
    /// nothing about the verdict the oracle would submit.
    pub fn preflight_claim(env: Env, claim_id: u64) -> Result<ClaimPreflight, Error> {
        resolve::preflight_claim(&env, claim_id)
    }

    pub fn get_claim(env: Env, claim_id: u64) -> Result<Claim, Error> {
        storage::get_claim(&env, claim_id)
    }

    /// Canonical statement for independent client verification.
    ///
    /// Returns the public question, the immutable `context_hash` as
    /// `source_commitment`, the deadline, and a v1 SHA-256 digest over exactly
    /// those inputs. See `util::claim_statement_digest` for the byte encoding.
    /// The statement is stable for the life of the claim, including after
    /// challenge, resolution, or cancellation. Unknown ids fail with
    /// `Error::ClaimNotFound`.
    pub fn get_claim_statement(env: Env, claim_id: u64) -> Result<ClaimStatement, Error> {
        claims::get_claim_statement(&env, claim_id)
    }

    /// Alias of `get_claim_statement`, named for callers that export a
    /// statement to an indexer or worker.
    pub fn export_claim_statement(env: Env, claim_id: u64) -> Result<ClaimStatement, Error> {
        claims::get_claim_statement(&env, claim_id)
    }

    /// Digest-only view for callers that need just the canonical v1 digest
    /// without marshalling the full statement.
    pub fn get_claim_statement_digest(env: Env, claim_id: u64) -> Result<BytesN<32>, Error> {
        Ok(claims::get_claim_statement(&env, claim_id)?.digest)
    }

    /// Paginated list of claim ids created by `creator`, in creation order.
    ///
    /// Returns up to `limit` ids starting at `offset` (0-based) together with
    /// the creator's total claim count. An `offset` beyond the end of the index
    /// returns an empty `Vec` with `total` set correctly.
    pub fn get_creator_claims(
        env: Env,
        creator: Address,
        offset: u32,
        limit: u32,
    ) -> Result<(Vec<u64>, u32), Error> {
        if !storage::is_initialized(&env) {
            return Err(Error::NotInitialized);
        }
        let (ids, total) = storage::get_creator_claims(&env, &creator, offset, limit);
        Ok((ids, u32::try_from(total).unwrap_or(u32::MAX)))
    }

    /// One bounded page of a claim's transition history (#781), oldest first.
    ///
    /// Each transition carries its stable identity `(claim_id, seq)`; `seq`
    /// starts at 1 and is never reused, so a reference stays valid as new
    /// transitions are appended. Returns transitions with `seq > cursor`
    /// (`cursor = 0` for the first page; then the previous `next_cursor`).
    ///
    /// Bounded: at most `MAX_HISTORY_PAGE_SIZE` (50) entries per call;
    /// `limit = 0` means that maximum and a larger `limit` is refused with
    /// `Error::HistoryPageTooLarge` before any storage read. The read opens one
    /// entry per returned transition plus the claim's history head and never
    /// the challenger roster, so its cost is O(page), not O(challengers).
    ///
    /// Incomplete history is explicit: `next_cursor` is `Some` while later
    /// transitions exist, `from_genesis == false` means transitions before
    /// seq 1 were never recorded on chain (claim predates history tracking),
    /// and `missing_seq` names an archived entry the page stopped at.
    /// Unknown claim ids return `Error::ClaimNotFound`.
    pub fn get_claim_history(
        env: Env,
        claim_id: u64,
        cursor: u32,
        limit: u32,
    ) -> Result<ClaimHistoryPage, Error> {
        claim_history::get_page(&env, claim_id, cursor, limit)
    }

    /// Preview payout aggregate and completeness for a creator's claim history.
    ///
    /// Reads up to `limit` claim ids starting at `offset` (0-based) from the
    /// creator index, loading each claim and aggregating gross, fee, net and liability.
    ///
    /// # Invariants
    ///
    /// - **Explicit missing observations:** If the page is truncated (`limit < total`
    ///   or `offset > 0`) or any claim cannot be loaded, `missing_observations`
    ///   records the missing count explicitly and `is_complete` is `false`.
    /// - **Never present incomplete aggregate as verified total liability:**
    ///   `verified_total_liability` is `Some(amount)` ONLY when `is_complete` is `true`.
    ///   When truncated or missing observations exist, `verified_total_liability` is `None`.
    pub fn preview_creator_payouts(
        env: Env,
        creator: Address,
        offset: u32,
        limit: u32,
    ) -> Result<PayoutPreview, Error> {
        if !storage::is_initialized(&env) {
            return Err(Error::NotInitialized);
        }
        let total_count = storage::creator_claim_count(&env, &creator);
        let (ids, _) = storage::get_creator_claims(&env, &creator, offset, limit);
        let is_truncated = (offset as u64) > 0
            || (limit > 0 && (offset as u64 + ids.len() as u64) < total_count);

        let mut claims: Vec<Option<Claim>> = Vec::new(&env);
        for id in ids.iter() {
            claims.push_back(storage::get_claim_opt(&env, id));
        }

        fees::aggregate_payout_preview(&env, &claims, total_count as u32, is_truncated)
    }

    /// Preview payout aggregate and completeness for an explicit batch of claim ids.
    ///
    /// Guards against over-sized batches with `Error::BatchTooLarge`.
    /// Missing claims are marked as missing observations, setting `is_complete = false`
    /// and leaving `verified_total_liability = None`.
    pub fn preview_claims_batch(
        env: Env,
        ids: Vec<u64>,
    ) -> Result<PayoutPreview, Error> {
        if ids.len() > MAX_BATCH_SIZE {
            return Err(Error::BatchTooLarge);
        }
        if !storage::is_initialized(&env) {
            return Err(Error::NotInitialized);
        }

        let mut claims: Vec<Option<Claim>> = Vec::new(&env);
        for id in ids.iter() {
            claims.push_back(storage::get_claim_opt(&env, id));
        }

        fees::aggregate_payout_preview(&env, &claims, ids.len(), false)
    }

    /// The claim's verdict with its explicit encoding version.
    ///
    /// Refuses with `Error::UnsupportedVerdictVersion` if the stored verdict was
    /// written by an encoding this contract does not understand, and with
    /// `Error::ClaimNotResolved` if the claim has not been resolved.
    pub fn get_verdict(env: Env, claim_id: u64) -> Result<Verdict, Error> {
        resolve::get_verdict(&env, claim_id)
    }

    /// Convenience view returning only the decoded verdict side.
    pub fn get_verdict_side(env: Env, claim_id: u64) -> Result<WinnerSide, Error> {
        resolve::get_verdict(&env, claim_id)?.decode()
    }

    /// Batch-read up to [`MAX_BATCH_SIZE`] claims in one simulated call.
    ///
    /// Returns a `Vec<Option<Claim>>` whose length equals `ids.len()`. Each slot
    /// holds `Some(claim)` when the id exists, or `None` when it does not. The
    /// slot positions mirror the input positions exactly, so callers can zip the
    /// result against their id list without any bookkeeping:
    ///
    /// ```text
    /// ids    = [1, 999, 3]
    /// result = [Some(claim_1), None, Some(claim_3)]
    /// ```
    ///
    /// # Behavior guarantees
    ///
    /// - **Pure read.** No money, no auth, no state mutation. Safe to call from
    ///   any context, including unsigned simulation.
    /// - **Position-stable.** The output length always equals the input length.
    /// - **Non-panicking.** An unknown id yields `None`; it does not abort the
    ///   call or return an error for that slot.
    /// - **Duplicate ids.** Each occurrence is resolved independently. Two slots
    ///   for the same id return the same `Claim` value, both `Some(…)`. This is
    ///   intentional: the function is idempotent and the on-chain state is the
    ///   same answer for both positions.
    /// - **Challenger rosters excluded.** Challenger lists live under a separate
    ///   storage key (`DataKey::Challengers`). Including them in this call would
    ///   multiply the ledger-entry footprint by up to `MAX_CHALLENGERS` per id,
    ///   which makes the Soroban footprint budget infeasible for large batches.
    ///   Use `get_challengers_page` or `get_challenger_list` separately.
    /// - **TTL extension.** A *present* entry has its TTL extended on read,
    ///   identical to `get_claim`. A *missing* id does not touch storage.
    ///
    /// # Errors
    ///
    /// Returns `Err(Error::BatchTooLarge)` when `ids.len() > MAX_BATCH_SIZE`
    /// (currently 50). The call is entirely rejected; no partial read is
    /// performed. Split the id list into chunks and call again.
    ///
    /// Returns `Err(Error::NotInitialized)` when the contract has not yet been
    /// initialised (mirrors every other read that needs the contract to be live).
    ///
    /// # Accounting and trust
    ///
    /// This function reads contract state; it moves no USDC and grants no
    /// authority. The returned `Claim` values are the same data that
    /// `get_claim` would return one by one. All money-movement invariants
    /// (creator stake, challenger stakes, remaining_escrow, fees) are unchanged
    /// and untouched by this call.
    ///
    /// No migration is required: this is a new additive entry point that does
    /// not alter any existing storage key or function signature.
    pub fn get_claims_batch(
        env: Env,
        ids: Vec<u64>,
    ) -> Result<Vec<Option<Claim>>, Error> {
        // Guard: reject over-sized requests before touching any persistent storage.
        if ids.len() > MAX_BATCH_SIZE {
            return Err(Error::BatchTooLarge);
        }
        // Validate the contract is initialised (mirrors get_claim's implicit
        // check via storage::usdc — but we call a lightweight test here so the
        // error message is clear even when ids is empty).
        if !storage::is_initialized(&env) {
            return Err(Error::NotInitialized);
        }

        let mut results: Vec<Option<Claim>> = Vec::new(&env);
        for id in ids.iter() {
            results.push_back(storage::get_claim_opt(&env, id));
        }
        Ok(results)
    }

    /// Versioned snapshot of the contract's resource limits, so clients can size
    /// batch and pagination requests without probing live failures.
    ///
    /// Response layout: `(version, max_batch_size)`. `version` is bumped whenever
    /// the layout changes; existing fields keep their meaning across versions.
    pub fn get_contract_limits(env: Env) -> Result<ContractLimits, Error> {
        if !storage::is_initialized(&env) {
            return Err(Error::NotInitialized);
        }
        Ok(ContractLimits {
            version: LIMITS_VERSION_V1,
            max_challengers: MAX_CHALLENGERS,
            max_batch_size: MAX_BATCH_SIZE,
            max_invite_key_bytes: MAX_INVITE_KEY_BYTES,
            max_metadata_bytes: MAX_METADATA_BYTES,
            max_claim_metadata_bytes: MAX_CLAIM_METADATA_BYTES,
            max_total_fee_bps: MAX_TOTAL_FEE_BPS,
            fee_timelock_seconds: FEE_TIMELOCK_SECONDS,
            oracle_timelock_seconds: ORACLE_TIMELOCK_SECONDS,
        })
    }

    pub fn get_claim_market_config(env: Env, claim_id: u64) -> Result<MarketConfig, Error> {
        Ok(storage::get_claim(&env, claim_id)?.market)
    }

    pub fn get_claim_fees(env: Env, claim_id: u64) -> Result<ClaimFeeView, Error> {
        let claim = storage::get_claim(&env, claim_id)?;
        Ok(ClaimFeeView {
            platform_fee_bps: claim.fees.platform_fee_bps,
            agent_owner_fee_bps: claim.fees.agent_owner_fee_bps,
            platform_recipient: claim.fees.platform_recipient,
            agent_owner_recipient: claim.fees.agent_owner_recipient,
            context_hash: claim.context_hash,
        })
    }

    /// The roster, including each challenger's stake and whether they have
    /// already pulled their settlement.
    pub fn get_challenger_list(env: Env, claim_id: u64) -> Vec<Challenger> {
        storage::challengers(&env, claim_id)
    }

    /// A paginated window into the challenger roster.
    ///
    /// Returns up to `limit` entries starting at `offset` (0-based).  
    /// `limit = 0` returns all entries from `offset` to the end of the roster —
    /// identical to `get_challenger_list` when `offset = 0`.
    ///
    /// The `ChallengerPage` response always carries `total` (full roster length)
    /// so callers can detect the last page without issuing an extra empty fetch.
    ///
    /// Neither `offset` nor `limit` can cause a panic: an `offset` beyond the
    /// end of the roster returns an empty `items` slice with `total` set
    /// correctly.
    pub fn get_challengers_page(
        env: Env,
        claim_id: u64,
        offset: u32,
        limit: u32,
    ) -> ChallengerPage {
        storage::challengers_page(&env, claim_id, offset, limit)
    }

    /// What `claim_challenger_payout` would pay this challenger right now.
    pub fn quote_challenger_payout(
        env: Env,
        claim_id: u64,
        challenger: Address,
    ) -> Result<PayoutQuote, Error> {
        resolve::quote_challenger_payout(&env, claim_id, &challenger)
    }

    /// Read the current arithmetic policy without reading any claim or wallet.
    pub fn rounding_policy_version(env: Env) -> u32 {
        let _ = env;
        fees::ROUNDING_POLICY_VERSION
    }

    /// Preview a payout only under the caller's explicitly required policy.
    /// Unsupported versions are refused before reading the claim or roster.
    pub fn quote_payout_versioned(
        env: Env,
        claim_id: u64,
        challenger: Address,
        required_version: u32,
    ) -> Result<VersionedPayoutQuote, Error> {
        fees::require_rounding_policy_version(required_version)?;
        Ok(VersionedPayoutQuote {
            rounding_policy_version: fees::ROUNDING_POLICY_VERSION,
            quote: resolve::quote_challenger_payout(&env, claim_id, &challenger)?,
        })
    }

    /// Pull once using the same policy as a versioned preview. This retains the
    /// legacy payout's authorization, fee accrual, dust and frozen-token fallback.
    pub fn claim_payout_versioned(
        env: Env,
        challenger: Address,
        claim_id: u64,
        required_version: u32,
    ) -> Result<i128, Error> {
        fees::require_rounding_policy_version(required_version)?;
        resolve::claim_challenger_payout(&env, challenger, claim_id)
    }

    pub fn get_platform_stats(env: Env) -> Result<PlatformStats, Error> {
        let usdc = storage::usdc(&env)?;
        Ok(PlatformStats {
            total_claims: storage::claim_count(&env),
            resolved: storage::total_resolved(&env),
            balance: escrow::balance(&env, &usdc),
            fees_accrued: storage::lifetime_fees_accrued(&env),
            fees_claimed: storage::lifetime_fees_claimed(&env),
        })
    }

    pub fn get_fee_policy(env: Env) -> Result<FeePolicy, Error> {
        storage::fee_policy(&env)
    }

    /// Bounded fee-policy compatibility query for generated clients.
    ///
    /// Pure read returning supported policy fields, hard caps, timelock,
    /// USDC escrow scale, rounding semantics, and current/pending policy state.
    pub fn get_fee_policy_compatibility(env: Env) -> Result<FeePolicyCompatibility, Error> {
        fees::fee_policy_compatibility(&env)
    }

    pub fn get_pending_fee_policy(env: Env) -> Option<PendingFeePolicy> {
        storage::pending_fee_policy(&env)
    }

    pub fn get_pending_oracle(env: Env) -> Option<PendingOracle> {
        storage::pending_oracle(&env)
    }

    pub fn get_owner(env: Env) -> Result<Address, Error> {
        storage::owner(&env)
    }

    pub fn get_oracle(env: Env) -> Result<Address, Error> {
        storage::oracle(&env)
    }

    pub fn get_usdc(env: Env) -> Result<Address, Error> {
        storage::usdc(&env)
    }

    pub fn get_withdrawable(env: Env, who: Address) -> i128 {
        storage::withdrawable(&env, &who)
    }

    /// Batched withdrawable balances, position-stable with `addrs`.
    ///
    /// Refuses the whole call with `Error::BatchTooLarge` above
    /// `MAX_BATCH_SIZE`; unknown addresses return `0` in their slot.
    pub fn get_withdrawable_batch(
        env: Env,
        addrs: Vec<Address>,
    ) -> Result<Vec<i128>, Error> {
        storage::get_withdrawable_batch(&env, addrs)
    }

    #[cfg(test)]
    pub fn add_withdrawable(env: Env, who: Address, amount: i128) {
        storage::add_withdrawable(&env, &who, amount);
    }

    pub fn get_accrued_fees(env: Env, who: Address) -> i128 {
        storage::accrued_fees(&env, &who)
    }

    /// Return accrued, unclaimed fees for an individual address filtered by recipient class.
    pub fn get_accrued_class_fees(
        env: Env,
        who: Address,
        recipient_class: FeeRecipientClass,
    ) -> i128 {
        storage::accrued_class_fees(&env, &who, recipient_class)
    }

    /// Return aggregate fee liabilities by known recipient class (Platform and AgentOwner)
    /// alongside total collectible fees, user principal in custody, and total parked withdrawables.
    /// Bounded O(1) query without iterating markets.
    pub fn get_fee_liability_summary(env: Env) -> Result<FeeLiabilitySummary, Error> {
        fees::fee_liability_summary(&env)
    }

    /// Alias for get_fee_liability_summary matching generic query naming.
    pub fn get_fee_liabilities(env: Env) -> Result<FeeLiabilitySummary, Error> {
        fees::fee_liability_summary(&env)
    }

    /// Return fee liability for a specific known recipient class (Platform or AgentOwner).
    pub fn get_fee_liability_by_class(
        env: Env,
        recipient_class: FeeRecipientClass,
    ) -> Result<FeeClassLiability, Error> {
        fees::fee_liability_by_class(&env, recipient_class)
    }

    /// Current total uncollected withdrawable balances parked across all users.
    pub fn get_total_withdrawable(env: Env) -> i128 {
        storage::total_withdrawable(&env)
    }

    /// Read-only descriptor of the currently approved oracle resolution and
    /// claim expiration policy enforced by `claims` and `resolve`.
    ///
    /// Pure read: requires no auth, touches no storage, moves no USDC, and
    /// preserves oracle-only resolution and existing withdrawal rights.
    pub fn get_resolution_expiration_policy(_env: Env) -> ResolutionExpirationPolicy {
        resolve::resolution_expiration_policy()
    }
}
