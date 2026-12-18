//! Value types for the squad pool. Mirrors `contracts/MimirSquad.sol`.

use soroban_sdk::{contracterror, contracttype, Address, Vec};

/// Version tag for the squad settlement manifest. Bump on any change to the
/// manifest's encoded layout so off-chain indexers can reject unknown shapes.
pub const SETTLEMENT_MANIFEST_VERSION: u32 = 1;

// ── Constants (mirror MimirSquad.sol) ────────────────────────────────────────

pub const SIDE_A: u32 = 1;
pub const SIDE_B: u32 = 2;
pub const RESULT_CANCELLED: u32 = 3;

pub const MAX_FEE_BPS: u32 = 1_000;
pub const MAX_PARTICIPANTS_PER_SIDE: u32 = 200;
/// Hard ceiling on the total number of members across **both** sides of a single
/// squad market.  This is distinct from [`MAX_PARTICIPANTS_PER_SIDE`], which
/// caps each side independently.  A squad may never have more than
/// `MAX_SQUAD_MEMBERS` unique addresses with an open position at any given time.
///
/// With two sides of 200 each the combined ceiling is 400, which equals 2 ×
/// [`MAX_PARTICIPANTS_PER_SIDE`] — the tightest consistent bound without further
/// restricting the per-side limit.
pub const MAX_SQUAD_MEMBERS: u32 = 400;
pub const MIN_DURATION: u64 = 600; // 10 minutes
pub const MAX_DURATION: u64 = 31_536_000; // 365 days

/// Maximum number of market ids accepted by `get_markets_batch` in a single call.
pub const MAX_BATCH_SIZE: u32 = 50;

/// Maximum number of entitlement records returned by `get_entitlements_page` in
/// a single call. A page is refused rather than truncated when `limit` exceeds
/// this, so a caller always knows the window it asked for was served whole.
pub const MAX_ENTITLEMENT_PAGE: u32 = 50;

/// Upper bound on the byte length of a market question.
///
/// The question is free text supplied by the captain and carried on the
/// `MarketCreated` event; it is bounded at the boundary rather than truncated,
/// so a rejected caller knows to shorten it. Mirrors
/// `mimir-market::MAX_METADATA_BYTES`.
pub const MAX_QUESTION_BYTES: u32 = 512;

pub const BPS_DIVISOR: i128 = 10_000;

/// Decimals of the escrow token. A Stellar Asset Contract exposes every classic
/// asset, Circle's USDC included, with exactly 7. Shares equal deposited atomic
/// units, so this is also the scale every share is read at off-chain;
/// `initialize` refuses a token that reports any other.
pub const USDC_DECIMALS: u32 = 7;

/// A queued oracle rotation cannot take effect before this much time passes.
pub const ORACLE_TIMELOCK_SECONDS: u64 = 172_800; // 2 days

/// A queued fee-recipient rotation cannot take effect before this much time passes.
pub const FEE_RECIPIENT_TIMELOCK_SECONDS: u64 = 172_800; // 2 days

// ── Storage shapes ───────────────────────────────────────────────────────────

/// A queued oracle rotation, executable once `executable_at` has passed.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PendingOracle {
    pub next: Address,
    pub executable_at: u64,
}

/// A queued fee-recipient rotation, executable once `executable_at` has passed.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PendingFeeRecipient {
    pub next: Address,
    pub executable_at: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Market {
    pub captain: Address,
    pub deadline: u64,
    pub fee_bps: u32,
    /// `0` until resolved, then SIDE_A / SIDE_B / RESULT_CANCELLED.
    pub result: u32,
    pub resolved: bool,
    pub pool_a: i128,
    pub pool_b: i128,
    pub remaining_escrow: i128,
    pub participants_a: u32,
    pub participants_b: u32,
    pub winner_claims: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ClaimResult {
    pub gross: i128,
    pub fee: i128,
    pub net: i128,
}

/// Explicit claim state for a wallet's position in a squad market.
///
/// Distinguishes the states that were previously collapsed into a zero amount:
/// a wallet with no position, a wallet whose share is claimable right now, and
/// a wallet whose payout has already been claimed.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ClaimStatus {
    /// The wallet has no position in the market (read-only path, no error).
    NoPosition,
    /// The wallet has a claimable payout of `net` atomic units.
    Claimable(i128),
    /// The wallet's payout has already been claimed.
    AlreadyClaimed,
}

/// One participant's read-only entitlement in a squad market.
///
/// Amounts are exact integer USDC atomic units, computed by the same helpers
/// `claim` uses, so a record never disagrees with the payout it previews.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ParticipantEntitlement {
    pub participant: Address,
    pub side: u32,
    /// Deposited amount on this side, before any payout.
    pub principal: i128,
    /// Gross payout the participant would receive, before fees.
    pub gross: i128,
    /// Fee charged on profit only.
    pub fee: i128,
    /// Amount the participant would receive: `gross - fee`.
    pub net: i128,
    /// Whether the participant has already pulled this position.
    pub claimed: bool,
}

/// A paginated window into a squad market's participant entitlements.
///
/// `items` holds up to `limit` records starting at `offset`, ordered by side
/// (`SIDE_A` entries first, then `SIDE_B`), each side in deposit order.
/// `total` is the full roster length so a caller can detect the last page
/// without fetching an extra empty one.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EntitlementPage {
    pub items: Vec<ParticipantEntitlement>,
    /// Roster position of the first item returned, clamped to `total`.
    pub offset: u32,
    /// Total number of participants across both sides, not just this page.
    pub total: u32,
}

/// Refundable liabilities a cancellation of `market_id` would create.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CancelPreview {
    pub refund_a: i128,
    pub refund_b: i128,
}

/// Lifecycle class of a live squad pool as seen by the migration compatibility
/// report. Every pool falls in exactly one class, whether it has been upgraded
/// yet or not.
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PoolMigrationState {
    /// Not resolved: both sides still hold deposits, withdrawable pre-deadline.
    Unresolved = 0,
    /// Resolved as cancelled with refunds still unclaimed.
    Cancelled = 1,
    /// Resolved on a winning side with winner payouts still outstanding.
    PartiallyClaimed = 2,
    /// Resolved and fully drained: nothing is owed to anyone.
    Settled = 3,
}

/// Version tag for the migration compatibility report. Bump if the report's
/// shape changes so an operator can reject an unknown report.
pub const MIGRATION_REPORT_VERSION: u32 = 1;

/// Read-only compatibility snapshot for one live squad pool, used before and
/// after an upgrade.
///
/// `outstanding_user_liability` is the amount the pool still owes to users:
/// for an unresolved pool that is both pools (every deposit is still
/// withdrawable), for a resolved pool it is the remaining escrow. The report
/// never moves funds and never mutates state.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MigrationCompatibilityReport {
    pub version: u32,
    pub market_id: u64,
    pub state: PoolMigrationState,
    pub resolved: bool,
    pub result: u32,
    pub pool_a: i128,
    pub pool_b: i128,
    pub remaining_escrow: i128,
    pub outstanding_user_liability: i128,
    pub winner_claims: u32,
    /// `false` when the stored market breaks an accounting invariant (for
    /// example `remaining_escrow > pool_a + pool_b`, or a negative balance).
    /// A report is still returned so an operator can see the corruption, but
    /// an incompatible pool must not be migrated as-is.
    pub compatible: bool,
}

/// Read-only settlement readiness for one market: whether it is already
/// resolved, whether the oracle may resolve it now, whether pre-deadline
/// withdrawals are still open, and the escrow still owed to winners.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SettlementReadiness {
    pub resolved: bool,
    pub oracle_ready: bool,
    pub withdrawal_open: bool,
    pub remaining_escrow: i128,
}

/// The policy limits `create_market` enforces, so clients can read them
/// instead of probing live calls for failures.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SquadLimits {
    pub max_fee_bps: u32,
    pub min_duration: u64,
    pub max_duration: u64,
    pub max_question_bytes: u32,
}

/// Versioned, digest-bound settlement manifest. Binds the winning side, fee
/// policy and pool totals so that every claim order can be checked against a
/// single commitment, and so integer conservation (`pool_a + pool_b ==
/// winners_payout_gross + fee_total + residual`) is verifiable exactly.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SettlementManifest {
    pub version: u32,
    pub result: u32,
    pub fee_bps: u32,
    pub pool_a: i128,
    pub pool_b: i128,
    pub liability_total: i128,
    pub digest: soroban_sdk::BytesN<32>,
}

// ── Errors ───────────────────────────────────────────────────────────────────

/// Storage schema version of the squad pool contract, exposed to indexers so
/// they can refuse to interpret storage written under an unsupported layout.
/// Bump only together with a storage migration.
pub const SCHEMA_VERSION: u32 = 1;

/// Lowest schema version an indexer built against this descriptor will accept.
pub const MIN_SUPPORTED_SCHEMA_VERSION: u32 = 1;

/// Bounded compatibility descriptor returned to indexers.
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct SchemaDescriptor {
    pub schema_version: u32,
    pub min_supported_version: u32,
    /// Decimals of the atomic USDC unit every amount in storage is denominated in.
    pub usdc_decimals: u32,
}

#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq, Ord, PartialOrd)]
#[repr(u32)]
pub enum Error {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    ZeroAddress = 3,
    EmptyQuestion = 4,
    BadDeadline = 5,
    FeeCapExceeded = 6,
    MarketNotFound = 7,
    MarketClosed = 8,
    BadSide = 9,
    ZeroAmount = 10,
    SideFull = 11,
    Locked = 12,
    BadAmount = 13,
    NotOracle = 14,
    NotResolvable = 15,
    BadResult = 16,
    EmptyWinner = 17,
    NotClaimable = 18,
    NotWinner = 19,
    AlreadyClaimed = 20,
    NotFeeRecipient = 21,
    NoFees = 22,
    UnsupportedToken = 23,
    Overflow = 24,
    UnsupportedDecimals = 25,
    ConservationViolation = 26,
    /// The market question exceeded `MAX_QUESTION_BYTES`. Refused rather than
    /// truncated.
    QuestionTooLong = 27,
    /// All [`MAX_SQUAD_MEMBERS`] slots across both sides have been filled.
    /// Distinct from [`Error::SideFull`], which fires when a single side reaches
    /// [`MAX_PARTICIPANTS_PER_SIDE`].  A new depositor is rejected once
    /// `participants_a + participants_b == MAX_SQUAD_MEMBERS` even if the target
    /// side still has room.
    SquadFull = 28,
    /// A payout could not be delivered because the token transfer trapped
    /// (frozen or deauthorized trustline). The amount is parked, not lost:
    /// `claim` succeeds and holds it, `claim_parked_payout` retries it.
    PayoutParked = 29,
    /// `cancel_market` was called on a market that is already resolved or
    /// cancelled.
    AlreadyResolved = 30,
    /// `cancel_oracle` / `execute_oracle` found no queued oracle rotation.
    NothingQueued = 31,
    /// `execute_oracle` was called before the rotation's timelock elapsed.
    Timelocked = 32,
    /// `get_markets_batch` was called with more than `MAX_BATCH_SIZE` ids. Refused before reading storage.
    BatchTooLarge = 33,
    /// `cancel_fee_recipient` / `execute_fee_recipient` found no queued
    /// fee-recipient rotation.
    NoFeeRecipientQueued = 34,
    /// The settlement manifest version is not supported by this contract.
    UnsupportedManifestVersion = 35,
    /// The settlement manifest digest does not match the bound market state.
    ManifestDigestMismatch = 36,
    /// A squad withdrawal was refused because the depositor has no position
    /// in the pool. Distinct from `InsufficientUnlocked` and `IncompatibleState`.
    NoPosition = 37,
    /// A squad withdrawal was refused because the requested amount exceeds the
    /// depositor's unlocked balance.
    InsufficientUnlocked = 38,
    /// A squad withdrawal was refused because the pool is in a state that does
    /// not permit withdrawals (e.g. resolved or cancelled).
    IncompatibleState = 39,
    /// A client requested a schema interpretation this contract does not
    /// support. Rejected rather than silently misread.
    UnsupportedSchemaVersion = 40,
    /// `get_entitlements_page` was called with a `limit` above
    /// [`MAX_ENTITLEMENT_PAGE`]. Refused before reading any entitlement.
    PageTooLarge = 41,
}
