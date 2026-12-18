//! Market lifecycle: create, deposit, withdraw, resolve, claim.

use soroban_sdk::xdr::ToXdr;
use soroban_sdk::{Address, Env, String};

use crate::escrow;
use crate::events;
use crate::storage;
use crate::types::{
    CancelPreview, ClaimResult, EntitlementPage, Error, Market, MigrationCompatibilityReport,
    ParticipantEntitlement, PoolMigrationState, MIGRATION_REPORT_VERSION,
    PendingFeeRecipient, PendingOracle, SettlementReadiness, BPS_DIVISOR,
    FEE_RECIPIENT_TIMELOCK_SECONDS, MAX_DURATION, MAX_ENTITLEMENT_PAGE, MAX_FEE_BPS,
    MAX_PARTICIPANTS_PER_SIDE, MAX_QUESTION_BYTES, MAX_SQUAD_MEMBERS, MIN_DURATION,
    ORACLE_TIMELOCK_SECONDS, RESULT_CANCELLED, SETTLEMENT_MANIFEST_VERSION, SIDE_A, SIDE_B,
};

/// The fee on one winning claim: `floor(profit * fee_bps / BPS_DIVISOR)`.
///
/// Fees apply to PROFIT only, so a winner never receives less than their
/// principal. The division truncates, so the fee rounds DOWN and the fractional
/// remainder stays with the participant: `net = gross - fee`, so fee rounding
/// never leaves anything behind in escrow. `claim` and `preview_claim` both use
/// this one function, so a preview cannot round differently from the payout.
pub(crate) fn profit_fee(principal: i128, gross: i128, fee_bps: u32) -> Result<i128, Error> {
    let profit = if gross > principal {
        gross - principal
    } else {
        0
    };
    profit
        .checked_mul(fee_bps as i128)
        .map(|p| p / BPS_DIVISOR)
        .ok_or(Error::Overflow)
}

fn require_side(side: u32) -> Result<(), Error> {
    if side != SIDE_A && side != SIDE_B {
        return Err(Error::BadSide);
    }
    Ok(())
}

/// Invariant: escrow accounting must conserve funds.
///
/// After resolve, `remaining_escrow == pool_a + pool_b`.
/// After each claim, `remaining_escrow` never goes negative and never exceeds
/// the original pools. Fees are accrued separately and are not part of
/// `remaining_escrow`.
fn assert_market_conservation(market: &Market) -> Result<(), Error> {
    if market.remaining_escrow < 0 {
        return Err(Error::ConservationViolation);
    }
    if market.pool_a < 0 || market.pool_b < 0 {
        return Err(Error::ConservationViolation);
    }
    if market.resolved {
        let total = market
            .pool_a
            .checked_add(market.pool_b)
            .ok_or(Error::Overflow)?;
        // Remaining escrow must never exceed the resolved pool total.
        if market.remaining_escrow > total {
            return Err(Error::ConservationViolation);
        }
    }
    Ok(())
}

/// The gross payout for one winning claim, before fees.
///
/// Every winner but the final one receives their pro-rata share,
/// `floor((pool_a + pool_b) * principal / winner_pool)`, which truncates. The
/// last winner to claim receives whatever `remaining_escrow` is left, so the
/// pool-share truncation dust is distributed rather than stranded in escrow.
///
/// `claim` and `preview_claim` both call this one function, so the dust branch
/// cannot be computed two different ways: a preview of the final winner cannot
/// round differently from the payout it is previewing.
fn winner_gross(market: &Market, principal: i128) -> Result<i128, Error> {
    let winner_pool = if market.result == SIDE_A {
        market.pool_a
    } else {
        market.pool_b
    };
    let winner_count = if market.result == SIDE_A {
        market.participants_a
    } else {
        market.participants_b
    };

    // `winner_claims` counts winners that have already pulled. This call is the
    // next one, so it closes the escrow when it is the final winner.
    if market.winner_claims + 1 == winner_count {
        return Ok(market.remaining_escrow);
    }

    (market.pool_a + market.pool_b)
        .checked_mul(principal)
        .map(|p| p / winner_pool)
        .ok_or(Error::Overflow)
}

/// Versioned digest binding the winning side, fee policy and pool totals of a
/// resolved market. The digest is a SHA-256 over a fixed-layout preimage so the
/// settlement manifest can be verified off-chain against the on-chain state.
///
/// Preimage layout (all integers big-endian):
///   version (u32) || market_id (u64) || result (u32) || fee_bps (u32) ||
///   pool_a (i128) || pool_b (i128) || remaining_escrow (i128)
pub(crate) fn settlement_manifest_digest(
    env: &Env,
    market_id: u64,
    market: &Market,
) -> soroban_sdk::BytesN<32> {
    let mut preimage = soroban_sdk::Bytes::new(env);
    preimage.extend_from_array(&SETTLEMENT_MANIFEST_VERSION.to_be_bytes());
    preimage.extend_from_array(&market_id.to_be_bytes());
    preimage.extend_from_array(&market.result.to_be_bytes());
    preimage.extend_from_array(&market.fee_bps.to_be_bytes());
    preimage.extend_from_array(&market.pool_a.to_be_bytes());
    preimage.extend_from_array(&market.pool_b.to_be_bytes());
    preimage.extend_from_array(&market.remaining_escrow.to_be_bytes());
    env.crypto().sha256(&preimage).into()
}

/// Exact liability totals for a resolved market: the remaining escrow that is
/// still owed to winners, which must equal the sum of all unclaimed gross
/// payouts. Any residual that is not exactly accounted for is a conservation
/// violation.
pub(crate) fn settlement_liability(market: &Market) -> Result<i128, Error> {
    if !market.resolved {
        return Err(Error::NotClaimable);
    }
    let total = market.pool_a.checked_add(market.pool_b).ok_or(Error::Overflow)?;
    if market.remaining_escrow < 0 || market.remaining_escrow > total {
        return Err(Error::ConservationViolation);
    }
    Ok(market.remaining_escrow)
}

pub fn initialize(
    env: &Env,
    usdc: Address,
    oracle: Address,
    fee_recipient: Address,
) -> Result<(), Error> {
    if storage::is_initialized(env) {
        return Err(Error::AlreadyInitialized);
    }
    escrow::require_usdc_decimals(env, &usdc)?;
    storage::mark_initialized(env);
    storage::set_config(env, &usdc, &oracle, &fee_recipient);
    Ok(())
}

pub fn create_market(
    env: &Env,
    captain: Address,
    question: String,
    deadline: u64,
    fee_bps: u32,
) -> Result<u64, Error> {
    captain.require_auth();

    if question.is_empty() {
        return Err(Error::EmptyQuestion);
    }
    if question.len() > MAX_QUESTION_BYTES {
        return Err(Error::QuestionTooLong);
    }
    let now = env.ledger().timestamp();
    let earliest = now.checked_add(MIN_DURATION).ok_or(Error::Overflow)?;
    let latest = now.checked_add(MAX_DURATION).ok_or(Error::Overflow)?;
    if deadline < earliest || deadline > latest {
        return Err(Error::BadDeadline);
    }
    if fee_bps > MAX_FEE_BPS {
        return Err(Error::FeeCapExceeded);
    }

    let id = storage::market_count(env) + 1;
    storage::set_market_count(env, id);
    storage::set_market(
        env,
        id,
        &Market {
            captain: captain.clone(),
            deadline,
            fee_bps,
            result: 0,
            resolved: false,
            pool_a: 0,
            pool_b: 0,
            remaining_escrow: 0,
            participants_a: 0,
            participants_b: 0,
            winner_claims: 0,
        },
    );

    events::MarketCreated {
        market_id: id,
        captain,
        deadline,
        fee_bps,
        question,
    }
    .publish(env);
    Ok(id)
}

pub fn deposit(
    env: &Env,
    participant: Address,
    market_id: u64,
    side: u32,
    amount: i128,
) -> Result<(), Error> {
    participant.require_auth();

    let mut market = storage::get_market(env, market_id)?;
    if market.resolved || env.ledger().timestamp() >= market.deadline {
        return Err(Error::MarketClosed);
    }
    require_side(side)?;
    if amount <= 0 {
        return Err(Error::ZeroAmount);
    }

    // The participant count only moves on a NEW depositor to that side, so
    // topping up an existing position never consumes a slot.
    let previous = storage::deposit_of(env, market_id, side, &participant);
    if previous == 0 {
        // ── Total-membership cap (across both sides) ──────────────────────
        // This fires before the per-side check so callers get a clear signal
        // that the squad itself is full, not just the target side.
        let total = market
            .participants_a
            .checked_add(market.participants_b)
            .ok_or(Error::Overflow)?;
        if total >= MAX_SQUAD_MEMBERS {
            return Err(Error::SquadFull);
        }

        // ── Per-side cap ──────────────────────────────────────────────────
        let count = if side == SIDE_A {
            market.participants_a
        } else {
            market.participants_b
        };
        if count >= MAX_PARTICIPANTS_PER_SIDE {
            return Err(Error::SideFull);
        }
        if side == SIDE_A {
            market.participants_a += 1;
        } else {
            market.participants_b += 1;
        }
    }

    let usdc = storage::usdc(env)?;
    escrow::pull(env, &usdc, &participant, amount)?;

    storage::set_deposit(env, market_id, side, &participant, previous + amount);
    if previous == 0 {
        // The deposit is now committed, so the roster gains the position. A
        // rejected transfer above leaves both the deposit and the roster
        // untouched.
        storage::push_participant(env, market_id, side, &participant);
    }
    if side == SIDE_A {
        market.pool_a += amount;
    } else {
        market.pool_b += amount;
    }
    storage::set_market(env, market_id, &market);

    let new_pool_total = if side == SIDE_A {
        market.pool_a
    } else {
        market.pool_b
    };

    if previous == 0 {
        let total_now = market
            .participants_a
            .checked_add(market.participants_b)
            .ok_or(Error::Overflow)?;
        if total_now == MAX_SQUAD_MEMBERS {
            events::SquadFull {
                market_id,
                total_members: total_now,
            }
            .publish(env);
        }
    }

    events::LiquidityAdded {
        market_id,
        side,
        amount,
        new_pool_total,
        shares_issued: amount,
    }
    .publish(env);

    events::Deposited {
        market_id,
        side,
        participant,
        amount,
        shares: amount, // shares equal deposited units
    }
    .publish(env);
    Ok(())
}

pub fn withdraw_before_deadline(
    env: &Env,
    participant: Address,
    market_id: u64,
    side: u32,
    amount: i128,
) -> Result<(), Error> {
    participant.require_auth();
    require_side(side)?;

    let mut market = storage::get_market(env, market_id)?;
    if market.resolved || env.ledger().timestamp() >= market.deadline {
        return Err(Error::Locked);
    }

    let balance = storage::deposit_of(env, market_id, side, &participant);
    if balance == 0 {
        return Ok(());
    }
    if amount <= 0 || amount > balance {
        return Err(Error::BadAmount);
    }

    let next = balance - amount;
    storage::set_deposit(env, market_id, side, &participant, next);
    if next == 0 {
        storage::remove_participant(env, market_id, side, &participant);
    }
    if side == SIDE_A {
        market.pool_a -= amount;
        if next == 0 {
            market.participants_a -= 1;
        }
    } else {
        market.pool_b -= amount;
        if next == 0 {
            market.participants_b -= 1;
        }
    }
    storage::set_market(env, market_id, &market);

    let usdc = storage::usdc(env)?;
    escrow::push(env, &usdc, &participant, amount);

    let new_pool_total = if side == SIDE_A {
        market.pool_a
    } else {
        market.pool_b
    };

    events::LiquidityRemoved {
        market_id,
        side,
        amount,
        new_pool_total,
        shares_burned: amount,
    }
    .publish(env);

    events::Withdrawn {
        market_id,
        side,
        participant,
        amount,
    }
    .publish(env);
    Ok(())
}


pub fn transition_deadline(env: &Env, market_id: u64) -> Result<(), Error> {
    let mut market = storage::get_market(env, market_id)?;
    if market.resolved {
        return Err(Error::Locked);
    }
    if market.pool_a > 0 && market.pool_b > 0 {
        return Ok(());
    }
    if env.ledger().timestamp() < market.deadline {
        return Err(Error::Locked);
    }

    events::MarketDeadlineReached {
        market_id,
        deadline: market.deadline,
        pool_a_total: market.pool_a,
        pool_b_total: market.pool_b,
    }
    .publish(env);

    market.resolved = true;
    market.result = RESULT_CANCELLED;
    market.remaining_escrow = market
        .pool_a
        .checked_add(market.pool_b)
        .ok_or(Error::Overflow)?;
    assert_market_conservation(&market)?;
    
    events::MarketStateTransitioned {
        market_id,
        from_state: 0, // Active
        to_state: 2,   // Resolved
        timestamp: env.ledger().timestamp(),
    }
    .publish(env);
    
    storage::set_market(env, market_id, &market);

    events::Resolved {
        market_id,
        result: RESULT_CANCELLED,
        pool_a: market.pool_a,
        pool_b: market.pool_b,
    }
    .publish(env);
    Ok(())
}

pub fn resolve(env: &Env, market_id: u64, result: u32) -> Result<(), Error> {
    storage::oracle(env)?.require_auth();

    let mut market = storage::get_market(env, market_id)?;
    if market.resolved {
        if market.result == result {
            return Ok(());
        } else {
            return Err(Error::NotResolvable);
        }
    }
    if env.ledger().timestamp() < market.deadline {
        return Err(Error::NotResolvable);
    }
    if result != SIDE_A && result != SIDE_B && result != RESULT_CANCELLED {
        return Err(Error::BadResult);
    }
    if result != RESULT_CANCELLED {
        let winner_pool = if result == SIDE_A {
            market.pool_a
        } else {
            market.pool_b
        };
        if winner_pool <= 0 {
            return Err(Error::EmptyWinner);
        }
    }

    events::MarketDeadlineReached {
        market_id,
        deadline: market.deadline,
        pool_a_total: market.pool_a,
        pool_b_total: market.pool_b,
    }
    .publish(env);

    market.resolved = true;
    market.result = result;
    market.remaining_escrow = market
        .pool_a
        .checked_add(market.pool_b)
        .ok_or(Error::Overflow)?;
    assert_market_conservation(&market)?;
    
    events::MarketStateTransitioned {
        market_id,
        from_state: 0, // Active
        to_state: 2,   // Resolved
        timestamp: env.ledger().timestamp(),
    }
    .publish(env);
    
    storage::set_market(env, market_id, &market);

    events::Resolved {
        market_id,
        result,
        pool_a: market.pool_a,
        pool_b: market.pool_b,
    }
    .publish(env);
    Ok(())
}

pub fn cancel_market(env: &Env, market_id: u64) -> Result<(), Error> {
    let mut market = storage::get_market(env, market_id)?;
    market.captain.require_auth();

    if market.resolved {
        return Err(Error::AlreadyResolved);
    }
    // Cancellation is a pre-deadline escape hatch only. Once the deadline has
    // passed the outcome may be known, and a captain who is also a depositor
    // must not be able to void a market they are about to lose; settlement then
    // belongs to `resolve` / `transition_deadline`.
    if env.ledger().timestamp() >= market.deadline {
        return Err(Error::MarketClosed);
    }

    // Every deposit is refunded in full through `claim`, so the escrow owed to
    // depositors is exactly both pools. Without this, refunds would draw down
    // a zero balance and trip the conservation check, locking every deposit.
    market.resolved = true;
    market.result = RESULT_CANCELLED;
    market.remaining_escrow = market
        .pool_a
        .checked_add(market.pool_b)
        .ok_or(Error::Overflow)?;
    assert_market_conservation(&market)?;
    storage::set_market(env, market_id, &market);

    events::MarketCancelled {
        market_id,
        captain: market.captain.clone(),
        pool_a: market.pool_a,
        pool_b: market.pool_b,
    }
    .publish(env);
    Ok(())
}

/// Describe the refundable liabilities a cancellation of `market_id` would
/// create, without performing it.
///
/// Read-only: no state is written, no tokens move, and no authority changes.
/// The returned [`CancelPreview`] reports the refund owed to each side as its
/// full pool total, matching what `cancel_market` followed by `claim` would
/// pay. Returns [`Error::AlreadyResolved`] if the
/// market is settled and [`Error::MarketClosed`] once the deadline has passed,
/// mirroring `cancel_market`'s own gating.
pub fn preview_cancel_market(env: &Env, market_id: u64) -> Result<CancelPreview, Error> {
    let market = storage::get_market(env, market_id)?;

    if market.resolved {
        return Err(Error::AlreadyResolved);
    }
    if env.ledger().timestamp() >= market.deadline {
        return Err(Error::MarketClosed);
    }

    Ok(CancelPreview {
        refund_a: market.pool_a,
        refund_b: market.pool_b,
    })
}

pub fn claim(
    env: &Env,
    participant: Address,
    market_id: u64,
    side: u32,
) -> Result<i128, Error> {
    participant.require_auth();
    require_side(side)?;

    let mut market = storage::get_market(env, market_id)?;
    if !market.resolved {
        return Err(Error::NotClaimable);
    }
    if storage::has_claimed(env, market_id, side, &participant) {
        return Ok(0);
    }

    let principal = storage::deposit_of(env, market_id, side, &participant);
    if principal <= 0 {
        return Err(Error::NotWinner);
    }
    if market.result != RESULT_CANCELLED && side != market.result {
        return Err(Error::NotWinner);
    }

    storage::mark_claimed(env, market_id, side, &participant);

    let mut gross = principal;
    let mut fee = 0i128;

    if market.result != RESULT_CANCELLED {
        // The last winner to claim absorbs whatever is left, so truncation dust
        // cannot be stranded in escrow. Computed before the counter moves so the
        // same `winner_gross` a preview used a moment earlier applies here.
        gross = winner_gross(&market, principal)?;
        market.winner_claims += 1;
        fee = profit_fee(principal, gross, market.fee_bps)?;
    }

    market.remaining_escrow = market
        .remaining_escrow
        .checked_sub(gross)
        .ok_or(Error::ConservationViolation)?;
    assert_market_conservation(&market)?;
    storage::set_market(env, market_id, &market);

    let net = gross.checked_sub(fee).ok_or(Error::ConservationViolation)?;
    if net < 0 {
        return Err(Error::ConservationViolation);
    }
    storage::set_accrued_fees(env, storage::accrued_fees(env) + fee);

    let usdc = storage::usdc(env)?;
    if !escrow::try_push(env, &usdc, &participant, net) {
        // The winner's trustline is frozen: the token traps, and under a plain
        // `push` that reverts the whole claim, so the position could not be
        // settled while the trustline stays frozen. Everything above is already
        // applied and is exactly what a later retry needs — the claim stays
        // marked (no double claim) and the escrow keeps the funds — so only the
        // interaction is deferred: the amount is parked against the winner and
        // `claim_parked_payout` moves it once the trustline can receive.
        storage::set_payout(
            env,
            market_id,
            side,
            &participant,
            storage::payout_of(env, market_id, side, &participant) + net,
        );
        events::PayoutParked {
            market_id,
            side,
            participant: participant.clone(),
            amount: net,
        }
        .publish(env);
        return Ok(net);
    }

    events::Claimed {
        market_id,
        participant,
        gross,
        fee,
        net,
    }
    .publish(env);
    Ok(net)
}

/// Retry a payout that [`claim`] parked, once the winner's trustline can
/// receive again.
///
/// The parked amount is cleared before the transfer so a re-entrant call cannot
/// double-pay, and restored if the token traps again: a frozen trustline leaves
/// the balance parked rather than dropped, and the caller is told with
/// [`Error::PayoutParked`]. Returns `0` when nothing is parked, so a retry loop
/// is idempotent.
pub fn claim_parked_payout(
    env: &Env,
    participant: Address,
    market_id: u64,
    side: u32,
) -> Result<i128, Error> {
    participant.require_auth();
    require_side(side)?;

    let amount = storage::payout_of(env, market_id, side, &participant);
    if amount <= 0 {
        return Ok(0);
    }
    storage::set_payout(env, market_id, side, &participant, 0); // effects before interaction

    let usdc = storage::usdc(env)?;
    if !escrow::try_push(env, &usdc, &participant, amount) {
        storage::set_payout(env, market_id, side, &participant, amount);
        return Err(Error::PayoutParked);
    }
    Ok(amount)
}

pub fn claim_fees(env: &Env) -> Result<i128, Error> {
    let recipient = storage::fee_recipient(env)?;
    recipient.require_auth();

    let amount = storage::accrued_fees(env);
    if amount <= 0 {
        return Ok(0);
    }

    storage::set_accrued_fees(env, 0); // effects before interaction

    let usdc = storage::usdc(env)?;
    if !escrow::try_push(env, &usdc, &recipient, amount) {
        // A deauthorized fee recipient cannot be credited. The effect is put
        // back and the call is rejected, so the fees stay in escrow and stay
        // claimable: a frozen recipient cannot lose them by trying to claim
        // them, and nothing else in the pool is held up because fees are only
        // ever pulled here. The recipient retries once the balance is
        // authorized again.
        storage::set_accrued_fees(env, amount);
        return Err(Error::PayoutParked);
    }

    events::FeesClaimed {
        recipient,
        amount,
    }
    .publish(env);
    Ok(amount)
}

/// Split of a claim, without performing it. Useful for UI previews.
pub fn preview_claim(
    env: &Env,
    market_id: u64,
    side: u32,
    participant: &Address,
) -> Result<ClaimResult, Error> {
    let market = storage::get_market(env, market_id)?;
    let principal = storage::deposit_of(env, market_id, side, participant);
    if !market.resolved || principal <= 0 {
        return Ok(ClaimResult {
            gross: 0,
            fee: 0,
            net: 0,
        });
    }

    if market.result != RESULT_CANCELLED && side != market.result {
        return Ok(ClaimResult {
            gross: 0,
            fee: 0,
            net: 0,
        });
    }
    if market.result == RESULT_CANCELLED {
        return Ok(ClaimResult {
            gross: principal,
            fee: 0,
            net: principal,
        });
    }

    // A settled position previews as nothing: `claim` is a no-op after the pull,
    // so the preview must agree instead of promising a second payout.
    if storage::has_claimed(env, market_id, side, participant) {
        return Ok(ClaimResult {
            gross: 0,
            fee: 0,
            net: 0,
        });
    }

    let gross = winner_gross(&market, principal)?;
    let fee = profit_fee(principal, gross, market.fee_bps)?;
    Ok(ClaimResult {
        gross,
        fee,
        net: gross - fee,
    })
}

/// Explicit claim state for a wallet on one side, so callers never have to
/// infer meaning from a zero amount.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ClaimState {
    /// Market not yet resolved; nothing is claimable yet.
    NotResolved,
    /// Wallet has no position on this side (read-only path, no error).
    NoPosition,
    /// Wallet lost (did not back the winning side).
    Losing,
    /// Wallet has a claimable amount, not yet pulled.
    Claimable,
    /// Wallet already pulled its payout.
    AlreadyClaimed,
}

/// Distinguishes claimable from already-claimed without overloading zero.
/// Read-only: never mutates state and never errors for a wallet with no position.
pub fn preview_claim_state(
    env: &Env,
    market_id: u64,
    side: u32,
    participant: &Address,
) -> Result<ClaimState, Error> {
    let market = storage::get_market(env, market_id)?;
    if !market.resolved {
        return Ok(ClaimState::NotResolved);
    }
    let principal = storage::deposit_of(env, market_id, side, participant);
    if principal <= 0 {
        return Ok(ClaimState::NoPosition);
    }
    if market.result != RESULT_CANCELLED && side != market.result {
        return Ok(ClaimState::Losing);
    }
    if storage::has_claimed(env, market_id, side, participant) {
        return Ok(ClaimState::AlreadyClaimed);
    }
    Ok(ClaimState::Claimable)
}

/// Append a new depositor to the side's participant roster. The roster is what
/// `get_entitlements_page` walks; it mirrors the deposit entries exactly.
pub fn entitlements_page(
    env: &Env,
    market_id: u64,
    offset: u32,
    limit: u32,
) -> Result<EntitlementPage, Error> {
    // An unknown market is an explicit error, matching `get_market`, rather
    // than an empty page that a caller could mistake for "no participants".
    storage::get_market(env, market_id)?;
    if limit > MAX_ENTITLEMENT_PAGE {
        return Err(Error::PageTooLarge);
    }

    let side_a = storage::participants(env, market_id, SIDE_A);
    let side_b = storage::participants(env, market_id, SIDE_B);
    let total = side_a
        .len()
        .checked_add(side_b.len())
        .ok_or(Error::Overflow)?;

    let start = offset.min(total);
    let remaining = total - start;
    let take = if limit == 0 {
        remaining
    } else {
        limit.min(remaining)
    };

    let mut items: soroban_sdk::Vec<ParticipantEntitlement> = soroban_sdk::Vec::new(env);
    let mut cursor = start;
    while cursor < start + take {
        // Roster order is SIDE_A, then SIDE_B, each in deposit order. The same
        // `offset` over unchanged state always restarts at the same record.
        let (side, index) = if cursor < side_a.len() {
            (SIDE_A, cursor)
        } else {
            (SIDE_B, cursor - side_a.len())
        };
        let participant = if side == SIDE_A {
            side_a.get(index)
        } else {
            side_b.get(index)
        }
        .ok_or(Error::Overflow)?;
        items.push_back(entitlement(env, market_id, side, &participant)?);
        cursor += 1;
    }

    Ok(EntitlementPage {
        items,
        offset: start,
        total,
    })
}

/// One participant's entitlement, read without performing any payment.
///
/// The amounts come from [`preview_claim`], so a record and the payout it
/// previews cannot diverge. A settled position reports zeros with
/// `claimed = true`; an unresolved market, a losing side or a missing position
/// reports zeros with `claimed = false`.
fn entitlement(
    env: &Env,
    market_id: u64,
    side: u32,
    participant: &Address,
) -> Result<ParticipantEntitlement, Error> {
    let principal = storage::deposit_of(env, market_id, side, participant);
    let claimed = storage::has_claimed(env, market_id, side, participant);
    let preview = preview_claim(env, market_id, side, participant)?;
    Ok(ParticipantEntitlement {
        participant: participant.clone(),
        side,
        principal,
        gross: preview.gross,
        fee: preview.fee,
        net: preview.net,
        claimed,
    })
}

/// Versioned settlement manifest for a resolved market: the version tag plus
/// the digest binding its winning side, fee policy and pool totals. Read-only.
pub fn settlement_manifest(
    env: &Env,
    market_id: u64,
) -> Result<(u32, soroban_sdk::BytesN<32>), Error> {
    let market = storage::get_market(env, market_id)?;
    if !market.resolved {
        return Err(Error::NotClaimable);
    }
    let digest = settlement_manifest_digest(env, market_id, &market);
    Ok((SETTLEMENT_MANIFEST_VERSION, digest))
}

/// Read-only settlement readiness for `market_id`, reporting whether the
/// oracle may resolve and whether pre-deadline withdrawals are still open.
pub fn settlement_readiness(env: &Env, market_id: u64) -> Result<SettlementReadiness, Error> {
    let market = storage::get_market(env, market_id)?;
    let now = env.ledger().timestamp();
    Ok(SettlementReadiness {
        resolved: market.resolved,
        oracle_ready: !market.resolved && now >= market.deadline,
        withdrawal_open: !market.resolved && now < market.deadline,
        remaining_escrow: market.remaining_escrow,
    })
}

/// Queue a fee-recipient rotation. The current fee recipient must authorize and
/// the change is timelocked, so accruals cannot be redirected instantly.
pub fn queue_fee_recipient(env: &Env, new_recipient: Address) -> Result<(), Error> {
    storage::fee_recipient(env)?.require_auth();
    let executable_at = env
        .ledger()
        .timestamp()
        .checked_add(FEE_RECIPIENT_TIMELOCK_SECONDS)
        .ok_or(Error::Overflow)?;

    storage::set_pending_fee_recipient(
        env,
        &PendingFeeRecipient {
            next: new_recipient.clone(),
            executable_at,
        },
    );
    events::FeeRecipientQueued {
        next: new_recipient,
        executable_at,
    }
    .publish(env);
    Ok(())
}

pub fn cancel_fee_recipient(env: &Env) -> Result<(), Error> {
    storage::fee_recipient(env)?.require_auth();
    if storage::pending_fee_recipient(env).is_none() {
        return Err(Error::NoFeeRecipientQueued);
    }
    storage::clear_pending_fee_recipient(env);
    events::FeeRecipientCancelled { cancelled: true }.publish(env);
    Ok(())
}

/// Permissionless once the timelock has elapsed.
pub fn execute_fee_recipient(env: &Env) -> Result<(), Error> {
    let queued = storage::pending_fee_recipient(env).ok_or(Error::NoFeeRecipientQueued)?;
    if env.ledger().timestamp() < queued.executable_at {
        return Err(Error::Timelocked);
    }
    let previous = storage::fee_recipient(env)?;
    storage::set_fee_recipient(env, &queued.next);
    storage::clear_pending_fee_recipient(env);
    events::FeeRecipientChanged {
        next: queued.next,
        previous,
    }
    .publish(env);
    Ok(())
}

/// Read-only migration compatibility report for one live squad pool.
///
/// Classifies the pool and reports the liabilities an upgrade must preserve,
/// without moving funds or writing storage. Resolution does not change a
/// pool's liabilities: the same `remaining_escrow` (or, before resolution, the
/// pool totals) backs every outstanding claim afterwards.
pub fn migration_compatibility_report(
    env: &Env,
    market_id: u64,
) -> Result<MigrationCompatibilityReport, Error> {
    let market = storage::get_market(env, market_id)?;
    let total = market
        .pool_a
        .checked_add(market.pool_b)
        .ok_or(Error::Overflow)?;

    let state = if !market.resolved {
        PoolMigrationState::Unresolved
    } else if market.remaining_escrow == 0 {
        PoolMigrationState::Settled
    } else if market.result == RESULT_CANCELLED {
        PoolMigrationState::Cancelled
    } else {
        PoolMigrationState::PartiallyClaimed
    };

    // Before resolution every deposit is still owned by a user (and remains
    // withdrawable until the deadline); after resolution only the remaining
    // escrow is owed.
    let outstanding_user_liability = if market.resolved {
        market.remaining_escrow
    } else {
        total
    };

    let compatible = assert_market_conservation(&market).is_ok()
        && outstanding_user_liability >= 0
        && outstanding_user_liability <= total;

    Ok(MigrationCompatibilityReport {
        version: MIGRATION_REPORT_VERSION,
        market_id,
        state,
        resolved: market.resolved,
        result: market.result,
        pool_a: market.pool_a,
        pool_b: market.pool_b,
        remaining_escrow: market.remaining_escrow,
        outstanding_user_liability,
        winner_claims: market.winner_claims,
        compatible,
    })
}

/// Queue an oracle rotation. The current oracle must authorize — there is no
/// separate owner role on the squad pool. The change is delayed so depositors
/// have notice before settlement authority moves.
pub fn queue_oracle(env: &Env, new_oracle: Address) -> Result<(), Error> {
    storage::oracle(env)?.require_auth();
    let executable_at = env
        .ledger()
        .timestamp()
        .checked_add(ORACLE_TIMELOCK_SECONDS)
        .ok_or(Error::Overflow)?;

    storage::set_pending_oracle(
        env,
        &PendingOracle {
            next: new_oracle.clone(),
            executable_at,
        },
    );
    events::OracleQueued {
        next: new_oracle,
        executable_at,
    }
    .publish(env);
    Ok(())
}

pub fn cancel_oracle(env: &Env) -> Result<(), Error> {
    storage::oracle(env)?.require_auth();
    if storage::pending_oracle(env).is_none() {
        return Err(Error::NothingQueued);
    }
    storage::clear_pending_oracle(env);
    events::OracleCancelled { cancelled: true }.publish(env);
    Ok(())
}

/// Permissionless once the timelock has elapsed.
pub fn execute_oracle(env: &Env) -> Result<(), Error> {
    let queued = storage::pending_oracle(env).ok_or(Error::NothingQueued)?;
    if env.ledger().timestamp() < queued.executable_at {
        return Err(Error::Timelocked);
    }
    let previous = storage::oracle(env)?;
    storage::set_oracle(env, &queued.next);
    storage::clear_pending_oracle(env);
    events::OracleChanged {
        next: queued.next,
        previous,
    }
    .publish(env);
    Ok(())
}
