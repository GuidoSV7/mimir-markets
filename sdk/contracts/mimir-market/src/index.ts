import { Buffer } from "buffer";
import { Address } from "@stellar/stellar-sdk";
import {
  AssembledTransaction,
  Client as ContractClient,
  ClientOptions as ContractClientOptions,
  MethodOptions,
  Result,
  Spec as ContractSpec,
} from "@stellar/stellar-sdk/contract";
import type {
  u32,
  i32,
  u64,
  i64,
  u128,
  i128,
  u256,
  i256,
  Option,
  Timepoint,
  Duration,
} from "@stellar/stellar-sdk/contract";
export * from "@stellar/stellar-sdk";
export * as contract from "@stellar/stellar-sdk/contract";
export * as rpc from "@stellar/stellar-sdk/rpc";

if (typeof window !== "undefined") {
  //@ts-ignore Buffer exists
  window.Buffer = window.Buffer || Buffer;
}





export interface Claim {
  category: string;
  /**
 * How many challengers have pulled their settlement. The last one absorbs
 * whatever `remaining_escrow` is left, so truncation dust is never stranded.
 */
challenger_claims: u32;
  challenger_count: u32;
  confidence: u32;
  context_hash: Buffer;
  counter_position: string;
  created_at: u64;
  creator: string;
  creator_position: string;
  creator_stake: i128;
  deadline: u64;
  evidence_hash: Option<Buffer>;
  fees: FeeSnapshot;
  market: MarketConfig;
  parent_id: u64;
  question: string;
  /**
 * Escrow still owed to challengers after resolution. Seeded by
 * `resolve_claim` and drawn down by each `claim_challenger_payout`, so the
 * contract can never pay out more than it took in.
 */
remaining_escrow: i128;
  reserved_creator_liability: i128;
  resolution_summary: string;
  resolution_url: string;
  /**
 * Monotonic revision of this claim's stored state. Creation starts at 1
 * and every successful lifecycle mutation increments it, so a reviewer can
 * pin an expected revision before submitting a guarded change.
 */
revision: u32;
  state: ClaimState;
  total_challenger_stake: i128;
  winner_side: WinnerSide;
}

export const Errors = {
  1: {message:"AlreadyInitialized"},
  2: {message:"NotInitialized"},
  3: {message:"NotOwner"},
  4: {message:"NotOracle"},
  5: {message:"FeeCapExceeded"},
  6: {message:"FeeNeedsRecipient"},
  7: {message:"NothingQueued"},
  8: {message:"Timelocked"},
  9: {message:"StakeTooSmall"},
  10: {message:"DeadlineInPast"},
  11: {message:"EmptyQuestion"},
  12: {message:"ClaimNotFound"},
  13: {message:"ClaimNotOpen"},
  14: {message:"SelfChallenge"},
  15: {message:"AlreadyChallenged"},
  16: {message:"ClaimFull"},
  17: {message:"ChallengeWindowClosed"},
  18: {message:"InvalidInviteKey"},
  19: {message:"DuelNeedsEqualStake"},
  20: {message:"InsufficientCreatorLiquidity"},
  21: {message:"ClaimNotActive"},
  22: {message:"NotYetExpired"},
  23: {message:"InvalidVerdict"},
  24: {message:"NotCreator"},
  25: {message:"NothingToWithdraw"},
  26: {message:"NoFees"},
  27: {message:"PayoutExceedsEscrow"},
  28: {message:"UnsupportedToken"},
  29: {message:"Overflow"},
  30: {message:"InviteKeyTooLong"},
  31: {message:"ZeroStake"},
  32: {message:"ClaimNotResolved"},
  33: {message:"NotAChallenger"},
  34: {message:"AlreadyClaimedPayout"},
  35: {message:"ChallengersDidNotWin"},
  36: {message:"UnsupportedDecimals"},
  37: {message:"InvalidConfidence"},
  /**
   * `cancel_claim` refused because the claim still holds counterparty funds
   * or a reserved creator liability: challengers have funded this market, so
   * it belongs to settlement, not to a creator refund.
   */
  38: {message:"ClaimHasActiveClaims"},
  /**
   * Escrow could not back the cancellation refund at the moment of the call.
   * The refund is never minted; the claim stays untouched and the creator
   * can retry once the contract is solvent again.
   */
  39: {message:"RefundNotEscrowed"},
  /**
   * A verdict carried an encoding version this contract cannot decode. The
   * verdict is refused rather than reinterpreted, so resolution fails closed
   * and the claim is left untouched.
   */
  40: {message:"UnsupportedVerdictVersion"},
  /**
   * A single claim metadata string exceeded `MAX_METADATA_BYTES`. The
   * claim is refused rather than silently truncated, so what is stored is
   * always exactly what the caller supplied.
   */
  41: {message:"MetadataTooLong"},
  /**
   * The claim's combined metadata exceeded `MAX_CLAIM_METADATA_BYTES`. No
   * stake is pulled and no storage is written for a claim over the budget.
   */
  42: {message:"ClaimMetadataTooLong"},
  /**
   * The parent claim referenced by `parent_id` does not exist.
   */
  43: {message:"ParentClaimNotFound"},
  /**
   * The parent claim is not in a state that allows creating a rematch.
   */
  44: {message:"ParentClaimInvalidState"},
  /**
   * The parent claim has already been used for a rematch (no duplicate rematches).
   */
  45: {message:"ParentClaimAlreadyRematched"},
  /**
   * `get_claims_batch` was called with more than `MAX_BATCH_SIZE` ids. The
   * whole call is refused before any storage is read.
   */
  46: {message:"BatchTooLarge"},
  /**
   * A claim's escrow bookkeeping broke an accounting invariant (negative
   * escrow or stake, liability above stake, or more escrow than was taken
   * in). The write is refused so the contract never records an impossible
   * state.
   */
  47: {message:"ConservationViolation"},
  /**
   * A queued fee-policy change was approved against a revision that is no
   * longer the active policy. The stale change is rejected and the active
   * policy and all balances are left untouched.
   */
  48: {message:"StaleFeePolicyRevision"},
  /**
   * An ownership or governance action was refused while the market is
   * paused, so pause cannot be used to strand already-committed funds.
   */
  49: {message:"Paused"},
  /**
   * `get_claim_history` was asked for more than `MAX_HISTORY_PAGE_SIZE`
   * transitions in one page. Refused before any storage is read.
   */
  50: {message:"HistoryPageTooLarge"},
  /**
   * The required payout rounding policy is unsupported. Use a supported
   * preview version before submitting a pull; no funds or state are changed.
   */
  51: {message:"UnsupportedRoundingPolicyVersion"}
}


/**
 * An oracle verdict carrying its own encoding version.
 * 
 * `version` is an explicit discriminant, not an inference: a reader that does
 * not know a version must refuse the verdict rather than reinterpret its
 * fields. `side` is the decision as encoded under that version. `None` is
 * never a settled verdict, so it is rejected by [`Verdict::decode`] at both
 * write and read time.
 */
export interface Verdict {
  side: WinnerSide;
  version: u32;
}


export interface FeePolicy {
  agent_owner_fee_bps: u32;
  platform_fee_bps: u32;
  platform_recipient: Option<string>;
  /**
 * Monotonic revision of the effective fee policy. Bumped on every
 * successful `execute_fee_policy`, so a recipient rotation leaves an
 * auditable trail of which policy (and which recipient) was in force.
 */
revision: u64;
}


export interface Challenger {
  address: string;
  /**
 * Set once this challenger has pulled their settlement. Held on the roster
 * entry rather than in a side map so `get_challenger_list` can report claim
 * status without an extra read per challenger.
 */
claimed: boolean;
  stake: i128;
}

export enum ClaimState {
  Open = 0,
  Active = 1,
  Resolved = 2,
  Cancelled = 3,
}

export enum WinnerSide {
  None = 0,
  Creator = 1,
  Challengers = 2,
  Draw = 3,
  Unresolvable = 4,
}


/**
 * Copied onto each claim at creation and never mutated afterwards.
 */
export interface FeeSnapshot {
  agent_owner_fee_bps: u32;
  agent_owner_recipient: Option<string>;
  platform_fee_bps: u32;
  platform_recipient: Option<string>;
}


/**
 * What a challenger would receive from `claim_challenger_payout`, without
 * performing it.
 */
export interface PayoutQuote {
  claimed: boolean;
  fee: i128;
  gross: i128;
  net: i128;
}


export interface ClaimFeeView {
  agent_owner_fee_bps: u32;
  agent_owner_recipient: Option<string>;
  context_hash: Buffer;
  platform_fee_bps: u32;
  platform_recipient: Option<string>;
}


/**
 * Mirrors `MimirV2.CreateParams`. Grouped into a struct for the same reason the
 * Solidity did: the argument list is otherwise unwieldy.
 */
export interface CreateParams {
  /**
 * `None` when the market is not attributed to an agent.
 */
agent_owner_recipient: Option<string>;
  category: string;
  challenger_payout_bps: u32;
  context_hash: Buffer;
  counter_position: string;
  creator_position: string;
  deadline: u64;
  handicap_line: string;
  invite_key: Option<string>;
  is_private: boolean;
  market_type: string;
  max_challengers: u32;
  odds_mode: string;
  parent_id: u64;
  question: string;
  resolution_url: string;
  settlement_rule: string;
  stake_amount: i128;
}


export interface MarketConfig {
  challenger_payout_bps: u32;
  handicap_line: string;
  invite_key_hash: Option<Buffer>;
  is_private: boolean;
  market_type: string;
  max_challengers: u32;
  odds_mode: string;
  settlement_rule: string;
}


/**
 * Completeness and aggregate liability for a payout preview across claim history.
 * 
 * When claim history is read across a paginated window, truncated slice, or
 * sparse set of IDs, the preview aggregates liabilities across observed claims
 * while explicitly reporting whether all observations were accounted for.
 * 
 * Invariant: `verified_total_liability` is `Some(amount)` ONLY when
 * `is_complete` is true (`missing_observations == 0` and not truncated).
 * An incomplete aggregate is NEVER presented as a verified total liability.
 */
export interface PayoutPreview {
  /**
 * Aggregate fees across observed claims.
 */
aggregate_fees: i128;
  /**
 * Aggregate gross payouts across observed claims.
 */
aggregate_gross: i128;
  /**
 * Aggregate liability computed across all observed claims in the window/slice.
 */
aggregate_liability: i128;
  /**
 * Aggregate net payouts across observed claims.
 */
aggregate_net: i128;
  /**
 * True ONLY if all claims in history were observed and accounted for.
 */
is_complete: boolean;
  /**
 * True if the history slice was truncated by offset or limit.
 */
is_truncated: boolean;
  /**
 * Number of unobserved claims (either truncated beyond the window or
 * missing from storage). Marked explicitly so callers can detect omissions.
 */
missing_observations: u32;
  /**
 * Number of claims successfully observed and included in this preview.
 */
observed_count: u32;
  /**
 * Total number of claims in the creator's history or requested scope.
 */
total_claims: u32;
  /**
 * Verified total liability across full claim history. Populated (`Some`)
 * ONLY when the preview is complete (no truncation, no missing observations).
 * `None` when the preview is incomplete so an incomplete aggregate is never
 * presented as a verified total liability.
 */
verified_total_liability: Option<i128>;
}


export interface PendingOracle {
  executable_at: u64;
  next: string;
}


export interface PlatformStats {
  balance: i128;
  fees_accrued: i128;
  fees_claimed: i128;
  resolved: u64;
  total_claims: u64;
}

/**
 * Outcome of validating a rematch child's link to its parent claim, cached
 * under `DataKey::RematchParent(parent_id, child_id)`.
 */
export enum RematchStatus {
  Linked = 0,
  ParentNotFound = 1,
  ParentInvalidState = 2,
  ParentAlreadyRematched = 3,
}


/**
 * A paginated window into a claim's challenger roster.
 * 
 * `items` holds up to `limit` entries starting at `offset`.
 * `total` is the total roster length so callers can tell when they have read
 * the last page without fetching an extra empty one.
 */
export interface ChallengerPage {
  /**
 * The slice of challengers for this page.
 */
items: Array<Challenger>;
  /**
 * Roster position of the first item returned (mirrors the caller's
 * `offset` argument for safe cursor book-keeping).
 */
offset: u32;
  /**
 * Total number of challengers in this claim (not just this page).
 */
total: u32;
}


/**
 * What a read-only preflight of a claim transition would return.
 * 
 * The two booleans separate the two questions a caller needs answered:
 * 
 * - `lifecycle_ok` — is the claim, as currently stored, structurally
 * eligible for resolution (state + deadline)? This is the exact check
 * `resolve_claim_versioned` performs, extracted so the two cannot drift.
 * - `requires_oracle_auth` — will a subsequent signed submission also
 * require the oracle's authorization? Purely informational: `true` never
 * means the submission will succeed, only that the signer is required.
 * - `constraints_ok` — are the public, non-state constraints satisfied
 * (a bounded resolution summary will fit, etc.)? Empty for callers that
 * have no candidate payload, `false` only when a candidate payload would
 * be rejected.
 * 
 * `eligible == lifecycle_ok && constraints_ok` — a convenience so a caller
 * does not have to re-derive it.
 * 
 * **Read-only.** No `require_auth`, no storage write, no TTL bump, no event.
 */
export interface ClaimPreflight {
  constraints_ok: boolean;
  eligible: boolean;
  lifecycle_ok: boolean;
  missing_reasons: Array<PreflightReason>;
  requires_oracle_auth: boolean;
}


/**
 * Canonical export of the fields that define what a claim asks.
 * `source_commitment` is the claim's on-chain `context_hash`: the bytes
 * the creator committed to at creation, not the mutable resolution URL.
 * 
 * `digest` commits to exactly the three public inputs above. Its encoding is
 * documented on `util::claim_statement_digest` so any client can recompute it
 * from the exported fields without trusting the contract's answer.
 */
export interface ClaimStatement {
  deadline: u64;
  digest: Buffer;
  question: string;
  source_commitment: Buffer;
}


/**
 * Bounded, versioned snapshot of the contract's resource and policy limits,
 * so clients can read them instead of probing live calls for failures.
 */
export interface ContractLimits {
  fee_timelock_seconds: u64;
  max_batch_size: u32;
  max_challengers: u32;
  max_claim_metadata_bytes: u32;
  max_invite_key_bytes: u32;
  max_metadata_bytes: u32;
  max_total_fee_bps: u32;
  oracle_timelock_seconds: u64;
  version: u32;
}

/**
 * What a recorded claim transition did.
 */
export enum TransitionKind {
  Created = 0,
  Challenged = 1,
  Resolved = 2,
  Cancelled = 3,
  Expired = 4,
}


/**
 * One recorded claim transition.
 * 
 * `(claim_id, seq)` is the transition's stable identity: `seq` is assigned
 * once, strictly increasing per claim from 1, and never reused or rewritten,
 * so a reference handed out today still names the same transition after any
 * number of later transitions.
 * 
 * Amounts are integer USDC atomic units (7 decimals). `amount` is the stake
 * escrowed for `Created`/`Challenged`, the refund for `Cancelled`/`Expired`,
 * and `0` for `Resolved` (settlement amounts stay on the claim and its
 * payout events).
 */
export interface ClaimTransition {
  /**
 * Creator, challenger or oracle that authorized the transition. `None`
 * for the permissionless `transition_deadline`.
 */
actor: Option<string>;
  amount: i128;
  claim_id: u64;
  from_state: ClaimState;
  kind: TransitionKind;
  ledger: u32;
  seq: u32;
  timestamp: u64;
  to_state: ClaimState;
  /**
 * Decoded verdict for `Resolved`; `WinnerSide::None` otherwise.
 */
winner_side: WinnerSide;
}

/**
 * Rounding semantics applied by `fees::quote_fees` and `fees::apply_fees`.
 */
export enum FeeRoundingMode {
  FloorPerLegParticipantRemainder = 0,
}

/**
 * Why a claim transition would be refused.
 * 
 * Structural eligibility is separated from signed execution: this enum names
 * only what is wrong *now* with the claim as observed on chain. It says
 * nothing about whether a subsequent signed `resolve_claim` would succeed
 * (the oracle still has to authorize it, and the verdict still has to
 * validate) — see [`ClaimPreflight::requires_oracle_auth`].
 */
export enum PreflightReason {
  NotActive = 0,
  NotYetExpired = 1,
  ClaimNotFound = 2,
}


/**
 * Per-claim history head, stored once per claim under
 * `DataKey::ClaimHistoryHead(claim_id)`.
 */
export interface ClaimHistoryHead {
  /**
 * `true` when seq 1 is the claim's `Created` transition. `false` when
 * recording started on a claim that already existed before history was
 * tracked: transitions before seq 1 were never indexed on chain.
 */
from_genesis: boolean;
  /**
 * Sequence number of the newest recorded transition (0 = none yet).
 */
latest_seq: u32;
}


/**
 * One bounded page of a claim's transition history.
 * 
 * Incomplete history is always explicit, never implied by an empty or short
 * page:
 * * `next_cursor` is `Some(c)` when transitions after this page exist;
 * pass `c` back as `cursor` to continue. `None` means the page reached
 * `latest_seq` as of this read.
 * * `from_genesis == false` means transitions before seq 1 were never
 * recorded on chain (the claim predates history tracking); reconstruct
 * them from contract events / the read index instead.
 * * `missing_seq == Some(s)` means entry `s` should exist but could not be
 * read (its persistent entry was archived). The page stops BEFORE `s`
 * rather than skipping it; `next_cursor` is then `Some(s)` (when later
 * entries exist) so a caller may explicitly step past the gap.
 */
export interface ClaimHistoryPage {
  claim_id: u64;
  /**
 * The `cursor` this page was read after (echoed for book-keeping).
 */
cursor: u32;
  from_genesis: boolean;
  items: Array<ClaimTransition>;
  latest_seq: u32;
  missing_seq: Option<u32>;
  next_cursor: Option<u32>;
}


export interface PendingFeePolicy {
  agent_owner_fee_bps: u32;
  executable_at: u64;
  platform_fee_bps: u32;
  platform_recipient: Option<string>;
  /**
 * Revision the queued policy will take effect as. Fixed at queue time so
 * a later queue cannot silently overwrite an in-flight transition's
 * identity.
 */
revision: u64;
}


/**
 * Liability status for a specific recipient class.
 */
export interface FeeClassLiability {
  accrued: i128;
  claimed: i128;
  collectible: i128;
  recipient_class: FeeRecipientClass;
}

/**
 * Known recipient class for fee liabilities.
 */
export enum FeeRecipientClass {
  Platform = 1,
  AgentOwner = 2,
}


/**
 * Aggregate summary of fee liabilities across all markets, partitioned by
 * known recipient class and strictly separated from user principal in custody.
 */
export interface FeeLiabilitySummary {
  agent_owner_accrued: i128;
  agent_owner_claimed: i128;
  agent_owner_collectible: i128;
  platform_accrued: i128;
  platform_claimed: i128;
  platform_collectible: i128;
  total_collectible_fees: i128;
  total_withdrawable: i128;
  user_principal: i128;
}


/**
 * Versioned preview envelope. The legacy PayoutQuote encoding stays unchanged.
 */
export interface VersionedPayoutQuote {
  quote: PayoutQuote;
  rounding_policy_version: u32;
}


/**
 * Bounded fee-policy compatibility descriptor for generated clients.
 * 
 * Returned by `get_fee_policy_compatibility` in O(1) instance storage reads so
 * generated clients and indexers can verify supported policy fields, hard
 * caps, timelock, escrow scale, rounding semantics, and live/pending policy
 * revision without mutating state.
 */
export interface FeePolicyCompatibility {
  bps_divisor: i128;
  current_revision: u64;
  current_total_fee_bps: u32;
  exact_usdc_escrow: boolean;
  fee_timelock_seconds: u64;
  has_pending_policy: boolean;
  max_total_fee_bps: u32;
  min_stake: i128;
  profit_only: boolean;
  pull_based_payouts: boolean;
  rounding_mode: FeeRoundingMode;
  schema_version: u32;
  supported_fields: Array<string>;
  usdc_decimals: u32;
}


/**
 * Read-only descriptor of the currently approved oracle resolution and claim
 * expiration policy enforced on chain.
 */
export interface ResolutionExpirationPolicy {
  /**
 * Whether an `Active` claim auto-expires or refunds without oracle
 * resolution.
 */
active_claim_auto_expires: boolean;
  /**
 * Anti-sniping buffer (seconds) before `deadline` during which new
 * challenges are rejected (`CHALLENGE_LOCK_SECONDS`).
 */
challenge_lock_seconds: u64;
  /**
 * Maximum valid oracle confidence score (`MAX_CONFIDENCE`, 0..=100).
 */
max_confidence: u32;
  /**
 * Whether an unchallenged `Open` claim at or after `deadline` can be
 * permissionlessly cancelled via `transition_deadline` with full creator
 * refund.
 */
open_claim_expiry_cancels: boolean;
  /**
 * Whether active claims can only be resolved by the configured oracle.
 */
oracle_only_resolution: boolean;
  /**
 * Timelock delay (seconds) for rotating the oracle (`ORACLE_TIMELOCK_SECONDS`).
 */
oracle_timelock_seconds: u64;
  /**
 * Post-deadline resolution expiration window in seconds.
 * `0` indicates no post-deadline expiry / no permissionless timeout
 * fallback for active claims; oracle resolution remains authoritative.
 */
resolution_expiry_seconds: u64;
  /**
 * Currently supported on-chain verdict encoding version (`VERDICT_VERSION_V1`).
 */
verdict_version: u32;
}






























export type DataKey = {tag: "Init", values: void} | {tag: "Owner", values: void} | {tag: "Oracle", values: void} | {tag: "Usdc", values: void} | {tag: "Policy", values: void} | {tag: "Pending", values: void} | {tag: "PendingPolicyBaseRevision", values: void} | {tag: "PendingOracle", values: void} | {tag: "ClaimCount", values: void} | {tag: "TotalResolved", values: void} | {tag: "FeesAccrued", values: void} | {tag: "FeesClaimed", values: void} | {tag: "PlatformFeesAccrued", values: void} | {tag: "PlatformFeesClaimed", values: void} | {tag: "AgentOwnerFeesAccrued", values: void} | {tag: "AgentOwnerFeesClaimed", values: void} | {tag: "TotalWithdrawable", values: void} | {tag: "Claim", values: readonly [u64]} | {tag: "Challengers", values: readonly [u64]} | {tag: "Verdict", values: readonly [u64]} | {tag: "Withdrawable", values: readonly [string]} | {tag: "ClaimedFees", values: readonly [string]} | {tag: "AccruedPlatform", values: readonly [string]} | {tag: "AccruedAgentOwner", values: readonly [string]} | {tag: "Accrued", values: readonly [string]} | {tag: "RematchParent", values: readonly [u64, u64]} | {tag: "CreatorClaims", values: readonly [string, u32]} | {tag: "CreatorClaimCount", values: readonly [string]} | {tag: "ClaimHistoryHead", values: readonly [u64]} | {tag: "ClaimHistoryEntry", values: readonly [u64, u32]};

export interface Client {
  /**
   * Construct and simulate a get_usdc transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  get_usdc: (options?: MethodOptions) => Promise<AssembledTransaction<Result<string>>>

  /**
   * Construct and simulate a withdraw transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Solidity used `msg.sender`; Soroban has no equivalent for a top-level
   * call, so the beneficiary is an explicit argument that must authorize.
   */
  withdraw: ({who}: {who: string}, options?: MethodOptions) => Promise<AssembledTransaction<Result<i128>>>

  /**
   * Construct and simulate a get_claim transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  get_claim: ({claim_id}: {claim_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Result<Claim>>>

  /**
   * Construct and simulate a get_owner transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  get_owner: (options?: MethodOptions) => Promise<AssembledTransaction<Result<string>>>

  /**
   * Construct and simulate a claim_fees transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  claim_fees: ({who}: {who: string}, options?: MethodOptions) => Promise<AssembledTransaction<Result<i128>>>

  /**
   * Construct and simulate a get_oracle transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  get_oracle: (options?: MethodOptions) => Promise<AssembledTransaction<Result<string>>>

  /**
   * Construct and simulate a initialize transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Constructor equivalent, callable once.
   */
  initialize: ({owner, oracle, usdc_token, platform_fee_bps, agent_owner_fee_bps, platform_recipient}: {owner: string, oracle: string, usdc_token: string, platform_fee_bps: u32, agent_owner_fee_bps: u32, platform_recipient: Option<string>}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a get_verdict transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The claim's verdict with its explicit encoding version.
   * 
   * Refuses with `Error::UnsupportedVerdictVersion` if the stored verdict was
   * written by an encoding this contract does not understand, and with
   * `Error::ClaimNotResolved` if the claim has not been resolved.
   */
  get_verdict: ({claim_id}: {claim_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Result<Verdict>>>

  /**
   * Construct and simulate a cancel_claim transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  cancel_claim: ({claim_id}: {claim_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a create_claim transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  create_claim: ({creator, params}: {creator: string, params: CreateParams}, options?: MethodOptions) => Promise<AssembledTransaction<Result<u64>>>

  /**
   * Construct and simulate a queue_oracle transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  queue_oracle: ({new_oracle}: {new_oracle: string}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a cancel_oracle transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  cancel_oracle: (options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a resolve_claim transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  resolve_claim: ({claim_id, winner_side, summary, confidence, evidence_hash}: {claim_id: u64, winner_side: WinnerSide, summary: string, confidence: u32, evidence_hash: Buffer}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a execute_oracle transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Permissionless once the timelock has elapsed.
   */
  execute_oracle: (options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a get_claim_fees transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  get_claim_fees: ({claim_id}: {claim_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Result<ClaimFeeView>>>

  /**
   * Construct and simulate a get_fee_policy transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  get_fee_policy: (options?: MethodOptions) => Promise<AssembledTransaction<Result<FeePolicy>>>

  /**
   * Construct and simulate a challenge_claim transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  challenge_claim: ({challenger, claim_id, stake_amount, invite_key}: {challenger: string, claim_id: u64, stake_amount: i128, invite_key: Option<string>}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a preflight_claim transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Read-only preflight for a claim resolution (#779).
   * 
   * Returns structural eligibility (lifecycle + constraints) separately
   * from the "a signed submission will still need the oracle's auth"
   * signal. **Never mutates state**: no `require_auth`, no storage write,
   * no TTL bump, no event. Callers that want to know whether a later
   * `resolve_claim` *will succeed* must still treat a successful
   * preflight as necessary, not sufficient — `preflight_claim` says
   * nothing about the verdict the oracle would submit.
   */
  preflight_claim: ({claim_id}: {claim_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Result<ClaimPreflight>>>

  /**
   * Construct and simulate a get_accrued_fees transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  get_accrued_fees: ({who}: {who: string}, options?: MethodOptions) => Promise<AssembledTransaction<i128>>

  /**
   * Construct and simulate a get_claims_batch transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Batch-read up to [`MAX_BATCH_SIZE`] claims in one simulated call.
   * 
   * Returns a `Vec<Option<Claim>>` whose length equals `ids.len()`. Each slot
   * holds `Some(claim)` when the id exists, or `None` when it does not. The
   * slot positions mirror the input positions exactly, so callers can zip the
   * result against their id list without any bookkeeping:
   * 
   * ```text
   * ids    = [1, 999, 3]
   * result = [Some(claim_1), None, Some(claim_3)]
   * ```
   * 
   * # Behavior guarantees
   * 
   * - **Pure read.** No money, no auth, no state mutation. Safe to call from
   * any context, including unsigned simulation.
   * - **Position-stable.** The output length always equals the input length.
   * - **Non-panicking.** An unknown id yields `None`; it does not abort the
   * call or return an error for that slot.
   * - **Duplicate ids.** Each occurrence is resolved independently. Two slots
   * for the same id return the same `Claim` value, both `Some(…)`. This is
   * intentional: the function is idempotent and the on-chain state is the
   * same answer for both positions.
   * - **Challenger rosters exclud
   */
  get_claims_batch: ({ids}: {ids: Array<u64>}, options?: MethodOptions) => Promise<AssembledTransaction<Result<Array<Option<Claim>>>>>

  /**
   * Construct and simulate a get_verdict_side transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Convenience view returning only the decoded verdict side.
   */
  get_verdict_side: ({claim_id}: {claim_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Result<WinnerSide>>>

  /**
   * Construct and simulate a get_withdrawable transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  get_withdrawable: ({who}: {who: string}, options?: MethodOptions) => Promise<AssembledTransaction<i128>>

  /**
   * Construct and simulate a queue_fee_policy transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  queue_fee_policy: ({platform_fee_bps, agent_owner_fee_bps, platform_recipient}: {platform_fee_bps: u32, agent_owner_fee_bps: u32, platform_recipient: Option<string>}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a cancel_fee_policy transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  cancel_fee_policy: (options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a get_claim_history transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * One bounded page of a claim's transition history (#781), oldest first.
   * 
   * Each transition carries its stable identity `(claim_id, seq)`; `seq`
   * starts at 1 and is never reused, so a reference stays valid as new
   * transitions are appended. Returns transitions with `seq > cursor`
   * (`cursor = 0` for the first page; then the previous `next_cursor`).
   * 
   * Bounded: at most `MAX_HISTORY_PAGE_SIZE` (50) entries per call;
   * `limit = 0` means that maximum and a larger `limit` is refused with
   * `Error::HistoryPageTooLarge` before any storage read. The read opens one
   * entry per returned transition plus the claim's history head and never
   * the challenger roster, so its cost is O(page), not O(challengers).
   * 
   * Incomplete history is explicit: `next_cursor` is `Some` while later
   * transitions exist, `from_genesis == false` means transitions before
   * seq 1 were never recorded on chain (claim predates history tracking),
   * and `missing_seq` names an archived entry the page stopped at.
   * Unknown claim ids return `Error::ClaimNotFound`.
   */
  get_claim_history: ({claim_id, cursor, limit}: {claim_id: u64, cursor: u32, limit: u32}, options?: MethodOptions) => Promise<AssembledTransaction<Result<ClaimHistoryPage>>>

  /**
   * Construct and simulate a execute_fee_policy transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Permissionless once the timelock has elapsed.
   */
  execute_fee_policy: (options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a get_creator_claims transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Paginated list of claim ids created by `creator`, in creation order.
   * 
   * Returns up to `limit` ids starting at `offset` (0-based) together with
   * the creator's total claim count. An `offset` beyond the end of the index
   * returns an empty `Vec` with `total` set correctly.
   */
  get_creator_claims: ({creator, offset, limit}: {creator: string, offset: u32, limit: u32}, options?: MethodOptions) => Promise<AssembledTransaction<Result<readonly [Array<u64>, u32]>>>

  /**
   * Construct and simulate a get_pending_oracle transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  get_pending_oracle: (options?: MethodOptions) => Promise<AssembledTransaction<Option<PendingOracle>>>

  /**
   * Construct and simulate a get_platform_stats transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  get_platform_stats: (options?: MethodOptions) => Promise<AssembledTransaction<Result<PlatformStats>>>

  /**
   * Construct and simulate a transfer_ownership transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  transfer_ownership: ({new_owner}: {new_owner: string}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a get_challenger_list transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The roster, including each challenger's stake and whether they have
   * already pulled their settlement.
   */
  get_challenger_list: ({claim_id}: {claim_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Array<Challenger>>>

  /**
   * Construct and simulate a get_claim_statement transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Canonical statement for independent client verification.
   * 
   * Returns the public question, the immutable `context_hash` as
   * `source_commitment`, the deadline, and a v1 SHA-256 digest over exactly
   * those inputs. See `util::claim_statement_digest` for the byte encoding.
   * The statement is stable for the life of the claim, including after
   * challenge, resolution, or cancellation. Unknown ids fail with
   * `Error::ClaimNotFound`.
   */
  get_claim_statement: ({claim_id}: {claim_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Result<ClaimStatement>>>

  /**
   * Construct and simulate a get_contract_limits transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Versioned snapshot of the contract's resource limits, so clients can size
   * batch and pagination requests without probing live failures.
   * 
   * Response layout: `(version, max_batch_size)`. `version` is bumped whenever
   * the layout changes; existing fields keep their meaning across versions.
   */
  get_contract_limits: (options?: MethodOptions) => Promise<AssembledTransaction<Result<ContractLimits>>>

  /**
   * Construct and simulate a get_fee_liabilities transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Alias for get_fee_liability_summary matching generic query naming.
   */
  get_fee_liabilities: (options?: MethodOptions) => Promise<AssembledTransaction<Result<FeeLiabilitySummary>>>

  /**
   * Construct and simulate a transition_deadline transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  transition_deadline: ({claim_id}: {claim_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a get_challengers_page transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * A paginated window into the challenger roster.
   * 
   * Returns up to `limit` entries starting at `offset` (0-based).
   * `limit = 0` returns all entries from `offset` to the end of the roster —
   * identical to `get_challenger_list` when `offset = 0`.
   * 
   * The `ChallengerPage` response always carries `total` (full roster length)
   * so callers can detect the last page without issuing an extra empty fetch.
   * 
   * Neither `offset` nor `limit` can cause a panic: an `offset` beyond the
   * end of the roster returns an empty `items` slice with `total` set
   * correctly.
   */
  get_challengers_page: ({claim_id, offset, limit}: {claim_id: u64, offset: u32, limit: u32}, options?: MethodOptions) => Promise<AssembledTransaction<ChallengerPage>>

  /**
   * Construct and simulate a preview_claims_batch transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Preview payout aggregate and completeness for an explicit batch of claim ids.
   * 
   * Guards against over-sized batches with `Error::BatchTooLarge`.
   * Missing claims are marked as missing observations, setting `is_complete = false`
   * and leaving `verified_total_liability = None`.
   */
  preview_claims_batch: ({ids}: {ids: Array<u64>}, options?: MethodOptions) => Promise<AssembledTransaction<Result<PayoutPreview>>>

  /**
   * Construct and simulate a claim_payout_versioned transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Pull once using the same policy as a versioned preview. This retains the
   * legacy payout's authorization, fee accrual, dust and frozen-token fallback.
   */
  claim_payout_versioned: ({challenger, claim_id, required_version}: {challenger: string, claim_id: u64, required_version: u32}, options?: MethodOptions) => Promise<AssembledTransaction<Result<i128>>>

  /**
   * Construct and simulate a export_claim_statement transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Alias of `get_claim_statement`, named for callers that export a
   * statement to an indexer or worker.
   */
  export_claim_statement: ({claim_id}: {claim_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Result<ClaimStatement>>>

  /**
   * Construct and simulate a get_accrued_class_fees transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Return accrued, unclaimed fees for an individual address filtered by recipient class.
   */
  get_accrued_class_fees: ({who, recipient_class}: {who: string, recipient_class: FeeRecipientClass}, options?: MethodOptions) => Promise<AssembledTransaction<i128>>

  /**
   * Construct and simulate a get_pending_fee_policy transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  get_pending_fee_policy: (options?: MethodOptions) => Promise<AssembledTransaction<Option<PendingFeePolicy>>>

  /**
   * Construct and simulate a get_total_withdrawable transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Current total uncollected withdrawable balances parked across all users.
   */
  get_total_withdrawable: (options?: MethodOptions) => Promise<AssembledTransaction<i128>>

  /**
   * Construct and simulate a get_withdrawable_batch transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Batched withdrawable balances, position-stable with `addrs`.
   * 
   * Refuses the whole call with `Error::BatchTooLarge` above
   * `MAX_BATCH_SIZE`; unknown addresses return `0` in their slot.
   */
  get_withdrawable_batch: ({addrs}: {addrs: Array<string>}, options?: MethodOptions) => Promise<AssembledTransaction<Result<Array<i128>>>>

  /**
   * Construct and simulate a quote_payout_versioned transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Preview a payout only under the caller's explicitly required policy.
   * Unsupported versions are refused before reading the claim or roster.
   */
  quote_payout_versioned: ({claim_id, challenger, required_version}: {claim_id: u64, challenger: string, required_version: u32}, options?: MethodOptions) => Promise<AssembledTransaction<Result<VersionedPayoutQuote>>>

  /**
   * Construct and simulate a claim_challenger_payout transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Settle one challenger's winning or refunded position. Callable once per
   * challenger after resolution, and O(1) in the number of challengers, so a
   * market filled to MAX_CHALLENGERS can always be paid out in full.
   * 
   * `resolve_claim` deliberately does NOT loop over challengers: a Stellar
   * transaction is capped on its ledger-entry footprint, and paying ~100
   * challengers at once does not fit. Returns the net amount credited.
   */
  claim_challenger_payout: ({challenger, claim_id}: {challenger: string, claim_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Result<i128>>>

  /**
   * Construct and simulate a get_claim_market_config transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  get_claim_market_config: ({claim_id}: {claim_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Result<MarketConfig>>>

  /**
   * Construct and simulate a preview_creator_payouts transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Preview payout aggregate and completeness for a creator's claim history.
   * 
   * Reads up to `limit` claim ids starting at `offset` (0-based) from the
   * creator index, loading each claim and aggregating gross, fee, net and liability.
   * 
   * # Invariants
   * 
   * - **Explicit missing observations:** If the page is truncated (`limit < total`
   * or `offset > 0`) or any claim cannot be loaded, `missing_observations`
   * records the missing count explicitly and `is_complete` is `false`.
   * - **Never present incomplete aggregate as verified total liability:**
   * `verified_total_liability` is `Some(amount)` ONLY when `is_complete` is `true`.
   * When truncated or missing observations exist, `verified_total_liability` is `None`.
   */
  preview_creator_payouts: ({creator, offset, limit}: {creator: string, offset: u32, limit: u32}, options?: MethodOptions) => Promise<AssembledTransaction<Result<PayoutPreview>>>

  /**
   * Construct and simulate a quote_challenger_payout transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * What `claim_challenger_payout` would pay this challenger right now.
   */
  quote_challenger_payout: ({claim_id, challenger}: {claim_id: u64, challenger: string}, options?: MethodOptions) => Promise<AssembledTransaction<Result<PayoutQuote>>>

  /**
   * Construct and simulate a resolve_claim_versioned transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Versioned verdict entry point. Identical settlement semantics to
   * `resolve_claim`, but the oracle submits a `Verdict` carrying its explicit
   * encoding version. Unknown versions are refused with
   * `Error::UnsupportedVerdictVersion` and leave the claim untouched.
   */
  resolve_claim_versioned: ({claim_id, verdict, summary, confidence, evidence_hash}: {claim_id: u64, verdict: Verdict, summary: string, confidence: u32, evidence_hash: Buffer}, options?: MethodOptions) => Promise<AssembledTransaction<Result<void>>>

  /**
   * Construct and simulate a rounding_policy_version transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Read the current arithmetic policy without reading any claim or wallet.
   */
  rounding_policy_version: (options?: MethodOptions) => Promise<AssembledTransaction<u32>>

  /**
   * Construct and simulate a get_fee_liability_summary transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Return aggregate fee liabilities by known recipient class (Platform and AgentOwner)
   * alongside total collectible fees, user principal in custody, and total parked withdrawables.
   * Bounded O(1) query without iterating markets.
   */
  get_fee_liability_summary: (options?: MethodOptions) => Promise<AssembledTransaction<Result<FeeLiabilitySummary>>>

  /**
   * Construct and simulate a get_claim_statement_digest transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Digest-only view for callers that need just the canonical v1 digest
   * without marshalling the full statement.
   */
  get_claim_statement_digest: ({claim_id}: {claim_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Result<Buffer>>>

  /**
   * Construct and simulate a get_fee_liability_by_class transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Return fee liability for a specific known recipient class (Platform or AgentOwner).
   */
  get_fee_liability_by_class: ({recipient_class}: {recipient_class: FeeRecipientClass}, options?: MethodOptions) => Promise<AssembledTransaction<Result<FeeClassLiability>>>

  /**
   * Construct and simulate a get_fee_policy_compatibility transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Bounded fee-policy compatibility query for generated clients.
   * 
   * Pure read returning supported policy fields, hard caps, timelock,
   * USDC escrow scale, rounding semantics, and current/pending policy state.
   */
  get_fee_policy_compatibility: (options?: MethodOptions) => Promise<AssembledTransaction<Result<FeePolicyCompatibility>>>

  /**
   * Construct and simulate a get_resolution_expiration_policy transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Read-only descriptor of the currently approved oracle resolution and
   * claim expiration policy enforced by `claims` and `resolve`.
   * 
   * Pure read: requires no auth, touches no storage, moves no USDC, and
   * preserves oracle-only resolution and existing withdrawal rights.
   */
  get_resolution_expiration_policy: (options?: MethodOptions) => Promise<AssembledTransaction<ResolutionExpirationPolicy>>

}
export class Client extends ContractClient {
  static async deploy<T = Client>(
    /** Options for initializing a Client as well as for calling a method, with extras specific to deploying. */
    options: MethodOptions &
      Omit<ContractClientOptions, "contractId"> & {
        /** The hash of the Wasm blob, which must already be installed on-chain. */
        wasmHash: Buffer | string;
        /** Salt used to generate the contract's ID. Passed through to {@link Operation.createCustomContract}. Default: random. */
        salt?: Buffer | Uint8Array;
        /** The format used to decode `wasmHash`, if it's provided as a string. */
        format?: "hex" | "base64";
      }
  ): Promise<AssembledTransaction<T>> {
    return ContractClient.deploy(null, options)
  }
  constructor(public readonly options: ContractClientOptions) {
    super(
      new ContractSpec([ "AAAAAQAAAAAAAAAAAAAABUNsYWltAAAAAAAAGAAAAAAAAAAIY2F0ZWdvcnkAAAAQAAAAkkhvdyBtYW55IGNoYWxsZW5nZXJzIGhhdmUgcHVsbGVkIHRoZWlyIHNldHRsZW1lbnQuIFRoZSBsYXN0IG9uZSBhYnNvcmJzCndoYXRldmVyIGByZW1haW5pbmdfZXNjcm93YCBpcyBsZWZ0LCBzbyB0cnVuY2F0aW9uIGR1c3QgaXMgbmV2ZXIgc3RyYW5kZWQuAAAAAAARY2hhbGxlbmdlcl9jbGFpbXMAAAAAAAAEAAAAAAAAABBjaGFsbGVuZ2VyX2NvdW50AAAABAAAAAAAAAAKY29uZmlkZW5jZQAAAAAABAAAAAAAAAAMY29udGV4dF9oYXNoAAAD7gAAACAAAAAAAAAAEGNvdW50ZXJfcG9zaXRpb24AAAAQAAAAAAAAAApjcmVhdGVkX2F0AAAAAAAGAAAAAAAAAAdjcmVhdG9yAAAAABMAAAAAAAAAEGNyZWF0b3JfcG9zaXRpb24AAAAQAAAAAAAAAA1jcmVhdG9yX3N0YWtlAAAAAAAACwAAAAAAAAAIZGVhZGxpbmUAAAAGAAAAAAAAAA1ldmlkZW5jZV9oYXNoAAAAAAAD6AAAA+4AAAAgAAAAAAAAAARmZWVzAAAH0AAAAAtGZWVTbmFwc2hvdAAAAAAAAAAABm1hcmtldAAAAAAH0AAAAAxNYXJrZXRDb25maWcAAAAAAAAACXBhcmVudF9pZAAAAAAAAAYAAAAAAAAACHF1ZXN0aW9uAAAAEAAAALZFc2Nyb3cgc3RpbGwgb3dlZCB0byBjaGFsbGVuZ2VycyBhZnRlciByZXNvbHV0aW9uLiBTZWVkZWQgYnkKYHJlc29sdmVfY2xhaW1gIGFuZCBkcmF3biBkb3duIGJ5IGVhY2ggYGNsYWltX2NoYWxsZW5nZXJfcGF5b3V0YCwgc28gdGhlCmNvbnRyYWN0IGNhbiBuZXZlciBwYXkgb3V0IG1vcmUgdGhhbiBpdCB0b29rIGluLgAAAAAAEHJlbWFpbmluZ19lc2Nyb3cAAAALAAAAAAAAABpyZXNlcnZlZF9jcmVhdG9yX2xpYWJpbGl0eQAAAAAACwAAAAAAAAAScmVzb2x1dGlvbl9zdW1tYXJ5AAAAAAAQAAAAAAAAAA5yZXNvbHV0aW9uX3VybAAAAAAAEAAAAMtNb25vdG9uaWMgcmV2aXNpb24gb2YgdGhpcyBjbGFpbSdzIHN0b3JlZCBzdGF0ZS4gQ3JlYXRpb24gc3RhcnRzIGF0IDEKYW5kIGV2ZXJ5IHN1Y2Nlc3NmdWwgbGlmZWN5Y2xlIG11dGF0aW9uIGluY3JlbWVudHMgaXQsIHNvIGEgcmV2aWV3ZXIgY2FuCnBpbiBhbiBleHBlY3RlZCByZXZpc2lvbiBiZWZvcmUgc3VibWl0dGluZyBhIGd1YXJkZWQgY2hhbmdlLgAAAAAIcmV2aXNpb24AAAAEAAAAAAAAAAVzdGF0ZQAAAAAAB9AAAAAKQ2xhaW1TdGF0ZQAAAAAAAAAAABZ0b3RhbF9jaGFsbGVuZ2VyX3N0YWtlAAAAAAALAAAAAAAAAAt3aW5uZXJfc2lkZQAAAAfQAAAACldpbm5lclNpZGUAAA==",
        "AAAABAAAAAAAAAAAAAAABUVycm9yAAAAAAAAMwAAAAAAAAASQWxyZWFkeUluaXRpYWxpemVkAAAAAAABAAAAAAAAAA5Ob3RJbml0aWFsaXplZAAAAAAAAgAAAAAAAAAITm90T3duZXIAAAADAAAAAAAAAAlOb3RPcmFjbGUAAAAAAAAEAAAAAAAAAA5GZWVDYXBFeGNlZWRlZAAAAAAABQAAAAAAAAARRmVlTmVlZHNSZWNpcGllbnQAAAAAAAAGAAAAAAAAAA1Ob3RoaW5nUXVldWVkAAAAAAAABwAAAAAAAAAKVGltZWxvY2tlZAAAAAAACAAAAAAAAAANU3Rha2VUb29TbWFsbAAAAAAAAAkAAAAAAAAADkRlYWRsaW5lSW5QYXN0AAAAAAAKAAAAAAAAAA1FbXB0eVF1ZXN0aW9uAAAAAAAACwAAAAAAAAANQ2xhaW1Ob3RGb3VuZAAAAAAAAAwAAAAAAAAADENsYWltTm90T3BlbgAAAA0AAAAAAAAADVNlbGZDaGFsbGVuZ2UAAAAAAAAOAAAAAAAAABFBbHJlYWR5Q2hhbGxlbmdlZAAAAAAAAA8AAAAAAAAACUNsYWltRnVsbAAAAAAAABAAAAAAAAAAFUNoYWxsZW5nZVdpbmRvd0Nsb3NlZAAAAAAAABEAAAAAAAAAEEludmFsaWRJbnZpdGVLZXkAAAASAAAAAAAAABNEdWVsTmVlZHNFcXVhbFN0YWtlAAAAABMAAAAAAAAAHEluc3VmZmljaWVudENyZWF0b3JMaXF1aWRpdHkAAAAUAAAAAAAAAA5DbGFpbU5vdEFjdGl2ZQAAAAAAFQAAAAAAAAANTm90WWV0RXhwaXJlZAAAAAAAABYAAAAAAAAADkludmFsaWRWZXJkaWN0AAAAAAAXAAAAAAAAAApOb3RDcmVhdG9yAAAAAAAYAAAAAAAAABFOb3RoaW5nVG9XaXRoZHJhdwAAAAAAABkAAAAAAAAABk5vRmVlcwAAAAAAGgAAAAAAAAATUGF5b3V0RXhjZWVkc0VzY3JvdwAAAAAbAAAAAAAAABBVbnN1cHBvcnRlZFRva2VuAAAAHAAAAAAAAAAIT3ZlcmZsb3cAAAAdAAAAAAAAABBJbnZpdGVLZXlUb29Mb25nAAAAHgAAAAAAAAAJWmVyb1N0YWtlAAAAAAAAHwAAAAAAAAAQQ2xhaW1Ob3RSZXNvbHZlZAAAACAAAAAAAAAADk5vdEFDaGFsbGVuZ2VyAAAAAAAhAAAAAAAAABRBbHJlYWR5Q2xhaW1lZFBheW91dAAAACIAAAAAAAAAFENoYWxsZW5nZXJzRGlkTm90V2luAAAAIwAAAAAAAAATVW5zdXBwb3J0ZWREZWNpbWFscwAAAAAkAAAAAAAAABFJbnZhbGlkQ29uZmlkZW5jZQAAAAAAACUAAADDYGNhbmNlbF9jbGFpbWAgcmVmdXNlZCBiZWNhdXNlIHRoZSBjbGFpbSBzdGlsbCBob2xkcyBjb3VudGVycGFydHkgZnVuZHMKb3IgYSByZXNlcnZlZCBjcmVhdG9yIGxpYWJpbGl0eTogY2hhbGxlbmdlcnMgaGF2ZSBmdW5kZWQgdGhpcyBtYXJrZXQsIHNvCml0IGJlbG9uZ3MgdG8gc2V0dGxlbWVudCwgbm90IHRvIGEgY3JlYXRvciByZWZ1bmQuAAAAABRDbGFpbUhhc0FjdGl2ZUNsYWltcwAAACYAAAC8RXNjcm93IGNvdWxkIG5vdCBiYWNrIHRoZSBjYW5jZWxsYXRpb24gcmVmdW5kIGF0IHRoZSBtb21lbnQgb2YgdGhlIGNhbGwuClRoZSByZWZ1bmQgaXMgbmV2ZXIgbWludGVkOyB0aGUgY2xhaW0gc3RheXMgdW50b3VjaGVkIGFuZCB0aGUgY3JlYXRvcgpjYW4gcmV0cnkgb25jZSB0aGUgY29udHJhY3QgaXMgc29sdmVudCBhZ2Fpbi4AAAARUmVmdW5kTm90RXNjcm93ZWQAAAAAAAAnAAAAsEEgdmVyZGljdCBjYXJyaWVkIGFuIGVuY29kaW5nIHZlcnNpb24gdGhpcyBjb250cmFjdCBjYW5ub3QgZGVjb2RlLiBUaGUKdmVyZGljdCBpcyByZWZ1c2VkIHJhdGhlciB0aGFuIHJlaW50ZXJwcmV0ZWQsIHNvIHJlc29sdXRpb24gZmFpbHMgY2xvc2VkCmFuZCB0aGUgY2xhaW0gaXMgbGVmdCB1bnRvdWNoZWQuAAAAGVVuc3VwcG9ydGVkVmVyZGljdFZlcnNpb24AAAAAAAAoAAAAsEEgc2luZ2xlIGNsYWltIG1ldGFkYXRhIHN0cmluZyBleGNlZWRlZCBgTUFYX01FVEFEQVRBX0JZVEVTYC4gVGhlCmNsYWltIGlzIHJlZnVzZWQgcmF0aGVyIHRoYW4gc2lsZW50bHkgdHJ1bmNhdGVkLCBzbyB3aGF0IGlzIHN0b3JlZCBpcwphbHdheXMgZXhhY3RseSB3aGF0IHRoZSBjYWxsZXIgc3VwcGxpZWQuAAAAD01ldGFkYXRhVG9vTG9uZwAAAAApAAAAjFRoZSBjbGFpbSdzIGNvbWJpbmVkIG1ldGFkYXRhIGV4Y2VlZGVkIGBNQVhfQ0xBSU1fTUVUQURBVEFfQllURVNgLiBObwpzdGFrZSBpcyBwdWxsZWQgYW5kIG5vIHN0b3JhZ2UgaXMgd3JpdHRlbiBmb3IgYSBjbGFpbSBvdmVyIHRoZSBidWRnZXQuAAAAFENsYWltTWV0YWRhdGFUb29Mb25nAAAAKgAAADpUaGUgcGFyZW50IGNsYWltIHJlZmVyZW5jZWQgYnkgYHBhcmVudF9pZGAgZG9lcyBub3QgZXhpc3QuAAAAAAATUGFyZW50Q2xhaW1Ob3RGb3VuZAAAAAArAAAAQlRoZSBwYXJlbnQgY2xhaW0gaXMgbm90IGluIGEgc3RhdGUgdGhhdCBhbGxvd3MgY3JlYXRpbmcgYSByZW1hdGNoLgAAAAAAF1BhcmVudENsYWltSW52YWxpZFN0YXRlAAAAACwAAABOVGhlIHBhcmVudCBjbGFpbSBoYXMgYWxyZWFkeSBiZWVuIHVzZWQgZm9yIGEgcmVtYXRjaCAobm8gZHVwbGljYXRlIHJlbWF0Y2hlcykuAAAAAAAbUGFyZW50Q2xhaW1BbHJlYWR5UmVtYXRjaGVkAAAAAC0AAAB4YGdldF9jbGFpbXNfYmF0Y2hgIHdhcyBjYWxsZWQgd2l0aCBtb3JlIHRoYW4gYE1BWF9CQVRDSF9TSVpFYCBpZHMuIFRoZQp3aG9sZSBjYWxsIGlzIHJlZnVzZWQgYmVmb3JlIGFueSBzdG9yYWdlIGlzIHJlYWQuAAAADUJhdGNoVG9vTGFyZ2UAAAAAAAAuAAAA10EgY2xhaW0ncyBlc2Nyb3cgYm9va2tlZXBpbmcgYnJva2UgYW4gYWNjb3VudGluZyBpbnZhcmlhbnQgKG5lZ2F0aXZlCmVzY3JvdyBvciBzdGFrZSwgbGlhYmlsaXR5IGFib3ZlIHN0YWtlLCBvciBtb3JlIGVzY3JvdyB0aGFuIHdhcyB0YWtlbgppbikuIFRoZSB3cml0ZSBpcyByZWZ1c2VkIHNvIHRoZSBjb250cmFjdCBuZXZlciByZWNvcmRzIGFuIGltcG9zc2libGUKc3RhdGUuAAAAABVDb25zZXJ2YXRpb25WaW9sYXRpb24AAAAAAAAvAAAAt0EgcXVldWVkIGZlZS1wb2xpY3kgY2hhbmdlIHdhcyBhcHByb3ZlZCBhZ2FpbnN0IGEgcmV2aXNpb24gdGhhdCBpcyBubwpsb25nZXIgdGhlIGFjdGl2ZSBwb2xpY3kuIFRoZSBzdGFsZSBjaGFuZ2UgaXMgcmVqZWN0ZWQgYW5kIHRoZSBhY3RpdmUKcG9saWN5IGFuZCBhbGwgYmFsYW5jZXMgYXJlIGxlZnQgdW50b3VjaGVkLgAAAAAWU3RhbGVGZWVQb2xpY3lSZXZpc2lvbgAAAAAAMAAAAIRBbiBvd25lcnNoaXAgb3IgZ292ZXJuYW5jZSBhY3Rpb24gd2FzIHJlZnVzZWQgd2hpbGUgdGhlIG1hcmtldCBpcwpwYXVzZWQsIHNvIHBhdXNlIGNhbm5vdCBiZSB1c2VkIHRvIHN0cmFuZCBhbHJlYWR5LWNvbW1pdHRlZCBmdW5kcy4AAAAGUGF1c2VkAAAAAAAxAAAAgGBnZXRfY2xhaW1faGlzdG9yeWAgd2FzIGFza2VkIGZvciBtb3JlIHRoYW4gYE1BWF9ISVNUT1JZX1BBR0VfU0laRWAKdHJhbnNpdGlvbnMgaW4gb25lIHBhZ2UuIFJlZnVzZWQgYmVmb3JlIGFueSBzdG9yYWdlIGlzIHJlYWQuAAAAE0hpc3RvcnlQYWdlVG9vTGFyZ2UAAAAAMgAAAIxUaGUgcmVxdWlyZWQgcGF5b3V0IHJvdW5kaW5nIHBvbGljeSBpcyB1bnN1cHBvcnRlZC4gVXNlIGEgc3VwcG9ydGVkCnByZXZpZXcgdmVyc2lvbiBiZWZvcmUgc3VibWl0dGluZyBhIHB1bGw7IG5vIGZ1bmRzIG9yIHN0YXRlIGFyZSBjaGFuZ2VkLgAAACBVbnN1cHBvcnRlZFJvdW5kaW5nUG9saWN5VmVyc2lvbgAAADM=",
        "AAAAAQAAAW9BbiBvcmFjbGUgdmVyZGljdCBjYXJyeWluZyBpdHMgb3duIGVuY29kaW5nIHZlcnNpb24uCgpgdmVyc2lvbmAgaXMgYW4gZXhwbGljaXQgZGlzY3JpbWluYW50LCBub3QgYW4gaW5mZXJlbmNlOiBhIHJlYWRlciB0aGF0IGRvZXMKbm90IGtub3cgYSB2ZXJzaW9uIG11c3QgcmVmdXNlIHRoZSB2ZXJkaWN0IHJhdGhlciB0aGFuIHJlaW50ZXJwcmV0IGl0cwpmaWVsZHMuIGBzaWRlYCBpcyB0aGUgZGVjaXNpb24gYXMgZW5jb2RlZCB1bmRlciB0aGF0IHZlcnNpb24uIGBOb25lYCBpcwpuZXZlciBhIHNldHRsZWQgdmVyZGljdCwgc28gaXQgaXMgcmVqZWN0ZWQgYnkgW2BWZXJkaWN0OjpkZWNvZGVgXSBhdCBib3RoCndyaXRlIGFuZCByZWFkIHRpbWUuAAAAAAAAAAAHVmVyZGljdAAAAAACAAAAAAAAAARzaWRlAAAH0AAAAApXaW5uZXJTaWRlAAAAAAAAAAAAB3ZlcnNpb24AAAAABA==",
        "AAAAAQAAAAAAAAAAAAAACUZlZVBvbGljeQAAAAAAAAQAAAAAAAAAE2FnZW50X293bmVyX2ZlZV9icHMAAAAABAAAAAAAAAAQcGxhdGZvcm1fZmVlX2JwcwAAAAQAAAAAAAAAEnBsYXRmb3JtX3JlY2lwaWVudAAAAAAD6AAAABMAAADGTW9ub3RvbmljIHJldmlzaW9uIG9mIHRoZSBlZmZlY3RpdmUgZmVlIHBvbGljeS4gQnVtcGVkIG9uIGV2ZXJ5CnN1Y2Nlc3NmdWwgYGV4ZWN1dGVfZmVlX3BvbGljeWAsIHNvIGEgcmVjaXBpZW50IHJvdGF0aW9uIGxlYXZlcyBhbgphdWRpdGFibGUgdHJhaWwgb2Ygd2hpY2ggcG9saWN5IChhbmQgd2hpY2ggcmVjaXBpZW50KSB3YXMgaW4gZm9yY2UuAAAAAAAIcmV2aXNpb24AAAAG",
        "AAAAAQAAAAAAAAAAAAAACkNoYWxsZW5nZXIAAAAAAAMAAAAAAAAAB2FkZHJlc3MAAAAAEwAAAL9TZXQgb25jZSB0aGlzIGNoYWxsZW5nZXIgaGFzIHB1bGxlZCB0aGVpciBzZXR0bGVtZW50LiBIZWxkIG9uIHRoZSByb3N0ZXIKZW50cnkgcmF0aGVyIHRoYW4gaW4gYSBzaWRlIG1hcCBzbyBgZ2V0X2NoYWxsZW5nZXJfbGlzdGAgY2FuIHJlcG9ydCBjbGFpbQpzdGF0dXMgd2l0aG91dCBhbiBleHRyYSByZWFkIHBlciBjaGFsbGVuZ2VyLgAAAAAHY2xhaW1lZAAAAAABAAAAAAAAAAVzdGFrZQAAAAAAAAs=",
        "AAAAAwAAAAAAAAAAAAAACkNsYWltU3RhdGUAAAAAAAQAAAAAAAAABE9wZW4AAAAAAAAAAAAAAAZBY3RpdmUAAAAAAAEAAAAAAAAACFJlc29sdmVkAAAAAgAAAAAAAAAJQ2FuY2VsbGVkAAAAAAAAAw==",
        "AAAAAwAAAAAAAAAAAAAACldpbm5lclNpZGUAAAAAAAUAAAAAAAAABE5vbmUAAAAAAAAAAAAAAAdDcmVhdG9yAAAAAAEAAAAAAAAAC0NoYWxsZW5nZXJzAAAAAAIAAAAAAAAABERyYXcAAAADAAAAAAAAAAxVbnJlc29sdmFibGUAAAAE",
        "AAAAAQAAAEBDb3BpZWQgb250byBlYWNoIGNsYWltIGF0IGNyZWF0aW9uIGFuZCBuZXZlciBtdXRhdGVkIGFmdGVyd2FyZHMuAAAAAAAAAAtGZWVTbmFwc2hvdAAAAAAEAAAAAAAAABNhZ2VudF9vd25lcl9mZWVfYnBzAAAAAAQAAAAAAAAAFWFnZW50X293bmVyX3JlY2lwaWVudAAAAAAAA+gAAAATAAAAAAAAABBwbGF0Zm9ybV9mZWVfYnBzAAAABAAAAAAAAAAScGxhdGZvcm1fcmVjaXBpZW50AAAAAAPoAAAAEw==",
        "AAAAAQAAAFZXaGF0IGEgY2hhbGxlbmdlciB3b3VsZCByZWNlaXZlIGZyb20gYGNsYWltX2NoYWxsZW5nZXJfcGF5b3V0YCwgd2l0aG91dApwZXJmb3JtaW5nIGl0LgAAAAAAAAAAAAtQYXlvdXRRdW90ZQAAAAAEAAAAAAAAAAdjbGFpbWVkAAAAAAEAAAAAAAAAA2ZlZQAAAAALAAAAAAAAAAVncm9zcwAAAAAAAAsAAAAAAAAAA25ldAAAAAAL",
        "AAAAAQAAAAAAAAAAAAAADENsYWltRmVlVmlldwAAAAUAAAAAAAAAE2FnZW50X293bmVyX2ZlZV9icHMAAAAABAAAAAAAAAAVYWdlbnRfb3duZXJfcmVjaXBpZW50AAAAAAAD6AAAABMAAAAAAAAADGNvbnRleHRfaGFzaAAAA+4AAAAgAAAAAAAAABBwbGF0Zm9ybV9mZWVfYnBzAAAABAAAAAAAAAAScGxhdGZvcm1fcmVjaXBpZW50AAAAAAPoAAAAEw==",
        "AAAAAQAAAIRNaXJyb3JzIGBNaW1pclYyLkNyZWF0ZVBhcmFtc2AuIEdyb3VwZWQgaW50byBhIHN0cnVjdCBmb3IgdGhlIHNhbWUgcmVhc29uIHRoZQpTb2xpZGl0eSBkaWQ6IHRoZSBhcmd1bWVudCBsaXN0IGlzIG90aGVyd2lzZSB1bndpZWxkeS4AAAAAAAAADENyZWF0ZVBhcmFtcwAAABIAAAA1YE5vbmVgIHdoZW4gdGhlIG1hcmtldCBpcyBub3QgYXR0cmlidXRlZCB0byBhbiBhZ2VudC4AAAAAAAAVYWdlbnRfb3duZXJfcmVjaXBpZW50AAAAAAAD6AAAABMAAAAAAAAACGNhdGVnb3J5AAAAEAAAAAAAAAAVY2hhbGxlbmdlcl9wYXlvdXRfYnBzAAAAAAAABAAAAAAAAAAMY29udGV4dF9oYXNoAAAD7gAAACAAAAAAAAAAEGNvdW50ZXJfcG9zaXRpb24AAAAQAAAAAAAAABBjcmVhdG9yX3Bvc2l0aW9uAAAAEAAAAAAAAAAIZGVhZGxpbmUAAAAGAAAAAAAAAA1oYW5kaWNhcF9saW5lAAAAAAAAEAAAAAAAAAAKaW52aXRlX2tleQAAAAAD6AAAABAAAAAAAAAACmlzX3ByaXZhdGUAAAAAAAEAAAAAAAAAC21hcmtldF90eXBlAAAAABAAAAAAAAAAD21heF9jaGFsbGVuZ2VycwAAAAAEAAAAAAAAAAlvZGRzX21vZGUAAAAAAAAQAAAAAAAAAAlwYXJlbnRfaWQAAAAAAAAGAAAAAAAAAAhxdWVzdGlvbgAAABAAAAAAAAAADnJlc29sdXRpb25fdXJsAAAAAAAQAAAAAAAAAA9zZXR0bGVtZW50X3J1bGUAAAAAEAAAAAAAAAAMc3Rha2VfYW1vdW50AAAACw==",
        "AAAAAQAAAAAAAAAAAAAADE1hcmtldENvbmZpZwAAAAgAAAAAAAAAFWNoYWxsZW5nZXJfcGF5b3V0X2JwcwAAAAAAAAQAAAAAAAAADWhhbmRpY2FwX2xpbmUAAAAAAAAQAAAAAAAAAA9pbnZpdGVfa2V5X2hhc2gAAAAD6AAAA+4AAAAgAAAAAAAAAAppc19wcml2YXRlAAAAAAABAAAAAAAAAAttYXJrZXRfdHlwZQAAAAAQAAAAAAAAAA9tYXhfY2hhbGxlbmdlcnMAAAAABAAAAAAAAAAJb2Rkc19tb2RlAAAAAAAAEAAAAAAAAAAPc2V0dGxlbWVudF9ydWxlAAAAABA=",
        "AAAAAQAAAgNDb21wbGV0ZW5lc3MgYW5kIGFnZ3JlZ2F0ZSBsaWFiaWxpdHkgZm9yIGEgcGF5b3V0IHByZXZpZXcgYWNyb3NzIGNsYWltIGhpc3RvcnkuCgpXaGVuIGNsYWltIGhpc3RvcnkgaXMgcmVhZCBhY3Jvc3MgYSBwYWdpbmF0ZWQgd2luZG93LCB0cnVuY2F0ZWQgc2xpY2UsIG9yCnNwYXJzZSBzZXQgb2YgSURzLCB0aGUgcHJldmlldyBhZ2dyZWdhdGVzIGxpYWJpbGl0aWVzIGFjcm9zcyBvYnNlcnZlZCBjbGFpbXMKd2hpbGUgZXhwbGljaXRseSByZXBvcnRpbmcgd2hldGhlciBhbGwgb2JzZXJ2YXRpb25zIHdlcmUgYWNjb3VudGVkIGZvci4KCkludmFyaWFudDogYHZlcmlmaWVkX3RvdGFsX2xpYWJpbGl0eWAgaXMgYFNvbWUoYW1vdW50KWAgT05MWSB3aGVuCmBpc19jb21wbGV0ZWAgaXMgdHJ1ZSAoYG1pc3Npbmdfb2JzZXJ2YXRpb25zID09IDBgIGFuZCBub3QgdHJ1bmNhdGVkKS4KQW4gaW5jb21wbGV0ZSBhZ2dyZWdhdGUgaXMgTkVWRVIgcHJlc2VudGVkIGFzIGEgdmVyaWZpZWQgdG90YWwgbGlhYmlsaXR5LgAAAAAAAAAADVBheW91dFByZXZpZXcAAAAAAAAKAAAAJkFnZ3JlZ2F0ZSBmZWVzIGFjcm9zcyBvYnNlcnZlZCBjbGFpbXMuAAAAAAAOYWdncmVnYXRlX2ZlZXMAAAAAAAsAAAAvQWdncmVnYXRlIGdyb3NzIHBheW91dHMgYWNyb3NzIG9ic2VydmVkIGNsYWltcy4AAAAAD2FnZ3JlZ2F0ZV9ncm9zcwAAAAALAAAATEFnZ3JlZ2F0ZSBsaWFiaWxpdHkgY29tcHV0ZWQgYWNyb3NzIGFsbCBvYnNlcnZlZCBjbGFpbXMgaW4gdGhlIHdpbmRvdy9zbGljZS4AAAATYWdncmVnYXRlX2xpYWJpbGl0eQAAAAALAAAALUFnZ3JlZ2F0ZSBuZXQgcGF5b3V0cyBhY3Jvc3Mgb2JzZXJ2ZWQgY2xhaW1zLgAAAAAAAA1hZ2dyZWdhdGVfbmV0AAAAAAAACwAAAENUcnVlIE9OTFkgaWYgYWxsIGNsYWltcyBpbiBoaXN0b3J5IHdlcmUgb2JzZXJ2ZWQgYW5kIGFjY291bnRlZCBmb3IuAAAAAAtpc19jb21wbGV0ZQAAAAABAAAAO1RydWUgaWYgdGhlIGhpc3Rvcnkgc2xpY2Ugd2FzIHRydW5jYXRlZCBieSBvZmZzZXQgb3IgbGltaXQuAAAAAAxpc190cnVuY2F0ZWQAAAABAAAAjE51bWJlciBvZiB1bm9ic2VydmVkIGNsYWltcyAoZWl0aGVyIHRydW5jYXRlZCBiZXlvbmQgdGhlIHdpbmRvdyBvcgptaXNzaW5nIGZyb20gc3RvcmFnZSkuIE1hcmtlZCBleHBsaWNpdGx5IHNvIGNhbGxlcnMgY2FuIGRldGVjdCBvbWlzc2lvbnMuAAAAFG1pc3Npbmdfb2JzZXJ2YXRpb25zAAAABAAAAEROdW1iZXIgb2YgY2xhaW1zIHN1Y2Nlc3NmdWxseSBvYnNlcnZlZCBhbmQgaW5jbHVkZWQgaW4gdGhpcyBwcmV2aWV3LgAAAA5vYnNlcnZlZF9jb3VudAAAAAAABAAAAENUb3RhbCBudW1iZXIgb2YgY2xhaW1zIGluIHRoZSBjcmVhdG9yJ3MgaGlzdG9yeSBvciByZXF1ZXN0ZWQgc2NvcGUuAAAAAAx0b3RhbF9jbGFpbXMAAAAEAAABBVZlcmlmaWVkIHRvdGFsIGxpYWJpbGl0eSBhY3Jvc3MgZnVsbCBjbGFpbSBoaXN0b3J5LiBQb3B1bGF0ZWQgKGBTb21lYCkKT05MWSB3aGVuIHRoZSBwcmV2aWV3IGlzIGNvbXBsZXRlIChubyB0cnVuY2F0aW9uLCBubyBtaXNzaW5nIG9ic2VydmF0aW9ucykuCmBOb25lYCB3aGVuIHRoZSBwcmV2aWV3IGlzIGluY29tcGxldGUgc28gYW4gaW5jb21wbGV0ZSBhZ2dyZWdhdGUgaXMgbmV2ZXIKcHJlc2VudGVkIGFzIGEgdmVyaWZpZWQgdG90YWwgbGlhYmlsaXR5LgAAAAAAABh2ZXJpZmllZF90b3RhbF9saWFiaWxpdHkAAAPoAAAACw==",
        "AAAAAQAAAAAAAAAAAAAADVBlbmRpbmdPcmFjbGUAAAAAAAACAAAAAAAAAA1leGVjdXRhYmxlX2F0AAAAAAAABgAAAAAAAAAEbmV4dAAAABM=",
        "AAAAAQAAAAAAAAAAAAAADVBsYXRmb3JtU3RhdHMAAAAAAAAFAAAAAAAAAAdiYWxhbmNlAAAAAAsAAAAAAAAADGZlZXNfYWNjcnVlZAAAAAsAAAAAAAAADGZlZXNfY2xhaW1lZAAAAAsAAAAAAAAACHJlc29sdmVkAAAABgAAAAAAAAAMdG90YWxfY2xhaW1zAAAABg==",
        "AAAAAwAAAH1PdXRjb21lIG9mIHZhbGlkYXRpbmcgYSByZW1hdGNoIGNoaWxkJ3MgbGluayB0byBpdHMgcGFyZW50IGNsYWltLCBjYWNoZWQKdW5kZXIgYERhdGFLZXk6OlJlbWF0Y2hQYXJlbnQocGFyZW50X2lkLCBjaGlsZF9pZClgLgAAAAAAAAAAAAANUmVtYXRjaFN0YXR1cwAAAAAAAAQAAABKVGhlIHBhcmVudCBleGlzdHMsIHdhcyBpbiBhIHJlbWF0Y2hhYmxlIHN0YXRlIGFuZCBpcyBsaW5rZWQgdG8gdGhpcyBjaGlsZC4AAAAAAAZMaW5rZWQAAAAAAAAAAABKVGhlIHJlZmVyZW5jZWQgcGFyZW50IGNsYWltIGRvZXMgbm90IGV4aXN0IChgRXJyb3I6OlBhcmVudENsYWltTm90Rm91bmRgKS4AAAAAAA5QYXJlbnROb3RGb3VuZAAAAAAAAQAAAFZUaGUgcGFyZW50IGlzIG5vdCBpbiBhIHN0YXRlIHRoYXQgYWxsb3dzIGEgcmVtYXRjaCAoYEVycm9yOjpQYXJlbnRDbGFpbUludmFsaWRTdGF0ZWApLgAAAAAAElBhcmVudEludmFsaWRTdGF0ZQAAAAAAAgAAAE5UaGUgcGFyZW50IGFscmVhZHkgaGFzIGEgcmVtYXRjaCBjaGlsZCAoYEVycm9yOjpQYXJlbnRDbGFpbUFscmVhZHlSZW1hdGNoZWRgKS4AAAAAABZQYXJlbnRBbHJlYWR5UmVtYXRjaGVkAAAAAAAD",
        "AAAAAQAAAO1BIHBhZ2luYXRlZCB3aW5kb3cgaW50byBhIGNsYWltJ3MgY2hhbGxlbmdlciByb3N0ZXIuCgpgaXRlbXNgIGhvbGRzIHVwIHRvIGBsaW1pdGAgZW50cmllcyBzdGFydGluZyBhdCBgb2Zmc2V0YC4KYHRvdGFsYCBpcyB0aGUgdG90YWwgcm9zdGVyIGxlbmd0aCBzbyBjYWxsZXJzIGNhbiB0ZWxsIHdoZW4gdGhleSBoYXZlIHJlYWQKdGhlIGxhc3QgcGFnZSB3aXRob3V0IGZldGNoaW5nIGFuIGV4dHJhIGVtcHR5IG9uZS4AAAAAAAAAAAAADkNoYWxsZW5nZXJQYWdlAAAAAAADAAAAJ1RoZSBzbGljZSBvZiBjaGFsbGVuZ2VycyBmb3IgdGhpcyBwYWdlLgAAAAAFaXRlbXMAAAAAAAPqAAAH0AAAAApDaGFsbGVuZ2VyAAAAAABxUm9zdGVyIHBvc2l0aW9uIG9mIHRoZSBmaXJzdCBpdGVtIHJldHVybmVkIChtaXJyb3JzIHRoZSBjYWxsZXIncwpgb2Zmc2V0YCBhcmd1bWVudCBmb3Igc2FmZSBjdXJzb3IgYm9vay1rZWVwaW5nKS4AAAAAAAAGb2Zmc2V0AAAAAAAEAAAAP1RvdGFsIG51bWJlciBvZiBjaGFsbGVuZ2VycyBpbiB0aGlzIGNsYWltIChub3QganVzdCB0aGlzIHBhZ2UpLgAAAAAFdG90YWwAAAAAAAAE",
        "AAAAAQAAA79XaGF0IGEgcmVhZC1vbmx5IHByZWZsaWdodCBvZiBhIGNsYWltIHRyYW5zaXRpb24gd291bGQgcmV0dXJuLgoKVGhlIHR3byBib29sZWFucyBzZXBhcmF0ZSB0aGUgdHdvIHF1ZXN0aW9ucyBhIGNhbGxlciBuZWVkcyBhbnN3ZXJlZDoKCi0gYGxpZmVjeWNsZV9va2Ag4oCUIGlzIHRoZSBjbGFpbSwgYXMgY3VycmVudGx5IHN0b3JlZCwgc3RydWN0dXJhbGx5CmVsaWdpYmxlIGZvciByZXNvbHV0aW9uIChzdGF0ZSArIGRlYWRsaW5lKT8gVGhpcyBpcyB0aGUgZXhhY3QgY2hlY2sKYHJlc29sdmVfY2xhaW1fdmVyc2lvbmVkYCBwZXJmb3JtcywgZXh0cmFjdGVkIHNvIHRoZSB0d28gY2Fubm90IGRyaWZ0LgotIGByZXF1aXJlc19vcmFjbGVfYXV0aGAg4oCUIHdpbGwgYSBzdWJzZXF1ZW50IHNpZ25lZCBzdWJtaXNzaW9uIGFsc28KcmVxdWlyZSB0aGUgb3JhY2xlJ3MgYXV0aG9yaXphdGlvbj8gUHVyZWx5IGluZm9ybWF0aW9uYWw6IGB0cnVlYCBuZXZlcgptZWFucyB0aGUgc3VibWlzc2lvbiB3aWxsIHN1Y2NlZWQsIG9ubHkgdGhhdCB0aGUgc2lnbmVyIGlzIHJlcXVpcmVkLgotIGBjb25zdHJhaW50c19va2Ag4oCUIGFyZSB0aGUgcHVibGljLCBub24tc3RhdGUgY29uc3RyYWludHMgc2F0aXNmaWVkCihhIGJvdW5kZWQgcmVzb2x1dGlvbiBzdW1tYXJ5IHdpbGwgZml0LCBldGMuKT8gRW1wdHkgZm9yIGNhbGxlcnMgdGhhdApoYXZlIG5vIGNhbmRpZGF0ZSBwYXlsb2FkLCBgZmFsc2VgIG9ubHkgd2hlbiBhIGNhbmRpZGF0ZSBwYXlsb2FkIHdvdWxkCmJlIHJlamVjdGVkLgoKYGVsaWdpYmxlID09IGxpZmVjeWNsZV9vayAmJiBjb25zdHJhaW50c19va2Ag4oCUIGEgY29udmVuaWVuY2Ugc28gYSBjYWxsZXIKZG9lcyBub3QgaGF2ZSB0byByZS1kZXJpdmUgaXQuCgoqKlJlYWQtb25seS4qKiBObyBgcmVxdWlyZV9hdXRoYCwgbm8gc3RvcmFnZSB3cml0ZSwgbm8gVFRMIGJ1bXAsIG5vIGV2ZW50LgAAAAAAAAAADkNsYWltUHJlZmxpZ2h0AAAAAAAFAAAAAAAAAA5jb25zdHJhaW50c19vawAAAAAAAQAAAAAAAAAIZWxpZ2libGUAAAABAAAAAAAAAAxsaWZlY3ljbGVfb2sAAAABAAAAAAAAAA9taXNzaW5nX3JlYXNvbnMAAAAD6gAAB9AAAAAPUHJlZmxpZ2h0UmVhc29uAAAAAAAAAAAUcmVxdWlyZXNfb3JhY2xlX2F1dGgAAAAB",
        "AAAAAQAAAaJDYW5vbmljYWwgZXhwb3J0IG9mIHRoZSBmaWVsZHMgdGhhdCBkZWZpbmUgd2hhdCBhIGNsYWltIGFza3MuCmBzb3VyY2VfY29tbWl0bWVudGAgaXMgdGhlIGNsYWltJ3Mgb24tY2hhaW4gYGNvbnRleHRfaGFzaGA6IHRoZSBieXRlcwp0aGUgY3JlYXRvciBjb21taXR0ZWQgdG8gYXQgY3JlYXRpb24sIG5vdCB0aGUgbXV0YWJsZSByZXNvbHV0aW9uIFVSTC4KCmBkaWdlc3RgIGNvbW1pdHMgdG8gZXhhY3RseSB0aGUgdGhyZWUgcHVibGljIGlucHV0cyBhYm92ZS4gSXRzIGVuY29kaW5nIGlzCmRvY3VtZW50ZWQgb24gYHV0aWw6OmNsYWltX3N0YXRlbWVudF9kaWdlc3RgIHNvIGFueSBjbGllbnQgY2FuIHJlY29tcHV0ZSBpdApmcm9tIHRoZSBleHBvcnRlZCBmaWVsZHMgd2l0aG91dCB0cnVzdGluZyB0aGUgY29udHJhY3QncyBhbnN3ZXIuAAAAAAAAAAAADkNsYWltU3RhdGVtZW50AAAAAAAEAAAAAAAAAAhkZWFkbGluZQAAAAYAAAAAAAAABmRpZ2VzdAAAAAAD7gAAACAAAAAAAAAACHF1ZXN0aW9uAAAAEAAAAAAAAAARc291cmNlX2NvbW1pdG1lbnQAAAAAAAPuAAAAIA==",
        "AAAAAQAAAI5Cb3VuZGVkLCB2ZXJzaW9uZWQgc25hcHNob3Qgb2YgdGhlIGNvbnRyYWN0J3MgcmVzb3VyY2UgYW5kIHBvbGljeSBsaW1pdHMsCnNvIGNsaWVudHMgY2FuIHJlYWQgdGhlbSBpbnN0ZWFkIG9mIHByb2JpbmcgbGl2ZSBjYWxscyBmb3IgZmFpbHVyZXMuAAAAAAAAAAAADkNvbnRyYWN0TGltaXRzAAAAAAAJAAAAAAAAABRmZWVfdGltZWxvY2tfc2Vjb25kcwAAAAYAAAAAAAAADm1heF9iYXRjaF9zaXplAAAAAAAEAAAAAAAAAA9tYXhfY2hhbGxlbmdlcnMAAAAABAAAAAAAAAAYbWF4X2NsYWltX21ldGFkYXRhX2J5dGVzAAAABAAAAAAAAAAUbWF4X2ludml0ZV9rZXlfYnl0ZXMAAAAEAAAAAAAAABJtYXhfbWV0YWRhdGFfYnl0ZXMAAAAAAAQAAAAAAAAAEW1heF90b3RhbF9mZWVfYnBzAAAAAAAABAAAAAAAAAAXb3JhY2xlX3RpbWVsb2NrX3NlY29uZHMAAAAABgAAAAAAAAAHdmVyc2lvbgAAAAAE",
        "AAAAAwAAACVXaGF0IGEgcmVjb3JkZWQgY2xhaW0gdHJhbnNpdGlvbiBkaWQuAAAAAAAAAAAAAA5UcmFuc2l0aW9uS2luZAAAAAAABQAAAEZgY3JlYXRlX2NsYWltYCBlc2Nyb3dlZCB0aGUgY3JlYXRvciBzdGFrZS4gQWx3YXlzIHNlcSAxIHdoZW4gcmVjb3JkZWQuAAAAAAAHQ3JlYXRlZAAAAAAAAAAAMmBjaGFsbGVuZ2VfY2xhaW1gIGFjY2VwdGVkIG9uZSBjaGFsbGVuZ2VyJ3Mgc3Rha2UuAAAAAAAKQ2hhbGxlbmdlZAAAAAAAAQAAAEFgcmVzb2x2ZV9jbGFpbWAgLyBgcmVzb2x2ZV9jbGFpbV92ZXJzaW9uZWRgIHJlY29yZGVkIHRoZSB2ZXJkaWN0LgAAAAAAAAhSZXNvbHZlZAAAAAIAAAA7YGNhbmNlbF9jbGFpbWA6IHRoZSBjcmVhdG9yIHdpdGhkcmV3IGFuIHVuY2hhbGxlbmdlZCBjbGFpbS4AAAAACUNhbmNlbGxlZAAAAAAAAAMAAABGYHRyYW5zaXRpb25fZGVhZGxpbmVgOiBhbiB1bmNoYWxsZW5nZWQgY2xhaW0gZXhwaXJlZCBhbmQgd2FzIHJlZnVuZGVkLgAAAAAAB0V4cGlyZWQAAAAABA==",
        "AAAAAQAAAgVPbmUgcmVjb3JkZWQgY2xhaW0gdHJhbnNpdGlvbi4KCmAoY2xhaW1faWQsIHNlcSlgIGlzIHRoZSB0cmFuc2l0aW9uJ3Mgc3RhYmxlIGlkZW50aXR5OiBgc2VxYCBpcyBhc3NpZ25lZApvbmNlLCBzdHJpY3RseSBpbmNyZWFzaW5nIHBlciBjbGFpbSBmcm9tIDEsIGFuZCBuZXZlciByZXVzZWQgb3IgcmV3cml0dGVuLApzbyBhIHJlZmVyZW5jZSBoYW5kZWQgb3V0IHRvZGF5IHN0aWxsIG5hbWVzIHRoZSBzYW1lIHRyYW5zaXRpb24gYWZ0ZXIgYW55Cm51bWJlciBvZiBsYXRlciB0cmFuc2l0aW9ucy4KCkFtb3VudHMgYXJlIGludGVnZXIgVVNEQyBhdG9taWMgdW5pdHMgKDcgZGVjaW1hbHMpLiBgYW1vdW50YCBpcyB0aGUgc3Rha2UKZXNjcm93ZWQgZm9yIGBDcmVhdGVkYC9gQ2hhbGxlbmdlZGAsIHRoZSByZWZ1bmQgZm9yIGBDYW5jZWxsZWRgL2BFeHBpcmVkYCwKYW5kIGAwYCBmb3IgYFJlc29sdmVkYCAoc2V0dGxlbWVudCBhbW91bnRzIHN0YXkgb24gdGhlIGNsYWltIGFuZCBpdHMKcGF5b3V0IGV2ZW50cykuAAAAAAAAAAAAAA9DbGFpbVRyYW5zaXRpb24AAAAACgAAAHJDcmVhdG9yLCBjaGFsbGVuZ2VyIG9yIG9yYWNsZSB0aGF0IGF1dGhvcml6ZWQgdGhlIHRyYW5zaXRpb24uIGBOb25lYApmb3IgdGhlIHBlcm1pc3Npb25sZXNzIGB0cmFuc2l0aW9uX2RlYWRsaW5lYC4AAAAAAAVhY3RvcgAAAAAAA+gAAAATAAAAAAAAAAZhbW91bnQAAAAAAAsAAAAAAAAACGNsYWltX2lkAAAABgAAAAAAAAAKZnJvbV9zdGF0ZQAAAAAH0AAAAApDbGFpbVN0YXRlAAAAAAAAAAAABGtpbmQAAAfQAAAADlRyYW5zaXRpb25LaW5kAAAAAAAAAAAABmxlZGdlcgAAAAAABAAAAAAAAAADc2VxAAAAAAQAAAAAAAAACXRpbWVzdGFtcAAAAAAAAAYAAAAAAAAACHRvX3N0YXRlAAAH0AAAAApDbGFpbVN0YXRlAAAAAAA9RGVjb2RlZCB2ZXJkaWN0IGZvciBgUmVzb2x2ZWRgOyBgV2lubmVyU2lkZTo6Tm9uZWAgb3RoZXJ3aXNlLgAAAAAAAAt3aW5uZXJfc2lkZQAAAAfQAAAACldpbm5lclNpZGUAAA==",
        "AAAAAwAAAEhSb3VuZGluZyBzZW1hbnRpY3MgYXBwbGllZCBieSBgZmVlczo6cXVvdGVfZmVlc2AgYW5kIGBmZWVzOjphcHBseV9mZWVzYC4AAAAAAAAAD0ZlZVJvdW5kaW5nTW9kZQAAAAABAAAA50VhY2ggZmVlIGxlZyBpcyBgZmxvb3IocHJvZml0ICogYnBzIC8gQlBTX0RJVklTT1IpYCBjb21wdXRlZAppbmRlcGVuZGVudGx5OyB0aGUgZnJhY3Rpb25hbCByZW1haW5kZXIgc3RheXMgd2l0aCB0aGUgcGFydGljaXBhbnQKKGBvd2VkID0gZ3Jvc3MgLSBmZWVzX3Rha2VuYCksIHNvIHByaW5jaXBhbCBpcyBuZXZlciByZWR1Y2VkIGFuZCBmZWUKcm91bmRpbmcgbGVhdmVzIG5vIGR1c3QgaW4gZXNjcm93LgAAAAAfRmxvb3JQZXJMZWdQYXJ0aWNpcGFudFJlbWFpbmRlcgAAAAAA",
        "AAAAAwAAAYJXaHkgYSBjbGFpbSB0cmFuc2l0aW9uIHdvdWxkIGJlIHJlZnVzZWQuCgpTdHJ1Y3R1cmFsIGVsaWdpYmlsaXR5IGlzIHNlcGFyYXRlZCBmcm9tIHNpZ25lZCBleGVjdXRpb246IHRoaXMgZW51bSBuYW1lcwpvbmx5IHdoYXQgaXMgd3JvbmcgKm5vdyogd2l0aCB0aGUgY2xhaW0gYXMgb2JzZXJ2ZWQgb24gY2hhaW4uIEl0IHNheXMKbm90aGluZyBhYm91dCB3aGV0aGVyIGEgc3Vic2VxdWVudCBzaWduZWQgYHJlc29sdmVfY2xhaW1gIHdvdWxkIHN1Y2NlZWQKKHRoZSBvcmFjbGUgc3RpbGwgaGFzIHRvIGF1dGhvcml6ZSBpdCwgYW5kIHRoZSB2ZXJkaWN0IHN0aWxsIGhhcyB0bwp2YWxpZGF0ZSkg4oCUIHNlZSBbYENsYWltUHJlZmxpZ2h0OjpyZXF1aXJlc19vcmFjbGVfYXV0aGBdLgAAAAAAAAAAAA9QcmVmbGlnaHRSZWFzb24AAAAAAwAAAD9DbGFpbSBpcyBub3QgYEFjdGl2ZWAgKGl0IG1heSBiZSBPcGVuLCBSZXNvbHZlZCwgb3IgQ2FuY2VsbGVkKS4AAAAACU5vdEFjdGl2ZQAAAAAAAAAAAAA6Q2xhaW0gaXMgQWN0aXZlIGJ1dCBpdHMgZGVhZGxpbmUgaGFzIG5vdCB5ZXQgYmVlbiByZWFjaGVkLgAAAAAADU5vdFlldEV4cGlyZWQAAAAAAAABAAAAGENsYWltIGlkIGRvZXMgbm90IGV4aXN0LgAAAA1DbGFpbU5vdEZvdW5kAAAAAAAAAg==",
        "AAAAAQAAAFpQZXItY2xhaW0gaGlzdG9yeSBoZWFkLCBzdG9yZWQgb25jZSBwZXIgY2xhaW0gdW5kZXIKYERhdGFLZXk6OkNsYWltSGlzdG9yeUhlYWQoY2xhaW1faWQpYC4AAAAAAAAAAAAQQ2xhaW1IaXN0b3J5SGVhZAAAAAIAAADHYHRydWVgIHdoZW4gc2VxIDEgaXMgdGhlIGNsYWltJ3MgYENyZWF0ZWRgIHRyYW5zaXRpb24uIGBmYWxzZWAgd2hlbgpyZWNvcmRpbmcgc3RhcnRlZCBvbiBhIGNsYWltIHRoYXQgYWxyZWFkeSBleGlzdGVkIGJlZm9yZSBoaXN0b3J5IHdhcwp0cmFja2VkOiB0cmFuc2l0aW9ucyBiZWZvcmUgc2VxIDEgd2VyZSBuZXZlciBpbmRleGVkIG9uIGNoYWluLgAAAAAMZnJvbV9nZW5lc2lzAAAAAQAAAEFTZXF1ZW5jZSBudW1iZXIgb2YgdGhlIG5ld2VzdCByZWNvcmRlZCB0cmFuc2l0aW9uICgwID0gbm9uZSB5ZXQpLgAAAAAAAApsYXRlc3Rfc2VxAAAAAAAE",
        "AAAAAQAAAvZPbmUgYm91bmRlZCBwYWdlIG9mIGEgY2xhaW0ncyB0cmFuc2l0aW9uIGhpc3RvcnkuCgpJbmNvbXBsZXRlIGhpc3RvcnkgaXMgYWx3YXlzIGV4cGxpY2l0LCBuZXZlciBpbXBsaWVkIGJ5IGFuIGVtcHR5IG9yIHNob3J0CnBhZ2U6CiogYG5leHRfY3Vyc29yYCBpcyBgU29tZShjKWAgd2hlbiB0cmFuc2l0aW9ucyBhZnRlciB0aGlzIHBhZ2UgZXhpc3Q7CnBhc3MgYGNgIGJhY2sgYXMgYGN1cnNvcmAgdG8gY29udGludWUuIGBOb25lYCBtZWFucyB0aGUgcGFnZSByZWFjaGVkCmBsYXRlc3Rfc2VxYCBhcyBvZiB0aGlzIHJlYWQuCiogYGZyb21fZ2VuZXNpcyA9PSBmYWxzZWAgbWVhbnMgdHJhbnNpdGlvbnMgYmVmb3JlIHNlcSAxIHdlcmUgbmV2ZXIKcmVjb3JkZWQgb24gY2hhaW4gKHRoZSBjbGFpbSBwcmVkYXRlcyBoaXN0b3J5IHRyYWNraW5nKTsgcmVjb25zdHJ1Y3QKdGhlbSBmcm9tIGNvbnRyYWN0IGV2ZW50cyAvIHRoZSByZWFkIGluZGV4IGluc3RlYWQuCiogYG1pc3Npbmdfc2VxID09IFNvbWUocylgIG1lYW5zIGVudHJ5IGBzYCBzaG91bGQgZXhpc3QgYnV0IGNvdWxkIG5vdCBiZQpyZWFkIChpdHMgcGVyc2lzdGVudCBlbnRyeSB3YXMgYXJjaGl2ZWQpLiBUaGUgcGFnZSBzdG9wcyBCRUZPUkUgYHNgCnJhdGhlciB0aGFuIHNraXBwaW5nIGl0OyBgbmV4dF9jdXJzb3JgIGlzIHRoZW4gYFNvbWUocylgICh3aGVuIGxhdGVyCmVudHJpZXMgZXhpc3QpIHNvIGEgY2FsbGVyIG1heSBleHBsaWNpdGx5IHN0ZXAgcGFzdCB0aGUgZ2FwLgAAAAAAAAAAABBDbGFpbUhpc3RvcnlQYWdlAAAABwAAAAAAAAAIY2xhaW1faWQAAAAGAAAAQFRoZSBgY3Vyc29yYCB0aGlzIHBhZ2Ugd2FzIHJlYWQgYWZ0ZXIgKGVjaG9lZCBmb3IgYm9vay1rZWVwaW5nKS4AAAAGY3Vyc29yAAAAAAAEAAAAAAAAAAxmcm9tX2dlbmVzaXMAAAABAAAAAAAAAAVpdGVtcwAAAAAAA+oAAAfQAAAAD0NsYWltVHJhbnNpdGlvbgAAAAAAAAAACmxhdGVzdF9zZXEAAAAAAAQAAAAAAAAAC21pc3Npbmdfc2VxAAAAA+gAAAAEAAAAAAAAAAtuZXh0X2N1cnNvcgAAAAPoAAAABA==",
        "AAAAAQAAAAAAAAAAAAAAEFBlbmRpbmdGZWVQb2xpY3kAAAAFAAAAAAAAABNhZ2VudF9vd25lcl9mZWVfYnBzAAAAAAQAAAAAAAAADWV4ZWN1dGFibGVfYXQAAAAAAAAGAAAAAAAAABBwbGF0Zm9ybV9mZWVfYnBzAAAABAAAAAAAAAAScGxhdGZvcm1fcmVjaXBpZW50AAAAAAPoAAAAEwAAAJJSZXZpc2lvbiB0aGUgcXVldWVkIHBvbGljeSB3aWxsIHRha2UgZWZmZWN0IGFzLiBGaXhlZCBhdCBxdWV1ZSB0aW1lIHNvCmEgbGF0ZXIgcXVldWUgY2Fubm90IHNpbGVudGx5IG92ZXJ3cml0ZSBhbiBpbi1mbGlnaHQgdHJhbnNpdGlvbidzCmlkZW50aXR5LgAAAAAACHJldmlzaW9uAAAABg==",
        "AAAAAQAAADBMaWFiaWxpdHkgc3RhdHVzIGZvciBhIHNwZWNpZmljIHJlY2lwaWVudCBjbGFzcy4AAAAAAAAAEUZlZUNsYXNzTGlhYmlsaXR5AAAAAAAABAAAAAAAAAAHYWNjcnVlZAAAAAALAAAAAAAAAAdjbGFpbWVkAAAAAAsAAAAAAAAAC2NvbGxlY3RpYmxlAAAAAAsAAAAAAAAAD3JlY2lwaWVudF9jbGFzcwAAAAfQAAAAEUZlZVJlY2lwaWVudENsYXNzAAAA",
        "AAAAAwAAACpLbm93biByZWNpcGllbnQgY2xhc3MgZm9yIGZlZSBsaWFiaWxpdGllcy4AAAAAAAAAAAARRmVlUmVjaXBpZW50Q2xhc3MAAAAAAAACAAAAAAAAAAhQbGF0Zm9ybQAAAAEAAAAAAAAACkFnZW50T3duZXIAAAAAAAI=",
        "AAAAAQAAAJRBZ2dyZWdhdGUgc3VtbWFyeSBvZiBmZWUgbGlhYmlsaXRpZXMgYWNyb3NzIGFsbCBtYXJrZXRzLCBwYXJ0aXRpb25lZCBieQprbm93biByZWNpcGllbnQgY2xhc3MgYW5kIHN0cmljdGx5IHNlcGFyYXRlZCBmcm9tIHVzZXIgcHJpbmNpcGFsIGluIGN1c3RvZHkuAAAAAAAAABNGZWVMaWFiaWxpdHlTdW1tYXJ5AAAAAAkAAAAAAAAAE2FnZW50X293bmVyX2FjY3J1ZWQAAAAACwAAAAAAAAATYWdlbnRfb3duZXJfY2xhaW1lZAAAAAALAAAAAAAAABdhZ2VudF9vd25lcl9jb2xsZWN0aWJsZQAAAAALAAAAAAAAABBwbGF0Zm9ybV9hY2NydWVkAAAACwAAAAAAAAAQcGxhdGZvcm1fY2xhaW1lZAAAAAsAAAAAAAAAFHBsYXRmb3JtX2NvbGxlY3RpYmxlAAAACwAAAAAAAAAWdG90YWxfY29sbGVjdGlibGVfZmVlcwAAAAAACwAAAAAAAAASdG90YWxfd2l0aGRyYXdhYmxlAAAAAAALAAAAAAAAAA51c2VyX3ByaW5jaXBhbAAAAAAACw==",
        "AAAAAQAAAExWZXJzaW9uZWQgcHJldmlldyBlbnZlbG9wZS4gVGhlIGxlZ2FjeSBQYXlvdXRRdW90ZSBlbmNvZGluZyBzdGF5cyB1bmNoYW5nZWQuAAAAAAAAABRWZXJzaW9uZWRQYXlvdXRRdW90ZQAAAAIAAAAAAAAABXF1b3RlAAAAAAAH0AAAAAtQYXlvdXRRdW90ZQAAAAAAAAAAF3JvdW5kaW5nX3BvbGljeV92ZXJzaW9uAAAAAAQ=",
        "AAAAAQAAAUNCb3VuZGVkIGZlZS1wb2xpY3kgY29tcGF0aWJpbGl0eSBkZXNjcmlwdG9yIGZvciBnZW5lcmF0ZWQgY2xpZW50cy4KClJldHVybmVkIGJ5IGBnZXRfZmVlX3BvbGljeV9jb21wYXRpYmlsaXR5YCBpbiBPKDEpIGluc3RhbmNlIHN0b3JhZ2UgcmVhZHMgc28KZ2VuZXJhdGVkIGNsaWVudHMgYW5kIGluZGV4ZXJzIGNhbiB2ZXJpZnkgc3VwcG9ydGVkIHBvbGljeSBmaWVsZHMsIGhhcmQKY2FwcywgdGltZWxvY2ssIGVzY3JvdyBzY2FsZSwgcm91bmRpbmcgc2VtYW50aWNzLCBhbmQgbGl2ZS9wZW5kaW5nIHBvbGljeQpyZXZpc2lvbiB3aXRob3V0IG11dGF0aW5nIHN0YXRlLgAAAAAAAAAAFkZlZVBvbGljeUNvbXBhdGliaWxpdHkAAAAAAA4AAAAAAAAAC2Jwc19kaXZpc29yAAAAAAsAAAAAAAAAEGN1cnJlbnRfcmV2aXNpb24AAAAGAAAAAAAAABVjdXJyZW50X3RvdGFsX2ZlZV9icHMAAAAAAAAEAAAAAAAAABFleGFjdF91c2RjX2VzY3JvdwAAAAAAAAEAAAAAAAAAFGZlZV90aW1lbG9ja19zZWNvbmRzAAAABgAAAAAAAAASaGFzX3BlbmRpbmdfcG9saWN5AAAAAAABAAAAAAAAABFtYXhfdG90YWxfZmVlX2JwcwAAAAAAAAQAAAAAAAAACW1pbl9zdGFrZQAAAAAAAAsAAAAAAAAAC3Byb2ZpdF9vbmx5AAAAAAEAAAAAAAAAEnB1bGxfYmFzZWRfcGF5b3V0cwAAAAAAAQAAAAAAAAANcm91bmRpbmdfbW9kZQAAAAAAB9AAAAAPRmVlUm91bmRpbmdNb2RlAAAAAAAAAAAOc2NoZW1hX3ZlcnNpb24AAAAAAAQAAAAAAAAAEHN1cHBvcnRlZF9maWVsZHMAAAPqAAAAEQAAAAAAAAANdXNkY19kZWNpbWFscwAAAAAAAAQ=",
        "AAAAAQAAAG9SZWFkLW9ubHkgZGVzY3JpcHRvciBvZiB0aGUgY3VycmVudGx5IGFwcHJvdmVkIG9yYWNsZSByZXNvbHV0aW9uIGFuZCBjbGFpbQpleHBpcmF0aW9uIHBvbGljeSBlbmZvcmNlZCBvbiBjaGFpbi4AAAAAAAAAABpSZXNvbHV0aW9uRXhwaXJhdGlvblBvbGljeQAAAAAACAAAAExXaGV0aGVyIGFuIGBBY3RpdmVgIGNsYWltIGF1dG8tZXhwaXJlcyBvciByZWZ1bmRzIHdpdGhvdXQgb3JhY2xlCnJlc29sdXRpb24uAAAAGWFjdGl2ZV9jbGFpbV9hdXRvX2V4cGlyZXMAAAAAAAABAAAAdEFudGktc25pcGluZyBidWZmZXIgKHNlY29uZHMpIGJlZm9yZSBgZGVhZGxpbmVgIGR1cmluZyB3aGljaCBuZXcKY2hhbGxlbmdlcyBhcmUgcmVqZWN0ZWQgKGBDSEFMTEVOR0VfTE9DS19TRUNPTkRTYCkuAAAAFmNoYWxsZW5nZV9sb2NrX3NlY29uZHMAAAAAAAYAAABCTWF4aW11bSB2YWxpZCBvcmFjbGUgY29uZmlkZW5jZSBzY29yZSAoYE1BWF9DT05GSURFTkNFYCwgMC4uPTEwMCkuAAAAAAAObWF4X2NvbmZpZGVuY2UAAAAAAAQAAACRV2hldGhlciBhbiB1bmNoYWxsZW5nZWQgYE9wZW5gIGNsYWltIGF0IG9yIGFmdGVyIGBkZWFkbGluZWAgY2FuIGJlCnBlcm1pc3Npb25sZXNzbHkgY2FuY2VsbGVkIHZpYSBgdHJhbnNpdGlvbl9kZWFkbGluZWAgd2l0aCBmdWxsIGNyZWF0b3IKcmVmdW5kLgAAAAAAABlvcGVuX2NsYWltX2V4cGlyeV9jYW5jZWxzAAAAAAAAAQAAAERXaGV0aGVyIGFjdGl2ZSBjbGFpbXMgY2FuIG9ubHkgYmUgcmVzb2x2ZWQgYnkgdGhlIGNvbmZpZ3VyZWQgb3JhY2xlLgAAABZvcmFjbGVfb25seV9yZXNvbHV0aW9uAAAAAAABAAAATVRpbWVsb2NrIGRlbGF5IChzZWNvbmRzKSBmb3Igcm90YXRpbmcgdGhlIG9yYWNsZSAoYE9SQUNMRV9USU1FTE9DS19TRUNPTkRTYCkuAAAAAAAAF29yYWNsZV90aW1lbG9ja19zZWNvbmRzAAAAAAYAAAC9UG9zdC1kZWFkbGluZSByZXNvbHV0aW9uIGV4cGlyYXRpb24gd2luZG93IGluIHNlY29uZHMuCmAwYCBpbmRpY2F0ZXMgbm8gcG9zdC1kZWFkbGluZSBleHBpcnkgLyBubyBwZXJtaXNzaW9ubGVzcyB0aW1lb3V0CmZhbGxiYWNrIGZvciBhY3RpdmUgY2xhaW1zOyBvcmFjbGUgcmVzb2x1dGlvbiByZW1haW5zIGF1dGhvcml0YXRpdmUuAAAAAAAAGXJlc29sdXRpb25fZXhwaXJ5X3NlY29uZHMAAAAAAAAGAAAATUN1cnJlbnRseSBzdXBwb3J0ZWQgb24tY2hhaW4gdmVyZGljdCBlbmNvZGluZyB2ZXJzaW9uIChgVkVSRElDVF9WRVJTSU9OX1YxYCkuAAAAAAAAD3ZlcmRpY3RfdmVyc2lvbgAAAAAE",
        "AAAABQAAAAAAAAAAAAAACkZlZUFjY3J1ZWQAAAAAAAEAAAALZmVlX2FjY3J1ZWQAAAAABAAAAAAAAAACaWQAAAAAAAYAAAABAAAAAAAAAAlyZWNpcGllbnQAAAAAAAATAAAAAQAAAAAAAAAGYW1vdW50AAAAAAALAAAAAAAAAAAAAAASaXNfYWdlbnRfb3duZXJfZmVlAAAAAAABAAAAAAAAAAI=",
        "AAAABQAAAAAAAAAAAAAACkZlZUNsYWltZWQAAAAAAAEAAAALZmVlX2NsYWltZWQAAAAAAgAAAAAAAAAJcmVjaXBpZW50AAAAAAAAEwAAAAEAAAAAAAAABmFtb3VudAAAAAAACwAAAAAAAAAC",
        "AAAABQAAAAAAAAAAAAAACldpdGhkcmF3YWwAAAAAAAEAAAAKd2l0aGRyYXdhbAAAAAAAAgAAAAAAAAACdG8AAAAAABMAAAABAAAAAAAAAAZhbW91bnQAAAAAAAsAAAAAAAAAAg==",
        "AAAABQAAAAAAAAAAAAAADENsYWltQ3JlYXRlZAAAAAEAAAANY2xhaW1fY3JlYXRlZAAAAAAAAAMAAAAAAAAAAmlkAAAAAAAGAAAAAQAAAAAAAAAHY3JlYXRvcgAAAAATAAAAAQAAAAAAAAAIY2F0ZWdvcnkAAAAQAAAAAAAAAAI=",
        "AAAABQAAAHhFbWl0dGVkIHdoZW4gaW5pdGlhbCBlc2Nyb3cgaXMgZXN0YWJsaXNoZWQgZm9yIGEgY2xhaW0uClJlY29yZHMgdGhlIGluaXRpYWwgZnVuZGluZyBzdGF0ZSBmb3IgYWNjb3VudGluZyByZWNvbmNpbGlhdGlvbi4AAAAAAAAADEVzY3Jvd1NlZWRlZAAAAAEAAAANZXNjcm93X3NlZWRlZAAAAAAAAAQAAAAAAAAAAmlkAAAAAAAGAAAAAQAAAAAAAAAGZnVuZGVyAAAAAAATAAAAAQAAAAAAAAAGYW1vdW50AAAAAAALAAAAAAAAAAAAAAALZXNjcm93X3R5cGUAAAAAEAAAAAAAAAAC",
        "AAAABQAAAAAAAAAAAAAADE9yYWNsZVF1ZXVlZAAAAAEAAAANb3JhY2xlX3F1ZXVlZAAAAAAAAAIAAAAAAAAABG5leHQAAAATAAAAAQAAAAAAAAANZXhlY3V0YWJsZV9hdAAAAAAAAAYAAAAAAAAAAg==",
        "AAAABQAAAAAAAAAAAAAADUNsYWltUmVzb2x2ZWQAAAAAAAABAAAADmNsYWltX3Jlc29sdmVkAAAAAAAFAAAAAAAAAAJpZAAAAAAABgAAAAEAAAAAAAAAC3dpbm5lcl9zaWRlAAAAB9AAAAAKV2lubmVyU2lkZQAAAAAAAAAAAAAAAAAHc3VtbWFyeQAAAAAQAAAAAAAAAAAAAAAKY29uZmlkZW5jZQAAAAAABAAAAAAAAAAAAAAADWV2aWRlbmNlX2hhc2gAAAAAAAPuAAAAIAAAAAAAAAAC",
        "AAAABQAAAAAAAAAAAAAADU1hcmtldFNldHRsZWQAAAAAAAABAAAADm1hcmtldF9zZXR0bGVkAAAAAAAFAAAAAAAAAAJpZAAAAAAABgAAAAEAAAAAAAAACnRvdGFsX3BhaWQAAAAAAAsAAAAAAAAAAAAAAAp0b3RhbF9mZWVzAAAAAAALAAAAAAAAAEJFc2Nyb3cgbGVmdCBmb3IgY2hhbGxlbmdlcnMgdG8gcHVsbCB2aWEgYGNsYWltX2NoYWxsZW5nZXJfcGF5b3V0YC4AAAAAABNvd2VkX3RvX2NoYWxsZW5nZXJzAAAAAAsAAAAAAAAAAAAAAARkdXN0AAAACwAAAAAAAAAC",
        "AAAABQAAAAAAAAAAAAAADU9yYWNsZUNoYW5nZWQAAAAAAAABAAAADm9yYWNsZV9jaGFuZ2VkAAAAAAACAAAAAAAAAARuZXh0AAAAEwAAAAEAAAAAAAAACHByZXZpb3VzAAAD6AAAABMAAAAAAAAAAg==",
        "AAAABQAAANJPbmUgY2hhbGxlbmdlcidzIHNldHRsZW1lbnQuIFRvZ2V0aGVyIHdpdGggYENsYWltQ2hhbGxlbmdlZGAgYW5kCmBDbGFpbVJlc29sdmVkYCB0aGlzIGdpdmVzIGFuIG9mZi1jaGFpbiBpbmRleGVyIGV2ZXJ5dGhpbmcgaXQgbmVlZHMgdG8gZGVyaXZlCnBlci1hZGRyZXNzIHdpbi9sb3NzIHJlY29yZHMsIHdoaWNoIGFyZSBubyBsb25nZXIgdHJhY2tlZCBvbiBjaGFpbi4AAAAAAAAAAAAOQ2hhbGxlbmdlclBhaWQAAAAAAAEAAAAPY2hhbGxlbmdlcl9wYWlkAAAAAAYAAAAAAAAAAmlkAAAAAAAGAAAAAQAAAAAAAAAKY2hhbGxlbmdlcgAAAAAAEwAAAAEAAAAAAAAABXN0YWtlAAAAAAAACwAAAAAAAAAAAAAABWdyb3NzAAAAAAAACwAAAAAAAAAAAAAAA2ZlZQAAAAALAAAAAAAAAAAAAAADbmV0AAAAAAsAAAAAAAAAAg==",
        "AAAABQAAAR1UaGUgY3JlYXRvcidzIHJlZnVuZCBvZiBhbiB1bmNoYWxsZW5nZWQgY2xhaW0uIGByZWZ1bmRgIGxldHMgYW4gaW5kZXhlcgpyZWNvbmNpbGUgdGhlIHJlZnVuZCBhZ2FpbnN0IGBjcmVhdG9yX3N0YWtlYCBhbmQgZXNjcm93IHdpdGhvdXQgYSBzZWNvbmQKcmVhZDsgYHBhcmtlZGAgZGlzdGluZ3Vpc2hlcyBhIGRlbGl2ZXJlZCByZWZ1bmQgZnJvbSBvbmUgcGFya2VkIGFzIGEKd2l0aGRyYXdhYmxlIGJhbGFuY2Ugd2hlbiB0aGUgY3JlYXRvcidzIHRydXN0bGluZSByZWZ1c2VkIHRoZSB0cmFuc2Zlci4AAAAAAAAAAAAADkNsYWltQ2FuY2VsbGVkAAAAAAABAAAAD2NsYWltX2NhbmNlbGxlZAAAAAADAAAAAAAAAAJpZAAAAAAABgAAAAEAAAAAAAAABnJlZnVuZAAAAAAACwAAAAAAAAAAAAAABnBhcmtlZAAAAAAAAQAAAAAAAAAC",
        "AAAABQAAARZUaGUgdmVyc2lvbmVkIHZlcmRpY3Qgd3JpdHRlbiBhdCByZXNvbHV0aW9uLCBlbWl0dGVkIGFsb25nc2lkZQpgQ2xhaW1SZXNvbHZlZGAuCgpgQ2xhaW1SZXNvbHZlZGAga2VlcHMgaXRzIGV4aXN0aW5nIHNoYXBlIGZvciBjb21wYXRpYmxlIGluZGV4ZXJzOyB0aGlzIGV2ZW50CmNhcnJpZXMgdGhlIGV4cGxpY2l0IGVuY29kaW5nIHZlcnNpb24gc28gY29uc3VtZXJzIGNhbiBwaW4gdGhlIHZlcmRpY3QKZW5jb2Rpbmcgd2l0aG91dCBhIHNlY29uZCByZWFkIG9yIGEgc2NoZW1hIGd1ZXNzLgAAAAAAAAAAAA5WZXJkaWN0RW5jb2RlZAAAAAAAAQAAAA92ZXJkaWN0X2VuY29kZWQAAAAAAwAAAAAAAAACaWQAAAAAAAYAAAABAAAAAAAAAAd2ZXJzaW9uAAAAAAQAAAAAAAAAAAAAAAt3aW5uZXJfc2lkZQAAAAfQAAAACldpbm5lclNpZGUAAAAAAAAAAAAC",
        "AAAABQAAAAAAAAAAAAAAD0FnZW50QXR0cmlidXRlZAAAAAABAAAAEGFnZW50X2F0dHJpYnV0ZWQAAAACAAAAAAAAAAJpZAAAAAAABgAAAAEAAAAAAAAAFWFnZW50X293bmVyX3JlY2lwaWVudAAAAAAAABMAAAABAAAAAg==",
        "AAAABQAAAAAAAAAAAAAAD0NsYWltQ2hhbGxlbmdlZAAAAAABAAAAEGNsYWltX2NoYWxsZW5nZWQAAAADAAAAAAAAAAJpZAAAAAAABgAAAAEAAAAAAAAACmNoYWxsZW5nZXIAAAAAABMAAAABAAAAAAAAAAVzdGFrZQAAAAAAAAsAAAAAAAAAAg==",
        "AAAABQAAAKVFbWl0dGVkIHdoZW4gYSBjbGFpbSdzIGRlYWRsaW5lIGlzIHJlYWNoZWQgYW5kIGl0IHRyYW5zaXRpb25zIHRvIHNldHRsZW1lbnQtZWxpZ2libGUuClVzZWZ1bCBmb3IgaW5kZXhlcnMgYW5kIHdvcmtlcnMgdG8gaWRlbnRpZnkgY2xhaW1zIHJlYWR5IGZvciBvcmFjbGUgcmVzb2x1dGlvbi4AAAAAAAAAAAAAD0RlYWRsaW5lUmVhY2hlZAAAAAABAAAAEGRlYWRsaW5lX3JlYWNoZWQAAAAEAAAAAAAAAAJpZAAAAAAABgAAAAEAAAAAAAAACGRlYWRsaW5lAAAABgAAAAAAAAAAAAAAEGNoYWxsZW5nZXJfY291bnQAAAAEAAAAAAAAAAAAAAAMdG90YWxfc3Rha2VkAAAACwAAAAAAAAAC",
        "AAAABQAAAAAAAAAAAAAAD0ZlZVBvbGljeVF1ZXVlZAAAAAABAAAAEWZlZV9wb2xpY3lfcXVldWVkAAAAAAAABAAAAAAAAAAQcGxhdGZvcm1fZmVlX2JwcwAAAAQAAAAAAAAAAAAAABNhZ2VudF9vd25lcl9mZWVfYnBzAAAAAAQAAAAAAAAAAAAAABJwbGF0Zm9ybV9yZWNpcGllbnQAAAAAA+gAAAATAAAAAAAAAAAAAAANZXhlY3V0YWJsZV9hdAAAAAAAAAYAAAAAAAAAAg==",
        "AAAABQAAAAAAAAAAAAAAD09yYWNsZUNhbmNlbGxlZAAAAAABAAAAEG9yYWNsZV9jYW5jZWxsZWQAAAABAAAAAAAAAAljYW5jZWxsZWQAAAAAAAABAAAAAAAAAAI=",
        "AAAABQAAAAAAAAAAAAAAEEZlZVBvbGljeVVwZGF0ZWQAAAABAAAAEmZlZV9wb2xpY3lfdXBkYXRlZAAAAAAAAwAAAAAAAAAQcGxhdGZvcm1fZmVlX2JwcwAAAAQAAAAAAAAAAAAAABNhZ2VudF9vd25lcl9mZWVfYnBzAAAAAAQAAAAAAAAAAAAAABJwbGF0Zm9ybV9yZWNpcGllbnQAAAAAA+gAAAATAAAAAAAAAAI=",
        "AAAABQAAAHpFbWl0dGVkIG9uIGZpeGVkLW9kZHMgbGlxdWlkaXR5IHN0YXRlIGNoYW5nZXMgYmV5b25kIHJlc2VydmF0aW9ucy4KVHJhY2tzIGF2YWlsYWJsZSBjcmVhdG9yIGxpcXVpZGl0eSBmb3IgcmlzayBtYW5hZ2VtZW50LgAAAAAAAAAAABBMaXF1aWRpdHlVcGRhdGVkAAAAAQAAABFsaXF1aWRpdHlfdXBkYXRlZAAAAAAAAAQAAAAAAAAAAmlkAAAAAAAGAAAAAQAAAAAAAAAScmVzZXJ2ZWRfbGlhYmlsaXR5AAAAAAALAAAAAAAAAAAAAAATYXZhaWxhYmxlX2xpcXVpZGl0eQAAAAALAAAAAAAAAAAAAAATdG90YWxfY3JlYXRvcl9zdGFrZQAAAAALAAAAAAAAAAI=",
        "AAAABQAAAAAAAAAAAAAAEVdpdGhkcmF3YWxQZW5kaW5nAAAAAAAAAQAAABJ3aXRoZHJhd2FsX3BlbmRpbmcAAAAAAAIAAAAAAAAAAnRvAAAAAAATAAAAAQAAAAAAAAAGYW1vdW50AAAAAAALAAAAAAAAAAI=",
        "AAAABQAAAAAAAAAAAAAAEkZlZVBvbGljeUNhbmNlbGxlZAAAAAAAAQAAABRmZWVfcG9saWN5X2NhbmNlbGxlZAAAAAEAAAAAAAAACWNhbmNlbGxlZAAAAAAAAAEAAAAAAAAAAg==",
        "AAAABQAAARJEZWZlbnNpdmUgaGFsdDogdGhlIGNsYWltJ3MgYWNjb3VudGluZyBzaG93cyBjb3VudGVycGFydHkgZnVuZHMgb3IgYQpyZXNlcnZlZCBjcmVhdG9yIGxpYWJpbGl0eSB3aGlsZSBpdHMgbGlmZWN5Y2xlIHN0YXRlIGNsYWltcyB0byBiZSBgT3BlbmAuClRoZSBjYW5jZWxsYXRpb24gd2FzIHJlZnVzZWQgYW5kIE5PVEhJTkcgY2hhbmdlZCDigJQgdGhpcyBldmVudCBpcyB0aGUKb24tY2hhaW4gcmVjb3JkIGZvciBrZWVwZXJzLCBpbmRleGVycyBhbmQgaW5jaWRlbnQgcmVzcG9uc2UuAAAAAAAAAAAAE0NhbmNlbGxhdGlvblJlZnVzZWQAAAAAAQAAABRjYW5jZWxsYXRpb25fcmVmdXNlZAAAAAUAAAAAAAAAAmlkAAAAAAAGAAAAAQAAAAAAAAAQY2hhbGxlbmdlcl9jb3VudAAAAAQAAAAAAAAAAAAAABZ0b3RhbF9jaGFsbGVuZ2VyX3N0YWtlAAAAAAALAAAAAAAAAAAAAAAacmVzZXJ2ZWRfY3JlYXRvcl9saWFiaWxpdHkAAAAAAAsAAAAAAAAAAAAAAAZyZWFzb24AAAAAAAQAAAAAAAAAAg==",
        "AAAABQAAASVFbWl0dGVkIG9uIGV2ZXJ5IHN1Y2Nlc3NmdWwgbWFya2V0IG11dGF0aW9uIHdpdGggdGhlIGNsYWltJ3MgZXhwbGljaXQKcmV2aXNpb24gYWZ0ZXIgdGhlIGNoYW5nZS4gVGhlIHJldmlzaW9uIGluY3JlbWVudHMgb25seSBhZnRlciBhIHN1Y2Nlc3NmdWwKc3RhdGUgY2hhbmdlOyBhIHJlamVjdGVkIGludm9jYXRpb24gbGVhdmVzIGJvdGggcmV2aXNpb24gYW5kIGVzY3JvdyBpbnRhY3QsCnNvIGluZGV4ZXJzIGNhbiBvcmRlciBtdXRhdGlvbnMgYW5kIGRldGVjdCBnYXBzIHdpdGhvdXQgcmVwbGF5aW5nIHN0YXRlLgAAAAAAAAAAAAAUQ2xhaW1SZXZpc2lvblVwZGF0ZWQAAAABAAAAFmNsYWltX3JldmlzaW9uX3VwZGF0ZWQAAAAAAAMAAAAAAAAAAmlkAAAAAAAGAAAAAQAAAAAAAAAIcmV2aXNpb24AAAAGAAAAAAAAAAAAAAAGZXNjcm93AAAAAAALAAAAAAAAAAI=",
        "AAAABQAAAKtGcm96ZW4gZmVlIHRlcm1zIHdyaXR0ZW4gb250byBhIGNsYWltIGF0IGNyZWF0aW9uLiBJbmRleGVycyBjYW4gdHJlYXQgdGhpcyBhcwp0aGUgYXV0aG9yaXRhdGl2ZSBlY29ub21pY3MgZm9yIHRoZSBtYXJrZXQ7IGEgbGF0ZXIgYEZlZVBvbGljeVVwZGF0ZWRgIG11c3QKbm90IHJld3JpdGUgdGhlbS4AAAAAAAAAABRGZWVQb2xpY3lTbmFwc2hvdHRlZAAAAAEAAAAWZmVlX3BvbGljeV9zbmFwc2hvdHRlZAAAAAAABQAAAAAAAAACaWQAAAAAAAYAAAABAAAAAAAAABBwbGF0Zm9ybV9mZWVfYnBzAAAABAAAAAAAAAAAAAAAE2FnZW50X293bmVyX2ZlZV9icHMAAAAABAAAAAAAAAAAAAAAEnBsYXRmb3JtX3JlY2lwaWVudAAAAAAD6AAAABMAAAAAAAAAAAAAABVhZ2VudF9vd25lcl9yZWNpcGllbnQAAAAAAAPoAAAAEwAAAAAAAAAC",
        "AAAABQAAAAAAAAAAAAAAFE93bmVyc2hpcFRyYW5zZmVycmVkAAAAAQAAABVvd25lcnNoaXBfdHJhbnNmZXJyZWQAAAAAAAACAAAAAAAAAARuZXh0AAAAEwAAAAEAAAAAAAAACHByZXZpb3VzAAAD6AAAABMAAAAAAAAAAg==",
        "AAAABQAAAH1MaWZlY3ljbGUgc3RhdGUgdHJhbnNpdGlvbiBldmVudCBmb3IgYXVkaXRpbmcgYW5kIG1vbml0b3JpbmcuCkVtaXR0ZWQgb24gZXZlcnkgc3RhdGUgY2hhbmdlIHdpdGggdGhlIHByZXZpb3VzIGFuZCBuZXcgc3RhdGVzLgAAAAAAAAAAAAAWQ2xhaW1TdGF0ZVRyYW5zaXRpb25lZAAAAAAAAQAAABhjbGFpbV9zdGF0ZV90cmFuc2l0aW9uZWQAAAAEAAAAAAAAAAJpZAAAAAAABgAAAAEAAAAAAAAACmZyb21fc3RhdGUAAAAAAAQAAAAAAAAAAAAAAAh0b19zdGF0ZQAAAAQAAAAAAAAAAAAAAAl0aW1lc3RhbXAAAAAAAAAGAAAAAAAAAAI=",
        "AAAABQAAAdRUcmFuc2l0aW9uIHJlY2VpcHQgZW1pdHRlZCB3aGVuIGEgcXVldWVkIGZlZSBwb2xpY3kgKGFuZCBwb3NzaWJseSBpdHMKcmVjaXBpZW50KSB0YWtlcyBlZmZlY3QuCgpgcHJldmlvdXNfcGxhdGZvcm1fcmVjaXBpZW50YCBpcyB0aGUgaWRlbnRpdHkgdGhhdCBhY2NydWVkIGxpYWJpbGl0aWVzCnVuZGVyIHRoZSBwcmlvciBwb2xpY3kgc3RpbGwgYmVsb25nIHRvOyBgcGxhdGZvcm1fcmVjaXBpZW50YCBpcyB0aGUgbmV3CmVmZmVjdGl2ZSByZWNpcGllbnQuIFRvZ2V0aGVyIHdpdGggYGVmZmVjdGl2ZV9yZXZpc2lvbmAgdGhpcyBsZXRzIGFuCmluZGV4ZXIgYXR0cmlidXRlIGV2ZXJ5IGFjY3J1ZWQgZmVlIHRvIHRoZSBwb2xpY3kgcmV2aXNpb24gdGhhdCB3YXMgaW4KZm9yY2Ugd2hlbiBpdCB3YXMgbWludGVkLCBzbyBhIHJlY2lwaWVudCByb3RhdGlvbiBjYW4gbmV2ZXIgb2JzY3VyZQpleGlzdGluZyBsaWFiaWxpdGllcy4AAAAAAAAAGEZlZVJlY2lwaWVudFRyYW5zaXRpb25lZAAAAAEAAAAaZmVlX3JlY2lwaWVudF90cmFuc2l0aW9uZWQAAAAAAAQAAAAAAAAAEmVmZmVjdGl2ZV9yZXZpc2lvbgAAAAAABgAAAAAAAAAAAAAAG3ByZXZpb3VzX3BsYXRmb3JtX3JlY2lwaWVudAAAAAPoAAAAEwAAAAAAAAAAAAAAEnBsYXRmb3JtX3JlY2lwaWVudAAAAAAD6AAAABMAAAAAAAAAAAAAAAxlZmZlY3RpdmVfYXQAAAAGAAAAAAAAAAI=",
        "AAAABQAAAN1DYW5vbmljYWwgcmVzb2x1dGlvbiBpbnRlbnQgZGlnZXN0IHJlY29yZGVkIGF0IHNldHRsZW1lbnQuIEJpbmRzIHRoZSB2ZXJkaWN0LAp0aGUgZXZpZGVuY2UgZGlnZXN0LCB0aGUgY2xhaW0gcmV2aXNpb24gYW5kIHRoZSBvcmFjbGUgaWRlbnRpdHkgc28gYW4gaW5kZXhlcgpjYW4gdmVyaWZ5IHRoYXQgdGhlIHNldHRsZWQgcmVjb3JkIG1hdGNoZXMgdGhlIGF1dGhvcml6ZWQgaW50ZW50LgAAAAAAAAAAAAAYUmVzb2x1dGlvbkludGVudFJlY29yZGVkAAAAAQAAABpyZXNvbHV0aW9uX2ludGVudF9yZWNvcmRlZAAAAAAABAAAAAAAAAACaWQAAAAAAAYAAAABAAAAAAAAAA1pbnRlbnRfZGlnZXN0AAAAAAAD7gAAACAAAAAAAAAAAAAAAA5jbGFpbV9yZXZpc2lvbgAAAAAABgAAAAAAAAAAAAAABm9yYWNsZQAAAAAAEwAAAAAAAAAC",
        "AAAABQAAARhBIGZpeGVkLW9kZHMgY2hhbGxlbmdlIGNvbnN1bWVkIHBhcnQgb2YgdGhlIGNyZWF0b3IncyBsaXF1aWRpdHkgZ3VhcmFudGVlLgpgcmVzZXJ2ZWRfY3JlYXRvcl9saWFiaWxpdHlgIGFuZCBgYXZhaWxhYmxlX2NyZWF0b3JfbGlxdWlkaXR5YCBhcmUgc25hcHNob3RzCmFmdGVyIHRoaXMgY2hhbGxlbmdlLCBzbyBhbiBpbmRleGVyIGNhbiBhdWRpdCB0aGUgbGltaXQgd2l0aG91dCByZXBsYXlpbmcKdGhlIHJvc3RlciBvciB0cnVzdGluZyBhIHN0YWxlIHJlYWQtaW5kZXggY2FsY3VsYXRpb24uAAAAAAAAABpGaXhlZE9kZHNMaXF1aWRpdHlSZXNlcnZlZAAAAAAAAQAAAB1maXhlZF9vZGRzX2xpcXVpZGl0eV9yZXNlcnZlZAAAAAAAAAcAAAAAAAAAAmlkAAAAAAAGAAAAAQAAAAAAAAAKY2hhbGxlbmdlcgAAAAAAEwAAAAEAAAAAAAAABXN0YWtlAAAAAAAACwAAAAAAAAAAAAAABWdyb3NzAAAAAAAACwAAAAAAAAAAAAAABnByb2ZpdAAAAAAACwAAAAAAAAAAAAAAGnJlc2VydmVkX2NyZWF0b3JfbGlhYmlsaXR5AAAAAAALAAAAAAAAAAAAAAAbYXZhaWxhYmxlX2NyZWF0b3JfbGlxdWlkaXR5AAAAAAsAAAAAAAAAAg==",
        "AAAAAgAAAAAAAAAAAAAAB0RhdGFLZXkAAAAAHgAAAAAAAAAeT25lLXRpbWUgaW5pdGlhbGlzYXRpb24gZ3VhcmQuAAAAAAAESW5pdAAAAAAAAAAAAAAABU93bmVyAAAAAAAAAAAAAAAAAAAGT3JhY2xlAAAAAAAAAAAAAAAAAARVc2RjAAAAAAAAAAAAAAAGUG9saWN5AAAAAAAAAAAAAAAAAAdQZW5kaW5nAAAAAAAAAADDQWN0aXZlIGZlZS1wb2xpY3kgcmV2aXNpb24gd2hlbiB0aGUgY3VycmVudCBwZW5kaW5nIHBvbGljeSB3YXMgcXVldWVkLgpLZXB0IHNlcGFyYXRlIGZyb20gYFBlbmRpbmdGZWVQb2xpY3lgIHNvIGFkZGluZyB0aGlzIGd1YXJkIGRvZXMgbm90CmNoYW5nZSB0aGUgc2VyaWFsaXplZCBzaGFwZSBvZiBhbiBhbHJlYWR5IHF1ZXVlZCBwb2xpY3kuAAAAABlQZW5kaW5nUG9saWN5QmFzZVJldmlzaW9uAAAAAAAAAAAAADpRdWV1ZWQgb3JhY2xlIHJvdGF0aW9uIChzZXBhcmF0ZSBmcm9tIGZlZS1wb2xpY3kgUGVuZGluZykuAAAAAAANUGVuZGluZ09yYWNsZQAAAAAAAAAAAAAAAAAACkNsYWltQ291bnQAAAAAAAAAAAAAAAAADVRvdGFsUmVzb2x2ZWQAAAAAAAAAAAAAAAAAAAtGZWVzQWNjcnVlZAAAAAAAAAAAAAAAAAtGZWVzQ2xhaW1lZAAAAAAAAAAAIUN1bXVsYXRpdmUgcGxhdGZvcm0gZmVlcyBhY2NydWVkLgAAAAAAABNQbGF0Zm9ybUZlZXNBY2NydWVkAAAAAAAAAAAhQ3VtdWxhdGl2ZSBwbGF0Zm9ybSBmZWVzIGNsYWltZWQuAAAAAAAAE1BsYXRmb3JtRmVlc0NsYWltZWQAAAAAAAAAACRDdW11bGF0aXZlIGFnZW50IG93bmVyIGZlZXMgYWNjcnVlZC4AAAAVQWdlbnRPd25lckZlZXNBY2NydWVkAAAAAAAAAAAAACRDdW11bGF0aXZlIGFnZW50IG93bmVyIGZlZXMgY2xhaW1lZC4AAAAVQWdlbnRPd25lckZlZXNDbGFpbWVkAAAAAAAAAAAAADdUb3RhbCBjdXJyZW50IHdpdGhkcmF3YWJsZSBiYWxhbmNlIGFjcm9zcyBhbGwgYWNjb3VudHMuAAAAABFUb3RhbFdpdGhkcmF3YWJsZQAAAAAAAAEAAAAAAAAABUNsYWltAAAAAAAAAQAAAAYAAAABAAAAAAAAAAtDaGFsbGVuZ2VycwAAAAABAAAABgAAAAEAAACWVmVyc2lvbmVkIHZlcmRpY3Qgd3JpdHRlbiBhdCByZXNvbHV0aW9uLiBBYnNlbnQgb24gY2xhaW1zIHJlc29sdmVkCmJlZm9yZSB2ZXJkaWN0cyB3ZXJlIHZlcnNpb25lZDsgcmVhZGVycyBmYWxsIGJhY2sgdG8gYENsYWltLndpbm5lcl9zaWRlYApmb3IgdGhvc2UuAAAAAAAHVmVyZGljdAAAAAABAAAABgAAAAEAAAAvUHVsbC1wYXltZW50IGZhbGxiYWNrIGZvciBmYWlsZWQgcGF5b3V0IHB1c2hlcy4AAAAADFdpdGhkcmF3YWJsZQAAAAEAAAATAAAAAQAAADpMaWZldGltZSBmZWVzIGFscmVhZHkgcHVsbGVkIGJ5IG9uZSByZWNpcGllbnQgKG1vbm90b25pYykuAAAAAAALQ2xhaW1lZEZlZXMAAAAAAQAAABMAAAABAAAAJEFjY3J1ZWQgcGxhdGZvcm0gZmVlcyBwZXIgcmVjaXBpZW50LgAAAA9BY2NydWVkUGxhdGZvcm0AAAAAAQAAABMAAAABAAAAJ0FjY3J1ZWQgYWdlbnQgb3duZXIgZmVlcyBwZXIgcmVjaXBpZW50LgAAAAARQWNjcnVlZEFnZW50T3duZXIAAAAAAAABAAAAEwAAAAEAAAA1QWNjcnVlZCwgdW5jbGFpbWVkIGZlZXMuIEFsd2F5cyBwdWxsZWQsIG5ldmVyIHB1c2hlZC4AAAAAAAAHQWNjcnVlZAAAAAABAAAAEwAAAAEAAABMUmVtYXRjaCBwYXJlbnQgbGluayB2YWxpZGF0aW9uIGNhY2hlOiAocGFyZW50X2lkLCBjaGlsZF9pZCkgLT4gUmVtYXRjaFN0YXR1cwAAAA1SZW1hdGNoUGFyZW50AAAAAAAAAgAAAAYAAAAGAAAAAQAAAE1QZXItY3JlYXRvciBjbGFpbSBpbmRleCBwYWdlOiAoY3JlYXRvciwgcGFnZV9pbmRleCkgLT4gVmVjPHU2ND4gb2YgY2xhaW0gaWRzLgAAAAAAAA1DcmVhdG9yQ2xhaW1zAAAAAAAAAgAAABMAAAAEAAAAAQAAAD5QZXItY3JlYXRvciB0b3RhbCBjbGFpbSBjb3VudCwgdXNlZCB0byBkZXJpdmUgdGhlIHBhZ2UgbGF5b3V0LgAAAAAAEUNyZWF0b3JDbGFpbUNvdW50AAAAAAAAAQAAABMAAAABAAAAOVBlci1jbGFpbSBoaXN0b3J5IGhlYWQgKCM3ODEpOiBsYXRlc3Qgc2VxICsgZ2VuZXNpcyBmbGFnLgAAAAAAABBDbGFpbUhpc3RvcnlIZWFkAAAAAQAAAAYAAAABAAAAP09uZSByZWNvcmRlZCBjbGFpbSB0cmFuc2l0aW9uICgjNzgxKSwga2V5ZWQgYnkgKGNsYWltX2lkLCBzZXEpLgAAAAARQ2xhaW1IaXN0b3J5RW50cnkAAAAAAAACAAAABgAAAAQ=",
        "AAAAAAAAAAAAAAAIZ2V0X3VzZGMAAAAAAAAAAQAAA+kAAAATAAAAAw==",
        "AAAAAAAAAItTb2xpZGl0eSB1c2VkIGBtc2cuc2VuZGVyYDsgU29yb2JhbiBoYXMgbm8gZXF1aXZhbGVudCBmb3IgYSB0b3AtbGV2ZWwKY2FsbCwgc28gdGhlIGJlbmVmaWNpYXJ5IGlzIGFuIGV4cGxpY2l0IGFyZ3VtZW50IHRoYXQgbXVzdCBhdXRob3JpemUuAAAAAAh3aXRoZHJhdwAAAAEAAAAAAAAAA3dobwAAAAATAAAAAQAAA+kAAAALAAAAAw==",
        "AAAAAAAAAAAAAAAJZ2V0X2NsYWltAAAAAAAAAQAAAAAAAAAIY2xhaW1faWQAAAAGAAAAAQAAA+kAAAfQAAAABUNsYWltAAAAAAAAAw==",
        "AAAAAAAAAAAAAAAJZ2V0X293bmVyAAAAAAAAAAAAAAEAAAPpAAAAEwAAAAM=",
        "AAAAAAAAAAAAAAAKY2xhaW1fZmVlcwAAAAAAAQAAAAAAAAADd2hvAAAAABMAAAABAAAD6QAAAAsAAAAD",
        "AAAAAAAAAAAAAAAKZ2V0X29yYWNsZQAAAAAAAAAAAAEAAAPpAAAAEwAAAAM=",
        "AAAAAAAAACZDb25zdHJ1Y3RvciBlcXVpdmFsZW50LCBjYWxsYWJsZSBvbmNlLgAAAAAACmluaXRpYWxpemUAAAAAAAYAAAAAAAAABW93bmVyAAAAAAAAEwAAAAAAAAAGb3JhY2xlAAAAAAATAAAAAAAAAAp1c2RjX3Rva2VuAAAAAAATAAAAAAAAABBwbGF0Zm9ybV9mZWVfYnBzAAAABAAAAAAAAAATYWdlbnRfb3duZXJfZmVlX2JwcwAAAAAEAAAAAAAAABJwbGF0Zm9ybV9yZWNpcGllbnQAAAAAA+gAAAATAAAAAQAAA+kAAAACAAAAAw==",
        "AAAAAAAAAQNUaGUgY2xhaW0ncyB2ZXJkaWN0IHdpdGggaXRzIGV4cGxpY2l0IGVuY29kaW5nIHZlcnNpb24uCgpSZWZ1c2VzIHdpdGggYEVycm9yOjpVbnN1cHBvcnRlZFZlcmRpY3RWZXJzaW9uYCBpZiB0aGUgc3RvcmVkIHZlcmRpY3Qgd2FzCndyaXR0ZW4gYnkgYW4gZW5jb2RpbmcgdGhpcyBjb250cmFjdCBkb2VzIG5vdCB1bmRlcnN0YW5kLCBhbmQgd2l0aApgRXJyb3I6OkNsYWltTm90UmVzb2x2ZWRgIGlmIHRoZSBjbGFpbSBoYXMgbm90IGJlZW4gcmVzb2x2ZWQuAAAAAAtnZXRfdmVyZGljdAAAAAABAAAAAAAAAAhjbGFpbV9pZAAAAAYAAAABAAAD6QAAB9AAAAAHVmVyZGljdAAAAAAD",
        "AAAAAAAAAAAAAAAMY2FuY2VsX2NsYWltAAAAAQAAAAAAAAAIY2xhaW1faWQAAAAGAAAAAQAAA+kAAAACAAAAAw==",
        "AAAAAAAAAAAAAAAMY3JlYXRlX2NsYWltAAAAAgAAAAAAAAAHY3JlYXRvcgAAAAATAAAAAAAAAAZwYXJhbXMAAAAAB9AAAAAMQ3JlYXRlUGFyYW1zAAAAAQAAA+kAAAAGAAAAAw==",
        "AAAAAAAAAAAAAAAMcXVldWVfb3JhY2xlAAAAAQAAAAAAAAAKbmV3X29yYWNsZQAAAAAAEwAAAAEAAAPpAAAAAgAAAAM=",
        "AAAAAAAAAAAAAAANY2FuY2VsX29yYWNsZQAAAAAAAAAAAAABAAAD6QAAAAIAAAAD",
        "AAAAAAAAAAAAAAANcmVzb2x2ZV9jbGFpbQAAAAAAAAUAAAAAAAAACGNsYWltX2lkAAAABgAAAAAAAAALd2lubmVyX3NpZGUAAAAH0AAAAApXaW5uZXJTaWRlAAAAAAAAAAAAB3N1bW1hcnkAAAAAEAAAAAAAAAAKY29uZmlkZW5jZQAAAAAABAAAAAAAAAANZXZpZGVuY2VfaGFzaAAAAAAAA+4AAAAgAAAAAQAAA+kAAAACAAAAAw==",
        "AAAAAAAAAC1QZXJtaXNzaW9ubGVzcyBvbmNlIHRoZSB0aW1lbG9jayBoYXMgZWxhcHNlZC4AAAAAAAAOZXhlY3V0ZV9vcmFjbGUAAAAAAAAAAAABAAAD6QAAAAIAAAAD",
        "AAAAAAAAAAAAAAAOZ2V0X2NsYWltX2ZlZXMAAAAAAAEAAAAAAAAACGNsYWltX2lkAAAABgAAAAEAAAPpAAAH0AAAAAxDbGFpbUZlZVZpZXcAAAAD",
        "AAAAAAAAAAAAAAAOZ2V0X2ZlZV9wb2xpY3kAAAAAAAAAAAABAAAD6QAAB9AAAAAJRmVlUG9saWN5AAAAAAAAAw==",
        "AAAAAAAAAAAAAAAPY2hhbGxlbmdlX2NsYWltAAAAAAQAAAAAAAAACmNoYWxsZW5nZXIAAAAAABMAAAAAAAAACGNsYWltX2lkAAAABgAAAAAAAAAMc3Rha2VfYW1vdW50AAAACwAAAAAAAAAKaW52aXRlX2tleQAAAAAD6AAAABAAAAABAAAD6QAAAAIAAAAD",
        "AAAAAAAAAfFSZWFkLW9ubHkgcHJlZmxpZ2h0IGZvciBhIGNsYWltIHJlc29sdXRpb24gKCM3NzkpLgoKUmV0dXJucyBzdHJ1Y3R1cmFsIGVsaWdpYmlsaXR5IChsaWZlY3ljbGUgKyBjb25zdHJhaW50cykgc2VwYXJhdGVseQpmcm9tIHRoZSAiYSBzaWduZWQgc3VibWlzc2lvbiB3aWxsIHN0aWxsIG5lZWQgdGhlIG9yYWNsZSdzIGF1dGgiCnNpZ25hbC4gKipOZXZlciBtdXRhdGVzIHN0YXRlKio6IG5vIGByZXF1aXJlX2F1dGhgLCBubyBzdG9yYWdlIHdyaXRlLApubyBUVEwgYnVtcCwgbm8gZXZlbnQuIENhbGxlcnMgdGhhdCB3YW50IHRvIGtub3cgd2hldGhlciBhIGxhdGVyCmByZXNvbHZlX2NsYWltYCAqd2lsbCBzdWNjZWVkKiBtdXN0IHN0aWxsIHRyZWF0IGEgc3VjY2Vzc2Z1bApwcmVmbGlnaHQgYXMgbmVjZXNzYXJ5LCBub3Qgc3VmZmljaWVudCDigJQgYHByZWZsaWdodF9jbGFpbWAgc2F5cwpub3RoaW5nIGFib3V0IHRoZSB2ZXJkaWN0IHRoZSBvcmFjbGUgd291bGQgc3VibWl0LgAAAAAAAA9wcmVmbGlnaHRfY2xhaW0AAAAAAQAAAAAAAAAIY2xhaW1faWQAAAAGAAAAAQAAA+kAAAfQAAAADkNsYWltUHJlZmxpZ2h0AAAAAAAD",
        "AAAAAAAAAAAAAAAQZ2V0X2FjY3J1ZWRfZmVlcwAAAAEAAAAAAAAAA3dobwAAAAATAAAAAQAAAAs=",
        "AAAAAAAABABCYXRjaC1yZWFkIHVwIHRvIFtgTUFYX0JBVENIX1NJWkVgXSBjbGFpbXMgaW4gb25lIHNpbXVsYXRlZCBjYWxsLgoKUmV0dXJucyBhIGBWZWM8T3B0aW9uPENsYWltPj5gIHdob3NlIGxlbmd0aCBlcXVhbHMgYGlkcy5sZW4oKWAuIEVhY2ggc2xvdApob2xkcyBgU29tZShjbGFpbSlgIHdoZW4gdGhlIGlkIGV4aXN0cywgb3IgYE5vbmVgIHdoZW4gaXQgZG9lcyBub3QuIFRoZQpzbG90IHBvc2l0aW9ucyBtaXJyb3IgdGhlIGlucHV0IHBvc2l0aW9ucyBleGFjdGx5LCBzbyBjYWxsZXJzIGNhbiB6aXAgdGhlCnJlc3VsdCBhZ2FpbnN0IHRoZWlyIGlkIGxpc3Qgd2l0aG91dCBhbnkgYm9va2tlZXBpbmc6CgpgYGB0ZXh0CmlkcyAgICA9IFsxLCA5OTksIDNdCnJlc3VsdCA9IFtTb21lKGNsYWltXzEpLCBOb25lLCBTb21lKGNsYWltXzMpXQpgYGAKCiMgQmVoYXZpb3IgZ3VhcmFudGVlcwoKLSAqKlB1cmUgcmVhZC4qKiBObyBtb25leSwgbm8gYXV0aCwgbm8gc3RhdGUgbXV0YXRpb24uIFNhZmUgdG8gY2FsbCBmcm9tCmFueSBjb250ZXh0LCBpbmNsdWRpbmcgdW5zaWduZWQgc2ltdWxhdGlvbi4KLSAqKlBvc2l0aW9uLXN0YWJsZS4qKiBUaGUgb3V0cHV0IGxlbmd0aCBhbHdheXMgZXF1YWxzIHRoZSBpbnB1dCBsZW5ndGguCi0gKipOb24tcGFuaWNraW5nLioqIEFuIHVua25vd24gaWQgeWllbGRzIGBOb25lYDsgaXQgZG9lcyBub3QgYWJvcnQgdGhlCmNhbGwgb3IgcmV0dXJuIGFuIGVycm9yIGZvciB0aGF0IHNsb3QuCi0gKipEdXBsaWNhdGUgaWRzLioqIEVhY2ggb2NjdXJyZW5jZSBpcyByZXNvbHZlZCBpbmRlcGVuZGVudGx5LiBUd28gc2xvdHMKZm9yIHRoZSBzYW1lIGlkIHJldHVybiB0aGUgc2FtZSBgQ2xhaW1gIHZhbHVlLCBib3RoIGBTb21lKOKApilgLiBUaGlzIGlzCmludGVudGlvbmFsOiB0aGUgZnVuY3Rpb24gaXMgaWRlbXBvdGVudCBhbmQgdGhlIG9uLWNoYWluIHN0YXRlIGlzIHRoZQpzYW1lIGFuc3dlciBmb3IgYm90aCBwb3NpdGlvbnMuCi0gKipDaGFsbGVuZ2VyIHJvc3RlcnMgZXhjbHVkAAAAEGdldF9jbGFpbXNfYmF0Y2gAAAABAAAAAAAAAANpZHMAAAAD6gAAAAYAAAABAAAD6QAAA+oAAAPoAAAH0AAAAAVDbGFpbQAAAAAAAAM=",
        "AAAAAAAAADlDb252ZW5pZW5jZSB2aWV3IHJldHVybmluZyBvbmx5IHRoZSBkZWNvZGVkIHZlcmRpY3Qgc2lkZS4AAAAAAAAQZ2V0X3ZlcmRpY3Rfc2lkZQAAAAEAAAAAAAAACGNsYWltX2lkAAAABgAAAAEAAAPpAAAH0AAAAApXaW5uZXJTaWRlAAAAAAAD",
        "AAAAAAAAAAAAAAAQZ2V0X3dpdGhkcmF3YWJsZQAAAAEAAAAAAAAAA3dobwAAAAATAAAAAQAAAAs=",
        "AAAAAAAAAAAAAAAQcXVldWVfZmVlX3BvbGljeQAAAAMAAAAAAAAAEHBsYXRmb3JtX2ZlZV9icHMAAAAEAAAAAAAAABNhZ2VudF9vd25lcl9mZWVfYnBzAAAAAAQAAAAAAAAAEnBsYXRmb3JtX3JlY2lwaWVudAAAAAAD6AAAABMAAAABAAAD6QAAAAIAAAAD",
        "AAAAAAAAAAAAAAARY2FuY2VsX2ZlZV9wb2xpY3kAAAAAAAAAAAAAAQAAA+kAAAACAAAAAw==",
        "AAAAAAAAA+tPbmUgYm91bmRlZCBwYWdlIG9mIGEgY2xhaW0ncyB0cmFuc2l0aW9uIGhpc3RvcnkgKCM3ODEpLCBvbGRlc3QgZmlyc3QuCgpFYWNoIHRyYW5zaXRpb24gY2FycmllcyBpdHMgc3RhYmxlIGlkZW50aXR5IGAoY2xhaW1faWQsIHNlcSlgOyBgc2VxYApzdGFydHMgYXQgMSBhbmQgaXMgbmV2ZXIgcmV1c2VkLCBzbyBhIHJlZmVyZW5jZSBzdGF5cyB2YWxpZCBhcyBuZXcKdHJhbnNpdGlvbnMgYXJlIGFwcGVuZGVkLiBSZXR1cm5zIHRyYW5zaXRpb25zIHdpdGggYHNlcSA+IGN1cnNvcmAKKGBjdXJzb3IgPSAwYCBmb3IgdGhlIGZpcnN0IHBhZ2U7IHRoZW4gdGhlIHByZXZpb3VzIGBuZXh0X2N1cnNvcmApLgoKQm91bmRlZDogYXQgbW9zdCBgTUFYX0hJU1RPUllfUEFHRV9TSVpFYCAoNTApIGVudHJpZXMgcGVyIGNhbGw7CmBsaW1pdCA9IDBgIG1lYW5zIHRoYXQgbWF4aW11bSBhbmQgYSBsYXJnZXIgYGxpbWl0YCBpcyByZWZ1c2VkIHdpdGgKYEVycm9yOjpIaXN0b3J5UGFnZVRvb0xhcmdlYCBiZWZvcmUgYW55IHN0b3JhZ2UgcmVhZC4gVGhlIHJlYWQgb3BlbnMgb25lCmVudHJ5IHBlciByZXR1cm5lZCB0cmFuc2l0aW9uIHBsdXMgdGhlIGNsYWltJ3MgaGlzdG9yeSBoZWFkIGFuZCBuZXZlcgp0aGUgY2hhbGxlbmdlciByb3N0ZXIsIHNvIGl0cyBjb3N0IGlzIE8ocGFnZSksIG5vdCBPKGNoYWxsZW5nZXJzKS4KCkluY29tcGxldGUgaGlzdG9yeSBpcyBleHBsaWNpdDogYG5leHRfY3Vyc29yYCBpcyBgU29tZWAgd2hpbGUgbGF0ZXIKdHJhbnNpdGlvbnMgZXhpc3QsIGBmcm9tX2dlbmVzaXMgPT0gZmFsc2VgIG1lYW5zIHRyYW5zaXRpb25zIGJlZm9yZQpzZXEgMSB3ZXJlIG5ldmVyIHJlY29yZGVkIG9uIGNoYWluIChjbGFpbSBwcmVkYXRlcyBoaXN0b3J5IHRyYWNraW5nKSwKYW5kIGBtaXNzaW5nX3NlcWAgbmFtZXMgYW4gYXJjaGl2ZWQgZW50cnkgdGhlIHBhZ2Ugc3RvcHBlZCBhdC4KVW5rbm93biBjbGFpbSBpZHMgcmV0dXJuIGBFcnJvcjo6Q2xhaW1Ob3RGb3VuZGAuAAAAABFnZXRfY2xhaW1faGlzdG9yeQAAAAAAAAMAAAAAAAAACGNsYWltX2lkAAAABgAAAAAAAAAGY3Vyc29yAAAAAAAEAAAAAAAAAAVsaW1pdAAAAAAAAAQAAAABAAAD6QAAB9AAAAAQQ2xhaW1IaXN0b3J5UGFnZQAAAAM=",
        "AAAAAAAAAC1QZXJtaXNzaW9ubGVzcyBvbmNlIHRoZSB0aW1lbG9jayBoYXMgZWxhcHNlZC4AAAAAAAASZXhlY3V0ZV9mZWVfcG9saWN5AAAAAAAAAAAAAQAAA+kAAAACAAAAAw==",
        "AAAAAAAAAQhQYWdpbmF0ZWQgbGlzdCBvZiBjbGFpbSBpZHMgY3JlYXRlZCBieSBgY3JlYXRvcmAsIGluIGNyZWF0aW9uIG9yZGVyLgoKUmV0dXJucyB1cCB0byBgbGltaXRgIGlkcyBzdGFydGluZyBhdCBgb2Zmc2V0YCAoMC1iYXNlZCkgdG9nZXRoZXIgd2l0aAp0aGUgY3JlYXRvcidzIHRvdGFsIGNsYWltIGNvdW50LiBBbiBgb2Zmc2V0YCBiZXlvbmQgdGhlIGVuZCBvZiB0aGUgaW5kZXgKcmV0dXJucyBhbiBlbXB0eSBgVmVjYCB3aXRoIGB0b3RhbGAgc2V0IGNvcnJlY3RseS4AAAASZ2V0X2NyZWF0b3JfY2xhaW1zAAAAAAADAAAAAAAAAAdjcmVhdG9yAAAAABMAAAAAAAAABm9mZnNldAAAAAAABAAAAAAAAAAFbGltaXQAAAAAAAAEAAAAAQAAA+kAAAPtAAAAAgAAA+oAAAAGAAAABAAAAAM=",
        "AAAAAAAAAAAAAAASZ2V0X3BlbmRpbmdfb3JhY2xlAAAAAAAAAAAAAQAAA+gAAAfQAAAADVBlbmRpbmdPcmFjbGUAAAA=",
        "AAAAAAAAAAAAAAASZ2V0X3BsYXRmb3JtX3N0YXRzAAAAAAAAAAAAAQAAA+kAAAfQAAAADVBsYXRmb3JtU3RhdHMAAAAAAAAD",
        "AAAAAAAAAAAAAAASdHJhbnNmZXJfb3duZXJzaGlwAAAAAAABAAAAAAAAAAluZXdfb3duZXIAAAAAAAATAAAAAQAAA+kAAAACAAAAAw==",
        "AAAAAAAAAGRUaGUgcm9zdGVyLCBpbmNsdWRpbmcgZWFjaCBjaGFsbGVuZ2VyJ3Mgc3Rha2UgYW5kIHdoZXRoZXIgdGhleSBoYXZlCmFscmVhZHkgcHVsbGVkIHRoZWlyIHNldHRsZW1lbnQuAAAAE2dldF9jaGFsbGVuZ2VyX2xpc3QAAAAAAQAAAAAAAAAIY2xhaW1faWQAAAAGAAAAAQAAA+oAAAfQAAAACkNoYWxsZW5nZXIAAA==",
        "AAAAAAAAAZ9DYW5vbmljYWwgc3RhdGVtZW50IGZvciBpbmRlcGVuZGVudCBjbGllbnQgdmVyaWZpY2F0aW9uLgoKUmV0dXJucyB0aGUgcHVibGljIHF1ZXN0aW9uLCB0aGUgaW1tdXRhYmxlIGBjb250ZXh0X2hhc2hgIGFzCmBzb3VyY2VfY29tbWl0bWVudGAsIHRoZSBkZWFkbGluZSwgYW5kIGEgdjEgU0hBLTI1NiBkaWdlc3Qgb3ZlciBleGFjdGx5CnRob3NlIGlucHV0cy4gU2VlIGB1dGlsOjpjbGFpbV9zdGF0ZW1lbnRfZGlnZXN0YCBmb3IgdGhlIGJ5dGUgZW5jb2RpbmcuClRoZSBzdGF0ZW1lbnQgaXMgc3RhYmxlIGZvciB0aGUgbGlmZSBvZiB0aGUgY2xhaW0sIGluY2x1ZGluZyBhZnRlcgpjaGFsbGVuZ2UsIHJlc29sdXRpb24sIG9yIGNhbmNlbGxhdGlvbi4gVW5rbm93biBpZHMgZmFpbCB3aXRoCmBFcnJvcjo6Q2xhaW1Ob3RGb3VuZGAuAAAAABNnZXRfY2xhaW1fc3RhdGVtZW50AAAAAAEAAAAAAAAACGNsYWltX2lkAAAABgAAAAEAAAPpAAAH0AAAAA5DbGFpbVN0YXRlbWVudAAAAAAAAw==",
        "AAAAAAAAARpWZXJzaW9uZWQgc25hcHNob3Qgb2YgdGhlIGNvbnRyYWN0J3MgcmVzb3VyY2UgbGltaXRzLCBzbyBjbGllbnRzIGNhbiBzaXplCmJhdGNoIGFuZCBwYWdpbmF0aW9uIHJlcXVlc3RzIHdpdGhvdXQgcHJvYmluZyBsaXZlIGZhaWx1cmVzLgoKUmVzcG9uc2UgbGF5b3V0OiBgKHZlcnNpb24sIG1heF9iYXRjaF9zaXplKWAuIGB2ZXJzaW9uYCBpcyBidW1wZWQgd2hlbmV2ZXIKdGhlIGxheW91dCBjaGFuZ2VzOyBleGlzdGluZyBmaWVsZHMga2VlcCB0aGVpciBtZWFuaW5nIGFjcm9zcyB2ZXJzaW9ucy4AAAAAABNnZXRfY29udHJhY3RfbGltaXRzAAAAAAAAAAABAAAD6QAAB9AAAAAOQ29udHJhY3RMaW1pdHMAAAAAAAM=",
        "AAAAAAAAAEJBbGlhcyBmb3IgZ2V0X2ZlZV9saWFiaWxpdHlfc3VtbWFyeSBtYXRjaGluZyBnZW5lcmljIHF1ZXJ5IG5hbWluZy4AAAAAABNnZXRfZmVlX2xpYWJpbGl0aWVzAAAAAAAAAAABAAAD6QAAB9AAAAATRmVlTGlhYmlsaXR5U3VtbWFyeQAAAAAD",
        "AAAAAAAAAAAAAAATdHJhbnNpdGlvbl9kZWFkbGluZQAAAAABAAAAAAAAAAhjbGFpbV9pZAAAAAYAAAABAAAD6QAAAAIAAAAD",
        "AAAAAAAAAhhBIHBhZ2luYXRlZCB3aW5kb3cgaW50byB0aGUgY2hhbGxlbmdlciByb3N0ZXIuCgpSZXR1cm5zIHVwIHRvIGBsaW1pdGAgZW50cmllcyBzdGFydGluZyBhdCBgb2Zmc2V0YCAoMC1iYXNlZCkuCmBsaW1pdCA9IDBgIHJldHVybnMgYWxsIGVudHJpZXMgZnJvbSBgb2Zmc2V0YCB0byB0aGUgZW5kIG9mIHRoZSByb3N0ZXIg4oCUCmlkZW50aWNhbCB0byBgZ2V0X2NoYWxsZW5nZXJfbGlzdGAgd2hlbiBgb2Zmc2V0ID0gMGAuCgpUaGUgYENoYWxsZW5nZXJQYWdlYCByZXNwb25zZSBhbHdheXMgY2FycmllcyBgdG90YWxgIChmdWxsIHJvc3RlciBsZW5ndGgpCnNvIGNhbGxlcnMgY2FuIGRldGVjdCB0aGUgbGFzdCBwYWdlIHdpdGhvdXQgaXNzdWluZyBhbiBleHRyYSBlbXB0eSBmZXRjaC4KCk5laXRoZXIgYG9mZnNldGAgbm9yIGBsaW1pdGAgY2FuIGNhdXNlIGEgcGFuaWM6IGFuIGBvZmZzZXRgIGJleW9uZCB0aGUKZW5kIG9mIHRoZSByb3N0ZXIgcmV0dXJucyBhbiBlbXB0eSBgaXRlbXNgIHNsaWNlIHdpdGggYHRvdGFsYCBzZXQKY29ycmVjdGx5LgAAABRnZXRfY2hhbGxlbmdlcnNfcGFnZQAAAAMAAAAAAAAACGNsYWltX2lkAAAABgAAAAAAAAAGb2Zmc2V0AAAAAAAEAAAAAAAAAAVsaW1pdAAAAAAAAAQAAAABAAAH0AAAAA5DaGFsbGVuZ2VyUGFnZQAA",
        "AAAAAAAAAQ1QcmV2aWV3IHBheW91dCBhZ2dyZWdhdGUgYW5kIGNvbXBsZXRlbmVzcyBmb3IgYW4gZXhwbGljaXQgYmF0Y2ggb2YgY2xhaW0gaWRzLgoKR3VhcmRzIGFnYWluc3Qgb3Zlci1zaXplZCBiYXRjaGVzIHdpdGggYEVycm9yOjpCYXRjaFRvb0xhcmdlYC4KTWlzc2luZyBjbGFpbXMgYXJlIG1hcmtlZCBhcyBtaXNzaW5nIG9ic2VydmF0aW9ucywgc2V0dGluZyBgaXNfY29tcGxldGUgPSBmYWxzZWAKYW5kIGxlYXZpbmcgYHZlcmlmaWVkX3RvdGFsX2xpYWJpbGl0eSA9IE5vbmVgLgAAAAAAABRwcmV2aWV3X2NsYWltc19iYXRjaAAAAAEAAAAAAAAAA2lkcwAAAAPqAAAABgAAAAEAAAPpAAAH0AAAAA1QYXlvdXRQcmV2aWV3AAAAAAAAAw==",
        "AAAAAAAAAJRQdWxsIG9uY2UgdXNpbmcgdGhlIHNhbWUgcG9saWN5IGFzIGEgdmVyc2lvbmVkIHByZXZpZXcuIFRoaXMgcmV0YWlucyB0aGUKbGVnYWN5IHBheW91dCdzIGF1dGhvcml6YXRpb24sIGZlZSBhY2NydWFsLCBkdXN0IGFuZCBmcm96ZW4tdG9rZW4gZmFsbGJhY2suAAAAFmNsYWltX3BheW91dF92ZXJzaW9uZWQAAAAAAAMAAAAAAAAACmNoYWxsZW5nZXIAAAAAABMAAAAAAAAACGNsYWltX2lkAAAABgAAAAAAAAAQcmVxdWlyZWRfdmVyc2lvbgAAAAQAAAABAAAD6QAAAAsAAAAD",
        "AAAAAAAAAGJBbGlhcyBvZiBgZ2V0X2NsYWltX3N0YXRlbWVudGAsIG5hbWVkIGZvciBjYWxsZXJzIHRoYXQgZXhwb3J0IGEKc3RhdGVtZW50IHRvIGFuIGluZGV4ZXIgb3Igd29ya2VyLgAAAAAAFmV4cG9ydF9jbGFpbV9zdGF0ZW1lbnQAAAAAAAEAAAAAAAAACGNsYWltX2lkAAAABgAAAAEAAAPpAAAH0AAAAA5DbGFpbVN0YXRlbWVudAAAAAAAAw==",
        "AAAAAAAAAFVSZXR1cm4gYWNjcnVlZCwgdW5jbGFpbWVkIGZlZXMgZm9yIGFuIGluZGl2aWR1YWwgYWRkcmVzcyBmaWx0ZXJlZCBieSByZWNpcGllbnQgY2xhc3MuAAAAAAAAFmdldF9hY2NydWVkX2NsYXNzX2ZlZXMAAAAAAAIAAAAAAAAAA3dobwAAAAATAAAAAAAAAA9yZWNpcGllbnRfY2xhc3MAAAAH0AAAABFGZWVSZWNpcGllbnRDbGFzcwAAAAAAAAEAAAAL",
        "AAAAAAAAAAAAAAAWZ2V0X3BlbmRpbmdfZmVlX3BvbGljeQAAAAAAAAAAAAEAAAPoAAAH0AAAABBQZW5kaW5nRmVlUG9saWN5",
        "AAAAAAAAAEhDdXJyZW50IHRvdGFsIHVuY29sbGVjdGVkIHdpdGhkcmF3YWJsZSBiYWxhbmNlcyBwYXJrZWQgYWNyb3NzIGFsbCB1c2Vycy4AAAAWZ2V0X3RvdGFsX3dpdGhkcmF3YWJsZQAAAAAAAAAAAAEAAAAL",
        "AAAAAAAAALRCYXRjaGVkIHdpdGhkcmF3YWJsZSBiYWxhbmNlcywgcG9zaXRpb24tc3RhYmxlIHdpdGggYGFkZHJzYC4KClJlZnVzZXMgdGhlIHdob2xlIGNhbGwgd2l0aCBgRXJyb3I6OkJhdGNoVG9vTGFyZ2VgIGFib3ZlCmBNQVhfQkFUQ0hfU0laRWA7IHVua25vd24gYWRkcmVzc2VzIHJldHVybiBgMGAgaW4gdGhlaXIgc2xvdC4AAAAWZ2V0X3dpdGhkcmF3YWJsZV9iYXRjaAAAAAAAAQAAAAAAAAAFYWRkcnMAAAAAAAPqAAAAEwAAAAEAAAPpAAAD6gAAAAsAAAAD",
        "AAAAAAAAAIlQcmV2aWV3IGEgcGF5b3V0IG9ubHkgdW5kZXIgdGhlIGNhbGxlcidzIGV4cGxpY2l0bHkgcmVxdWlyZWQgcG9saWN5LgpVbnN1cHBvcnRlZCB2ZXJzaW9ucyBhcmUgcmVmdXNlZCBiZWZvcmUgcmVhZGluZyB0aGUgY2xhaW0gb3Igcm9zdGVyLgAAAAAAABZxdW90ZV9wYXlvdXRfdmVyc2lvbmVkAAAAAAADAAAAAAAAAAhjbGFpbV9pZAAAAAYAAAAAAAAACmNoYWxsZW5nZXIAAAAAABMAAAAAAAAAEHJlcXVpcmVkX3ZlcnNpb24AAAAEAAAAAQAAA+kAAAfQAAAAFFZlcnNpb25lZFBheW91dFF1b3RlAAAAAw==",
        "AAAAAAAAAaFTZXR0bGUgb25lIGNoYWxsZW5nZXIncyB3aW5uaW5nIG9yIHJlZnVuZGVkIHBvc2l0aW9uLiBDYWxsYWJsZSBvbmNlIHBlcgpjaGFsbGVuZ2VyIGFmdGVyIHJlc29sdXRpb24sIGFuZCBPKDEpIGluIHRoZSBudW1iZXIgb2YgY2hhbGxlbmdlcnMsIHNvIGEKbWFya2V0IGZpbGxlZCB0byBNQVhfQ0hBTExFTkdFUlMgY2FuIGFsd2F5cyBiZSBwYWlkIG91dCBpbiBmdWxsLgoKYHJlc29sdmVfY2xhaW1gIGRlbGliZXJhdGVseSBkb2VzIE5PVCBsb29wIG92ZXIgY2hhbGxlbmdlcnM6IGEgU3RlbGxhcgp0cmFuc2FjdGlvbiBpcyBjYXBwZWQgb24gaXRzIGxlZGdlci1lbnRyeSBmb290cHJpbnQsIGFuZCBwYXlpbmcgfjEwMApjaGFsbGVuZ2VycyBhdCBvbmNlIGRvZXMgbm90IGZpdC4gUmV0dXJucyB0aGUgbmV0IGFtb3VudCBjcmVkaXRlZC4AAAAAAAAXY2xhaW1fY2hhbGxlbmdlcl9wYXlvdXQAAAAAAgAAAAAAAAAKY2hhbGxlbmdlcgAAAAAAEwAAAAAAAAAIY2xhaW1faWQAAAAGAAAAAQAAA+kAAAALAAAAAw==",
        "AAAAAAAAAAAAAAAXZ2V0X2NsYWltX21hcmtldF9jb25maWcAAAAAAQAAAAAAAAAIY2xhaW1faWQAAAAGAAAAAQAAA+kAAAfQAAAADE1hcmtldENvbmZpZwAAAAM=",
        "AAAAAAAAArJQcmV2aWV3IHBheW91dCBhZ2dyZWdhdGUgYW5kIGNvbXBsZXRlbmVzcyBmb3IgYSBjcmVhdG9yJ3MgY2xhaW0gaGlzdG9yeS4KClJlYWRzIHVwIHRvIGBsaW1pdGAgY2xhaW0gaWRzIHN0YXJ0aW5nIGF0IGBvZmZzZXRgICgwLWJhc2VkKSBmcm9tIHRoZQpjcmVhdG9yIGluZGV4LCBsb2FkaW5nIGVhY2ggY2xhaW0gYW5kIGFnZ3JlZ2F0aW5nIGdyb3NzLCBmZWUsIG5ldCBhbmQgbGlhYmlsaXR5LgoKIyBJbnZhcmlhbnRzCgotICoqRXhwbGljaXQgbWlzc2luZyBvYnNlcnZhdGlvbnM6KiogSWYgdGhlIHBhZ2UgaXMgdHJ1bmNhdGVkIChgbGltaXQgPCB0b3RhbGAKb3IgYG9mZnNldCA+IDBgKSBvciBhbnkgY2xhaW0gY2Fubm90IGJlIGxvYWRlZCwgYG1pc3Npbmdfb2JzZXJ2YXRpb25zYApyZWNvcmRzIHRoZSBtaXNzaW5nIGNvdW50IGV4cGxpY2l0bHkgYW5kIGBpc19jb21wbGV0ZWAgaXMgYGZhbHNlYC4KLSAqKk5ldmVyIHByZXNlbnQgaW5jb21wbGV0ZSBhZ2dyZWdhdGUgYXMgdmVyaWZpZWQgdG90YWwgbGlhYmlsaXR5OioqCmB2ZXJpZmllZF90b3RhbF9saWFiaWxpdHlgIGlzIGBTb21lKGFtb3VudClgIE9OTFkgd2hlbiBgaXNfY29tcGxldGVgIGlzIGB0cnVlYC4KV2hlbiB0cnVuY2F0ZWQgb3IgbWlzc2luZyBvYnNlcnZhdGlvbnMgZXhpc3QsIGB2ZXJpZmllZF90b3RhbF9saWFiaWxpdHlgIGlzIGBOb25lYC4AAAAAABdwcmV2aWV3X2NyZWF0b3JfcGF5b3V0cwAAAAADAAAAAAAAAAdjcmVhdG9yAAAAABMAAAAAAAAABm9mZnNldAAAAAAABAAAAAAAAAAFbGltaXQAAAAAAAAEAAAAAQAAA+kAAAfQAAAADVBheW91dFByZXZpZXcAAAAAAAAD",
        "AAAAAAAAAENXaGF0IGBjbGFpbV9jaGFsbGVuZ2VyX3BheW91dGAgd291bGQgcGF5IHRoaXMgY2hhbGxlbmdlciByaWdodCBub3cuAAAAABdxdW90ZV9jaGFsbGVuZ2VyX3BheW91dAAAAAACAAAAAAAAAAhjbGFpbV9pZAAAAAYAAAAAAAAACmNoYWxsZW5nZXIAAAAAABMAAAABAAAD6QAAB9AAAAALUGF5b3V0UXVvdGUAAAAAAw==",
        "AAAAAAAAAQBWZXJzaW9uZWQgdmVyZGljdCBlbnRyeSBwb2ludC4gSWRlbnRpY2FsIHNldHRsZW1lbnQgc2VtYW50aWNzIHRvCmByZXNvbHZlX2NsYWltYCwgYnV0IHRoZSBvcmFjbGUgc3VibWl0cyBhIGBWZXJkaWN0YCBjYXJyeWluZyBpdHMgZXhwbGljaXQKZW5jb2RpbmcgdmVyc2lvbi4gVW5rbm93biB2ZXJzaW9ucyBhcmUgcmVmdXNlZCB3aXRoCmBFcnJvcjo6VW5zdXBwb3J0ZWRWZXJkaWN0VmVyc2lvbmAgYW5kIGxlYXZlIHRoZSBjbGFpbSB1bnRvdWNoZWQuAAAAF3Jlc29sdmVfY2xhaW1fdmVyc2lvbmVkAAAAAAUAAAAAAAAACGNsYWltX2lkAAAABgAAAAAAAAAHdmVyZGljdAAAAAfQAAAAB1ZlcmRpY3QAAAAAAAAAAAdzdW1tYXJ5AAAAABAAAAAAAAAACmNvbmZpZGVuY2UAAAAAAAQAAAAAAAAADWV2aWRlbmNlX2hhc2gAAAAAAAPuAAAAIAAAAAEAAAPpAAAAAgAAAAM=",
        "AAAAAAAAAEdSZWFkIHRoZSBjdXJyZW50IGFyaXRobWV0aWMgcG9saWN5IHdpdGhvdXQgcmVhZGluZyBhbnkgY2xhaW0gb3Igd2FsbGV0LgAAAAAXcm91bmRpbmdfcG9saWN5X3ZlcnNpb24AAAAAAAAAAAEAAAAE",
        "AAAAAAAAAN5SZXR1cm4gYWdncmVnYXRlIGZlZSBsaWFiaWxpdGllcyBieSBrbm93biByZWNpcGllbnQgY2xhc3MgKFBsYXRmb3JtIGFuZCBBZ2VudE93bmVyKQphbG9uZ3NpZGUgdG90YWwgY29sbGVjdGlibGUgZmVlcywgdXNlciBwcmluY2lwYWwgaW4gY3VzdG9keSwgYW5kIHRvdGFsIHBhcmtlZCB3aXRoZHJhd2FibGVzLgpCb3VuZGVkIE8oMSkgcXVlcnkgd2l0aG91dCBpdGVyYXRpbmcgbWFya2V0cy4AAAAAABlnZXRfZmVlX2xpYWJpbGl0eV9zdW1tYXJ5AAAAAAAAAAAAAAEAAAPpAAAH0AAAABNGZWVMaWFiaWxpdHlTdW1tYXJ5AAAAAAM=",
        "AAAAAAAAAGtEaWdlc3Qtb25seSB2aWV3IGZvciBjYWxsZXJzIHRoYXQgbmVlZCBqdXN0IHRoZSBjYW5vbmljYWwgdjEgZGlnZXN0CndpdGhvdXQgbWFyc2hhbGxpbmcgdGhlIGZ1bGwgc3RhdGVtZW50LgAAAAAaZ2V0X2NsYWltX3N0YXRlbWVudF9kaWdlc3QAAAAAAAEAAAAAAAAACGNsYWltX2lkAAAABgAAAAEAAAPpAAAD7gAAACAAAAAD",
        "AAAAAAAAAFNSZXR1cm4gZmVlIGxpYWJpbGl0eSBmb3IgYSBzcGVjaWZpYyBrbm93biByZWNpcGllbnQgY2xhc3MgKFBsYXRmb3JtIG9yIEFnZW50T3duZXIpLgAAAAAaZ2V0X2ZlZV9saWFiaWxpdHlfYnlfY2xhc3MAAAAAAAEAAAAAAAAAD3JlY2lwaWVudF9jbGFzcwAAAAfQAAAAEUZlZVJlY2lwaWVudENsYXNzAAAAAAAAAQAAA+kAAAfQAAAAEUZlZUNsYXNzTGlhYmlsaXR5AAAAAAAAAw==",
        "AAAAAAAAAMlCb3VuZGVkIGZlZS1wb2xpY3kgY29tcGF0aWJpbGl0eSBxdWVyeSBmb3IgZ2VuZXJhdGVkIGNsaWVudHMuCgpQdXJlIHJlYWQgcmV0dXJuaW5nIHN1cHBvcnRlZCBwb2xpY3kgZmllbGRzLCBoYXJkIGNhcHMsIHRpbWVsb2NrLApVU0RDIGVzY3JvdyBzY2FsZSwgcm91bmRpbmcgc2VtYW50aWNzLCBhbmQgY3VycmVudC9wZW5kaW5nIHBvbGljeSBzdGF0ZS4AAAAAAAAcZ2V0X2ZlZV9wb2xpY3lfY29tcGF0aWJpbGl0eQAAAAAAAAABAAAD6QAAB9AAAAAWRmVlUG9saWN5Q29tcGF0aWJpbGl0eQAAAAAAAw==",
        "AAAAAAAAAQZSZWFkLW9ubHkgZGVzY3JpcHRvciBvZiB0aGUgY3VycmVudGx5IGFwcHJvdmVkIG9yYWNsZSByZXNvbHV0aW9uIGFuZApjbGFpbSBleHBpcmF0aW9uIHBvbGljeSBlbmZvcmNlZCBieSBgY2xhaW1zYCBhbmQgYHJlc29sdmVgLgoKUHVyZSByZWFkOiByZXF1aXJlcyBubyBhdXRoLCB0b3VjaGVzIG5vIHN0b3JhZ2UsIG1vdmVzIG5vIFVTREMsIGFuZApwcmVzZXJ2ZXMgb3JhY2xlLW9ubHkgcmVzb2x1dGlvbiBhbmQgZXhpc3Rpbmcgd2l0aGRyYXdhbCByaWdodHMuAAAAAAAgZ2V0X3Jlc29sdXRpb25fZXhwaXJhdGlvbl9wb2xpY3kAAAAAAAAAAQAAB9AAAAAaUmVzb2x1dGlvbkV4cGlyYXRpb25Qb2xpY3kAAA==" ]),
      options
    )
  }
  public readonly fromJSON = {
    get_usdc: this.txFromJSON<Result<string>>,
        withdraw: this.txFromJSON<Result<i128>>,
        get_claim: this.txFromJSON<Result<Claim>>,
        get_owner: this.txFromJSON<Result<string>>,
        claim_fees: this.txFromJSON<Result<i128>>,
        get_oracle: this.txFromJSON<Result<string>>,
        initialize: this.txFromJSON<Result<void>>,
        get_verdict: this.txFromJSON<Result<Verdict>>,
        cancel_claim: this.txFromJSON<Result<void>>,
        create_claim: this.txFromJSON<Result<u64>>,
        queue_oracle: this.txFromJSON<Result<void>>,
        cancel_oracle: this.txFromJSON<Result<void>>,
        resolve_claim: this.txFromJSON<Result<void>>,
        execute_oracle: this.txFromJSON<Result<void>>,
        get_claim_fees: this.txFromJSON<Result<ClaimFeeView>>,
        get_fee_policy: this.txFromJSON<Result<FeePolicy>>,
        challenge_claim: this.txFromJSON<Result<void>>,
        preflight_claim: this.txFromJSON<Result<ClaimPreflight>>,
        get_accrued_fees: this.txFromJSON<i128>,
        get_claims_batch: this.txFromJSON<Result<Array<Option<Claim>>>>,
        get_verdict_side: this.txFromJSON<Result<WinnerSide>>,
        get_withdrawable: this.txFromJSON<i128>,
        queue_fee_policy: this.txFromJSON<Result<void>>,
        cancel_fee_policy: this.txFromJSON<Result<void>>,
        get_claim_history: this.txFromJSON<Result<ClaimHistoryPage>>,
        execute_fee_policy: this.txFromJSON<Result<void>>,
        get_creator_claims: this.txFromJSON<Result<readonly [Array<u64>, u32]>>,
        get_pending_oracle: this.txFromJSON<Option<PendingOracle>>,
        get_platform_stats: this.txFromJSON<Result<PlatformStats>>,
        transfer_ownership: this.txFromJSON<Result<void>>,
        get_challenger_list: this.txFromJSON<Array<Challenger>>,
        get_claim_statement: this.txFromJSON<Result<ClaimStatement>>,
        get_contract_limits: this.txFromJSON<Result<ContractLimits>>,
        get_fee_liabilities: this.txFromJSON<Result<FeeLiabilitySummary>>,
        transition_deadline: this.txFromJSON<Result<void>>,
        get_challengers_page: this.txFromJSON<ChallengerPage>,
        preview_claims_batch: this.txFromJSON<Result<PayoutPreview>>,
        claim_payout_versioned: this.txFromJSON<Result<i128>>,
        export_claim_statement: this.txFromJSON<Result<ClaimStatement>>,
        get_accrued_class_fees: this.txFromJSON<i128>,
        get_pending_fee_policy: this.txFromJSON<Option<PendingFeePolicy>>,
        get_total_withdrawable: this.txFromJSON<i128>,
        get_withdrawable_batch: this.txFromJSON<Result<Array<i128>>>,
        quote_payout_versioned: this.txFromJSON<Result<VersionedPayoutQuote>>,
        claim_challenger_payout: this.txFromJSON<Result<i128>>,
        get_claim_market_config: this.txFromJSON<Result<MarketConfig>>,
        preview_creator_payouts: this.txFromJSON<Result<PayoutPreview>>,
        quote_challenger_payout: this.txFromJSON<Result<PayoutQuote>>,
        resolve_claim_versioned: this.txFromJSON<Result<void>>,
        rounding_policy_version: this.txFromJSON<u32>,
        get_fee_liability_summary: this.txFromJSON<Result<FeeLiabilitySummary>>,
        get_claim_statement_digest: this.txFromJSON<Result<Buffer>>,
        get_fee_liability_by_class: this.txFromJSON<Result<FeeClassLiability>>,
        get_fee_policy_compatibility: this.txFromJSON<Result<FeePolicyCompatibility>>,
        get_resolution_expiration_policy: this.txFromJSON<ResolutionExpirationPolicy>
  }
}