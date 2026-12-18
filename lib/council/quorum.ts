/**
 * Council quorum + fallback rules for settlement (agents / RFB council boundary).
 *
 * `gatherCouncilVerdict` buys persona votes and tallies them. This module is the
 * pure policy layer that decides whether that tally is allowed to settle a claim,
 * or whether the oracle must fall back to its own (solo) verdict — and what to do
 * when a vote is invalid, stale, duplicated, cancelled, or a dependency failure.
 *
 * Before outcome evaluation, callers can bind a versioned council ballot commitment
 * ({@link createBallotCommitment} / {@link verifyBallotCommitment}) covering
 * participant identities, claim revision, the eligible vote set, and the approved
 * voting boundary. Any ballot altered after the approved voting boundary is
 * rejected before quorum outcome evaluation.
 *
 * Chain remains source of truth: a cancelled or already-resolved claim never
 * produces a council settlement from this path. Below-quorum and dependency
 * failures degrade to solo oracle settlement rather than inventing a majority.
 *
 * Pure: no I/O. Callers classify each attempt, then ask {@link evaluateQuorum}.
 *
 * Policy revision: every evaluation carries `policyRevision`, a stable reference
 * identifying the rule set that produced the decision. It is derived from the
 * policy's *effective* parameters (quorum after normalization), not from the
 * default constants themselves, so changing a default in a future release does
 * not silently rewrite the reference recorded for historical ballots. Replaying
 * a captured ballot under a pinned revision yields the identical decision.
 */

import { createHash } from "node:crypto";
import { isVerdict, type Verdict } from "../verdict";
import {
  evaluateQuorumIndependence,
  type QuorumIndependenceEvaluation,
  type QuorumIndependenceConfig,
} from "./independence";

export {
  buildCouncilIndependenceReport,
  evaluateQuorumIndependence,
  formatCouncilIndependenceReport,
  INSTITUTIONAL_INDEPENDENCE_DISCLAIMER,
  type CouncilIndependenceReport,
  type CouncilIndependenceSummary,
  type IndependenceGroupings,
  type CorrelationCluster,
  type IndependenceAssumption,
  type PersonaIndependenceProfile,
  type QuorumIndependenceEvaluation,
  type QuorumIndependenceConfig,
} from "./independence";

/** Claim lifecycle states the quorum gate cares about. */
export type ClaimSettleState = "open" | "active" | "resolved" | "cancelled" | "paused" | "expired";

/**
 * What happened to one persona vote attempt before it may enter the ballot.
 *
 * - **valid** — well-formed verdict for the claim being settled; may be decisive
 *   or an explicit abstention (DRAW / UNRESOLVABLE).
 * - **invalid** — malformed slug/verdict/body, ineligible voter, or post-boundary alteration; never counts.
 * - **stale** — wrong claim id/revision, already-resolved claim, aged past maxAgeMs, or recorded after voting boundary.
 * - **duplicated** — same persona already accepted onto this ballot.
 * - **cancelled** — claim is cancelled; council must not settle it.
 * - **paused** — persona or claim is paused; vote does not count.
 * - **dependency_failure** — network / timeout / 5xx; treated as abstention for
 *   tally purposes but recorded so fallback reasons stay auditable.
 * - **equivocation** — persona submitted contradictory/conflicting votes.
 * - **expired** — ballot or vote submission deadline has elapsed.
 */
export type VoteDisposition =
  | "valid"
  | "invalid"
  | "stale"
  | "duplicated"
  | "cancelled"
  | "paused"
  | "dependency_failure"
  | "equivocation"
  | "expired"
  /**
   * Persona did not vote before the council deliberation deadline. Counted as
   * abstention (never as a decisive or DRAW vote) so missing votes cannot be
   * mistaken for consensus.
   */
  | "deadline_abstention"
  | "equivocation"
  | "expired";

export type FallbackAction =
  /** Decisive votes met quorum — use the council tally. */
  | "use_council"
  /** Not enough decisive votes (or only dependency failures) — oracle settles solo. */
  | "fallback_solo"
  /** Claim cancelled on-chain — do not settle via council or invent a solo win. */
  | "abort_cancelled"
  /** Claim already resolved — a new council pass would be stale. */
  | "abort_resolved"
  /** Claim is paused — council must not settle it. */
  | "abort_paused"
  /** Quorum config is unusable after normalization refusal. */
  | "abort_invalid_config"
  /** Ballot commitment failed verification or ballot was altered after the approved voting boundary. */
  | "abort_invalid_commitment"
  /** Deadline passed with too few decisive votes — oracle settles solo, never by default consensus. */
  | "fallback_deadline"
  /** Ballot or settlement window has expired — council settlement aborted. */
  | "abort_expired";

export interface QuorumConfig {
  /**
   * Minimum decisive (CREATOR_WINS | CHALLENGERS_WIN) votes required to trust
   * the council. Defaults to {@link DEFAULT_COUNCIL_QUORUM}.
   */
  quorum: number;
}

/** Default matches `COUNCIL_QUORUM` / oracle worker env. */
export const DEFAULT_COUNCIL_QUORUM = 3;

/** Hard ceiling so a typo cannot demand more jurors than exist. */
export const MAX_COUNCIL_QUORUM = 20;

/**
 * Stable identifier for the quorum rule set. Bump the leading version only when
 * the decision semantics change (not when defaults are tuned). The effective
 * quorum is appended so the reference pins the parameter actually applied.
 */
export const QUORUM_POLICY_ID = "council-quorum/v1";

/**
 * Build the policy revision reference for an effective (normalized) quorum.
 * Depends only on the effective parameter, so a default change that does not
 * alter the effective value keeps prior references valid.
 */
export function policyRevisionFor(effectiveQuorum: number): string {
  return `${QUORUM_POLICY_ID}:q=${effectiveQuorum}`;
}

/** Bumped whenever the canonical council ballot commitment byte layout changes. */
export const COUNCIL_BALLOT_COMMITMENT_VERSION = 1;

/** Alias for {@link COUNCIL_BALLOT_COMMITMENT_VERSION}. */
export const BALLOT_COMMITMENT_VERSION = COUNCIL_BALLOT_COMMITMENT_VERSION;

export interface BallotParticipantIdentity {
  /** Normalized lowercase persona slug. */
  slug: string;
  /** Optional case-sensitive participant account/wallet identifier (e.g. Stellar G… address). */
  address?: string;
  /** Optional council jury track. */
  track?: "classic" | "philosopher";
}

export type BallotParticipantInput = string | BallotParticipantIdentity;
export interface VoteAttemptInput {
  slug: string;
  /** Optional participant wallet/account address bound to this vote attempt. */
  participantAddress?: string;
  /** Claim id the response claims to be about (from body or request). */
  claimId: number;
  /** Claim id the oracle is currently settling. */
  expectedClaimId: number;
  /** Claim revision reported with the vote attempt, when revision binding is active. */
  claimRevision?: number | string;
  /** Claim revision expected at the settlement boundary, when revision binding is active. */
  expectedClaimRevision?: number | string;
  /** Statement digest of the claim when reasoning/vote was generated. */
  statementDigest?: string;
  /** Expected statement digest; mismatch classifies attempt as stale. */
  expectedStatementDigest?: string;
  /** Optional set of eligible persona slugs allowed to vote on this claim. */
  eligibleVoteSet?: readonly string[];
  /** Epoch ms when the vote was originally recorded, when known. */
  recordedAtMs?: number;
  /** Epoch ms when the vote was altered/mutated, when known. */
  alteredAtMs?: number;
  /** Approved voting boundary timestamp (epoch ms); votes recorded or altered after this are rejected. */
  votingBoundaryMs?: number;
  claimState: ClaimSettleState;
  /** True when this persona is currently paused and must not vote. */
  personaPaused?: boolean;
  /**
   * Transport outcome before JSON validation.
   * - `ok` — HTTP 2xx with a body to inspect
   * - `http_error` — non-2xx (see httpStatus)
   * - `network_error` / `timeout` — dependency failure
   */
  status: "ok" | "http_error" | "network_error" | "timeout";
  httpStatus?: number;
  verdict?: unknown;
  confidence?: unknown;
  /** Age of the response when known (ms). */
  ageMs?: number;
  /** Responses older than this are stale (optional). */
  maxAgeMs?: number;
  /** Optional arrival/delivery identity for retry deduplication. */
  arrivalId?: string;
  /** True when this vote submission or ballot is explicitly expired. */
  expired?: boolean;
  /** Deadline timestamp in ms; submission past this is marked expired. */
  ballotDeadlineMs?: number;
  /** Submission timestamp in ms. */
  submittedAtMs?: number;
  /** Explicitly marks this attempt as an equivocation / conflicting vote. */
  equivocated?: boolean;
}

export interface ClassifiedVote {
  slug: string;
  disposition: VoteDisposition;
  reason: string;
  verdict?: Verdict;
  confidence?: number;
  /** True when disposition is valid and verdict is CREATOR_WINS or CHALLENGERS_WIN. */
  decisive: boolean;
  /** Optional bound participant wallet/account address. */
  participantAddress?: string;
  /** Optional normalized claim revision carried by this vote. */
  claimRevision?: string;
  /** Optional epoch ms when this vote was recorded. */
  recordedAtMs?: number;
  /** Optional epoch ms when this vote was altered. */
  alteredAtMs?: number;
  /** Arrival/delivery identity of this vote attempt, when supplied. */
  arrivalId?: string;
  /**
   * For `duplicated` votes, the arrival identity of the original accepted
   * vote for the same persona slug, when known.
   */
  originalArrivalId?: string;
  /**
   * For `duplicated` votes, true when the duplicate disagreed with the
   * original accepted vote's verdict or confidence.
   */
  conflict?: boolean;
}

export interface DuplicateVoteConflict {
  slug: string;
  originalArrivalId?: string;
  duplicateArrivalId?: string;
  originalVerdict?: Verdict;
  duplicateVerdict?: Verdict;
  originalConfidence?: number;
  duplicateConfidence?: number;
  reason: string;
}

export interface CommittedBallotVote {
  readonly slug: string;
  readonly participantAddress?: string;
  readonly verdict: Verdict;
  readonly confidence: number;
  readonly decisive: boolean;
  readonly recordedAtMs?: number;
}

export interface CouncilBallotCommitment {
  readonly version: number;
  readonly claimId: number;
  readonly claimRevision: string;
  readonly votingBoundaryMs: number | null;
  readonly eligibleVoteSet: readonly string[];
  readonly participantIdentities: readonly BallotParticipantIdentity[];
  readonly ballot: readonly CommittedBallotVote[];
  /** 64-character lowercase hex SHA-256 digest over the canonical commitment bytes. */
  readonly commitmentHash: string;
  /** Alias for {@link commitmentHash}. */
  readonly digest: string;
}

export type BallotCommitmentFailureReason =
  | "invalid_version"
  | "invalid_claim_id"
  | "invalid_claim_revision"
  | "claim_revision_mismatch"
  | "invalid_eligible_vote_set"
  | "eligible_vote_set_mismatch"
  | "ineligible_voter"
  | "invalid_participant_identity"
  | "participant_identity_mismatch"
  | "invalid_voting_boundary"
  | "recorded_after_boundary"
  | "altered_after_boundary"
  | "ballot_altered"
  | "digest_mismatch";

export class BallotCommitmentError extends Error {
  constructor(
    readonly reason: BallotCommitmentFailureReason,
    message: string,
  ) {
    super(message);
    this.name = "BallotCommitmentError";
  }
}

export interface BallotCommitmentInput {
  /** Schema version (defaults to {@link COUNCIL_BALLOT_COMMITMENT_VERSION}). */
  version?: number;
  /** Settling claim id (positive integer). */
  claimId: number;
  /** Claim revision identifier or number bound at the voting boundary. */
  claimRevision: number | string;
  /** Approved set of eligible voter slugs for this claim settlement pass. */
  eligibleVoteSet?: readonly string[];
  /** Alias for {@link eligibleVoteSet}. */
  eligibleSlugs?: readonly string[];
  /**
   * Participant identities bound into the commitment.
   * When omitted, derived from `eligibleVoteSet` and any addresses present on the votes.
   */
  participantIdentities?: readonly BallotParticipantInput[];
  /** Alias for {@link participantIdentities}. */
  participants?: readonly BallotParticipantInput[];
  /** Approved voting boundary cutoff (epoch ms), when enforced. */
  votingBoundaryMs?: number | null;
  /** Classified vote attempts or built ballot captured at the voting boundary. */
  votes?: readonly ClassifiedVote[];
  /** Alias for {@link votes}. */
  ballot?: readonly ClassifiedVote[];
}

export interface BallotCommitmentVerifyContext {
  claimId?: number;
  claimRevision?: number | string;
  eligibleVoteSet?: readonly string[];
  participantIdentities?: readonly BallotParticipantInput[];
  votingBoundaryMs?: number | null;
}

export interface BallotCommitmentVerification {
  ok: boolean;
  reason?: BallotCommitmentFailureReason;
  detail: string;
  commitmentHash?: string;
  expectedHash?: string;
}

export interface BuildBallotOptions {
  /**
   * When true, conflicting verdicts for the same persona are treated as
   * equivocation rather than benign duplicates.
   */
  rejectEquivocation?: boolean;
  /**
   * Strategy when a persona submits conflicting verdicts:
   * - "disqualify_all": evict the prior vote and reject both attempts as
   *   "equivocation" (default when rejectEquivocation is true).
   * - "reject_subsequent": keep the prior vote, reject the later one as "equivocation".
   * - "drop_duplicate": legacy behaviour (keep the prior vote, mark the later one "duplicated").
   */
  equivocationPolicy?: "disqualify_all" | "reject_subsequent" | "drop_duplicate";
}

export interface QuorumEvaluationOptions extends BuildBallotOptions {
  claimState?: ClaimSettleState;
  strictConfig?: boolean;
  /** True when the ballot or settlement period has expired. */
  ballotExpired?: boolean;
  /** Age of the ballot in ms. */
  ballotAgeMs?: number;
  /** Max allowed age for a ballot in ms before it is considered expired. */
  maxBallotAgeMs?: number;
  /** Timestamp in ms after which the ballot is expired. */
  ballotDeadlineMs?: number;
  /** Reference timestamp in ms (defaults to Date.now()). */
  nowMs?: number;
  /** Attach an operator independence assessment of the decisive ballot. */
  checkIndependence?: boolean;
  independenceConfig?: QuorumIndependenceConfig;
  /** Pre-sealed ballot commitment verified before outcome evaluation. */
  commitment?: CouncilBallotCommitment;
  /** Expected claim id verified against `commitment` or used to seal one. */
  claimId?: number;
  /** Expected claim revision verified before outcome evaluation. */
  claimRevision?: number | string;
  /** Approved eligible voter slugs verified before outcome evaluation. */
  eligibleVoteSet?: readonly string[];
  /** Bound participant identities verified before outcome evaluation. */
  participantIdentities?: readonly BallotParticipantInput[];
  /** Approved voting boundary cutoff (epoch ms); ballots altered after this are rejected. */
  votingBoundaryMs?: number;
}

export type CouncilAgreementStatus = "measured" | "absent_ballot";

/**
 * Agreement percentage paired with its valid eligible vote sample size (`n`).
 *
 * - When at least one valid eligible vote is present (`sampleSize > 0`),
 *   `status` is `"measured"` and `agreementPct` is an integer 0..100 (where
 *   `0` means a real ballot with zero votes agreeing with the target/decisive
 *   side).
 * - When no valid eligible votes exist (`sampleSize === 0`), `status` is
 *   `"absent_ballot"` and `agreementPct` is `null` so an absent ballot is
 *   never displayed or interpreted as 0% agreement.
 */
export interface CouncilAgreementSummary {
  status: CouncilAgreementStatus;
  /** Valid eligible votes used as the denominator (`n`). */
  sampleSize: number;
  /** Valid eligible votes matching `verdict` (0 when absent or none match). */
  agreeingVotes: number;
  /** Integer percentage 0..100 when measured, or `null` when ballot is absent. */
  agreementPct: number | null;
  /** Target or leading decisive verdict, or `null` when absent/tied/non-decisive. */
  verdict: Verdict | null;
  /** Total vote attempts inspected before filtering to valid eligible votes. */
  totalAttempts: number;
  /** Attempts excluded from the denominator (invalid, stale, duplicate, ineligible, etc.). */
  excludedCount: number;
  /** Formatted string pairing agreement percentage with sample size (or absent ballot label). */
  display: string;
}

export interface CouncilAgreementOptions {
  /**
   * Optional set of eligible persona slugs. When supplied, only valid votes
   * from personas in this set enter the denominator (case-insensitive).
   */
  eligibleVoteSet?: readonly string[];
  /**
   * Optional target verdict to measure agreement against. When omitted,
   * measures agreement on the leading decisive verdict (`CREATOR_WINS` or
   * `CHALLENGERS_WIN`).
   */
  targetVerdict?: Verdict;
}

export interface QuorumEvaluation {
  action: FallbackAction;
  quorum: number;
  /** Stable reference to the rule set (and effective quorum) that produced this decision. */
  policyRevision: string;
  decisiveCount: number;
  acceptedCount: number;
  /** Number of valid eligible votes in the evaluated ballot (sample size `n`). */
  sampleSize: number;
  /** Agreement percentage paired with sample size (distinguishes absent ballot from 0%). */
  agreement: CouncilAgreementSummary;
  dispositions: Record<VoteDisposition, number>;
  reason: string;
  acceptedSlugs: string[];
  /** Valid votes in ballot order (duplicates / rejects excluded). */
  ballot: ClassifiedVote[];
  /** Explicit inconsistencies where a duplicate vote conflicted with the original accepted vote. */
  conflicts: DuplicateVoteConflict[];
  /** Present when a versioned council ballot commitment was verified or sealed. */
  commitment?: CouncilBallotCommitment;
  /** True when commitment verification passed; false when rejected. */
  commitmentValid?: boolean;
  /** Typed failure reason when `action === "abort_invalid_commitment"`. */
  commitmentFailureReason?: BallotCommitmentFailureReason;
  /** Optional operator independence assessment of the decisive ballot. */
  independence?: QuorumIndependenceEvaluation;
}

const EMPTY_DISPOSITIONS = (): Record<VoteDisposition, number> => ({
  valid: 0,
  invalid: 0,
  stale: 0,
  duplicated: 0,
  cancelled: 0,
  paused: 0,
  dependency_failure: 0,
  equivocation: 0,
  expired: 0,
  deadline_abstention: 0,
});

/**
 * Classify a persona that produced no response before the deliberation deadline.
 * This is an explicit abstention, distinct from a substantive DRAW / UNRESOLVABLE
 * verdict and from a dependency failure.
 */
export function classifyDeadlineAbstention(slug: string): ClassifiedVote {
  return {
    slug: (slug ?? "").trim().toLowerCase(),
    disposition: "deadline_abstention",
    reason: "no vote before council deliberation deadline",
    decisive: false,
  };
}

/**
 * Compare quorum/confidence policy outcomes across identical fixtures without
 * contacting model providers. Each fixture is a list of raw vote attempts plus
 * a quorum config; the result reports the evaluation under a baseline policy and
 * a candidate policy, and flags any decisions that changed.
 */
export interface PolicyFixture {
  name: string;
  attempts: ClassifiedVote[];
  quorum: unknown;
  claimState?: ClaimSettleState;
}

export interface PolicyComparisonRow {
  name: string;
  baseline: FallbackAction;
  candidate: FallbackAction;
  changed: boolean;
  baselineReason: string;
  candidateReason: string;
}

export interface PolicyComparisonReport {
  rows: PolicyComparisonRow[];
  changedCount: number;
}

/**
 * Run two quorum policies over the same fixtures and report changed decisions.
 * Pure: no network, no provider calls, no persisted state.
 */
export function comparePolicies(
  fixtures: PolicyFixture[],
  baselineOpts: { quorum?: unknown; strictConfig?: boolean } = {},
  candidateOpts: { quorum?: unknown; strictConfig?: boolean } = {},
): PolicyComparisonReport {
  const rows: PolicyComparisonRow[] = fixtures.map((fx) => {
    const base = evaluateQuorum(fx.attempts, baselineOpts.quorum ?? fx.quorum, {
      claimState: fx.claimState,
      strictConfig: baselineOpts.strictConfig,
    });
    const cand = evaluateQuorum(fx.attempts, candidateOpts.quorum ?? fx.quorum, {
      claimState: fx.claimState,
      strictConfig: candidateOpts.strictConfig,
    });
    return {
      name: fx.name,
      baseline: base.action,
      candidate: cand.action,
      changed: base.action !== cand.action,
      baselineReason: base.reason,
      candidateReason: cand.reason,
    };
  });
  return { rows, changedCount: rows.filter((r) => r.changed).length };
}

const CONTROL_OR_SEP = /[\u0000-\u001f\u007f|,]/;

export function isDecisiveVerdict(verdict: Verdict): boolean {
  return verdict === "CREATOR_WINS" || verdict === "CHALLENGERS_WIN";
}

/**
 * Normalize a raw quorum (env Number, caller override, …).
 *
 * Invalid values (NaN, non-finite, < 1) become the default so a typo cannot
 * silently disable the gate (`quorum: 0` would otherwise accept an empty jury).
 * Values above {@link MAX_COUNCIL_QUORUM} clamp rather than reject — demanding
 * more jurors than the roster has is a config smell, not a settle-time abort.
 */
export function normalizeQuorum(raw: unknown, fallback = DEFAULT_COUNCIL_QUORUM): number {
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : Number.NaN;
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(MAX_COUNCIL_QUORUM, Math.trunc(n));
}

/**
 * True when the raw value was unusable (callers that want strict refusal can
 * abort instead of normalizing). Empty / missing is not invalid — it means default.
 */
export function isInvalidQuorumConfig(raw: unknown): boolean {
  if (raw === undefined || raw === null || raw === "") return false;
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : Number.NaN;
  return !Number.isFinite(n) || n < 1;
}

function clampConfidence(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, Math.round(n)));
}

function normalizeRevisionString(value: number | string | undefined | null): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0) return null;
    return String(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed || CONTROL_OR_SEP.test(trimmed)) return null;
    return trimmed;
  }
  return null;
}

function attachVoteMetadata(base: ClassifiedVote, input: VoteAttemptInput): ClassifiedVote {
  const out: ClassifiedVote = { ...base };
  if (input.participantAddress !== undefined) {
    out.participantAddress = input.participantAddress.trim();
  }
  if (input.claimRevision !== undefined) {
    const rev = normalizeRevisionString(input.claimRevision);
    out.claimRevision = rev ?? String(input.claimRevision).trim();
  }
  if (input.recordedAtMs !== undefined) {
    out.recordedAtMs = input.recordedAtMs;
  }
  if (input.alteredAtMs !== undefined) {
    out.alteredAtMs = input.alteredAtMs;
  }
  const arrivalId = typeof input.arrivalId === "string" ? input.arrivalId.trim() : "";
  if (arrivalId) out.arrivalId = arrivalId;
  return out;
}

/**
 * Classify a single vote attempt. Duplicates are handled by
 * {@link buildBallot} so this function stays order-independent.
 */
export function classifyVoteAttempt(input: VoteAttemptInput): ClassifiedVote {
  const slug = (input.slug ?? "").trim().toLowerCase();
  if (!slug) {
    return attachVoteMetadata(
      {
        slug: "",
        disposition: "invalid",
        reason: "missing persona slug",
        decisive: false,
      },
      input,
    );
  }

  if (input.personaPaused) {
    return attachVoteMetadata(
      {
        slug,
        disposition: "paused",
        reason: "persona is paused",
        decisive: false,
      },
      input,
    );
  }

  if (input.claimState === "expired" || input.expired) {
    return attachVoteMetadata(
      {
        slug,
        disposition: "expired",
        reason: "ballot or vote submission has expired",
        decisive: false,
      },
      input,
    );
  }

  if (
    input.ballotDeadlineMs != null &&
    input.submittedAtMs != null &&
    input.submittedAtMs > input.ballotDeadlineMs
  ) {
    return attachVoteMetadata(
      {
        slug,
        disposition: "expired",
        reason: `vote submitted at ${input.submittedAtMs}ms exceeds deadline ${input.ballotDeadlineMs}ms`,
        decisive: false,
      },
      input,
    );
  }

  if (input.equivocated) {
    return attachVoteMetadata(
      {
        slug,
        disposition: "equivocation",
        reason: "conflicting vote attempt detected (equivocation)",
        decisive: false,
      },
      input,
    );
  }

  if (input.claimState === "cancelled") {
    return attachVoteMetadata(
      {
        slug,
        disposition: "cancelled",
        reason: "claim is cancelled on-chain",
        decisive: false,
      },
      input,
    );
  }

  if (input.claimState === "resolved") {
    return attachVoteMetadata(
      {
        slug,
        disposition: "stale",
        reason: "claim is already resolved",
        decisive: false,
      },
      input,
    );
  }

  if (
    !Number.isInteger(input.expectedClaimId) ||
    input.expectedClaimId < 1 ||
    !Number.isInteger(input.claimId) ||
    input.claimId !== input.expectedClaimId
  ) {
    return attachVoteMetadata(
      {
        slug,
        disposition: "stale",
        reason: `vote claimId ${input.claimId} does not match settling claim ${input.expectedClaimId}`,
        decisive: false,
      },
      input,
    );
  }

  if (input.expectedClaimRevision !== undefined) {
    const expectedRev = normalizeRevisionString(input.expectedClaimRevision);
    const actualRev = normalizeRevisionString(input.claimRevision);
    if (!expectedRev || !actualRev || actualRev !== expectedRev) {
      return attachVoteMetadata(
        {
          slug,
          disposition: "stale",
          reason: `vote claimRevision ${String(input.claimRevision)} does not match settling revision ${String(input.expectedClaimRevision)}`,
          decisive: false,
        },
        input,
      );
    }
  }

  if (
    input.expectedStatementDigest &&
    input.statementDigest &&
    input.statementDigest !== input.expectedStatementDigest
  ) {
    return attachVoteMetadata(
      {
        slug,
        disposition: "stale",
        reason: "claim statement digest mismatch (statement wording or source commitment changed)",
        decisive: false,
      },
      input,
    );
  }

  if (input.eligibleVoteSet !== undefined) {
    const eligible = new Set(
      input.eligibleVoteSet.map((s) => (typeof s === "string" ? s.trim().toLowerCase() : "")).filter(Boolean),
    );
    if (!eligible.has(slug)) {
      return attachVoteMetadata(
        {
          slug,
          disposition: "invalid",
          reason: `persona '${slug}' is not in the eligible vote set`,
          decisive: false,
        },
        input,
      );
    }
  }

  if (input.votingBoundaryMs !== undefined) {
    if (!Number.isFinite(input.votingBoundaryMs) || input.votingBoundaryMs < 0) {
      return attachVoteMetadata(
        {
          slug,
          disposition: "invalid",
          reason: `invalid votingBoundaryMs ${String(input.votingBoundaryMs)}`,
          decisive: false,
        },
        input,
      );
    }
    if (
      input.alteredAtMs !== undefined &&
      (!Number.isFinite(input.alteredAtMs) || input.alteredAtMs > input.votingBoundaryMs)
    ) {
      return attachVoteMetadata(
        {
          slug,
          disposition: "invalid",
          reason: `vote altered at ${String(input.alteredAtMs)}ms after approved voting boundary ${input.votingBoundaryMs}ms`,
          decisive: false,
        },
        input,
      );
    }
    if (
      input.recordedAtMs !== undefined &&
      (!Number.isFinite(input.recordedAtMs) || input.recordedAtMs > input.votingBoundaryMs)
    ) {
      return attachVoteMetadata(
        {
          slug,
          disposition: "stale",
          reason: `vote recorded at ${String(input.recordedAtMs)}ms after approved voting boundary ${input.votingBoundaryMs}ms`,
          decisive: false,
        },
        input,
      );
    }
  }

  if (
    input.maxAgeMs != null &&
    Number.isFinite(input.maxAgeMs) &&
    input.maxAgeMs >= 0 &&
    input.ageMs != null &&
    Number.isFinite(input.ageMs) &&
    input.ageMs > input.maxAgeMs
  ) {
    return attachVoteMetadata(
      {
        slug,
        disposition: "stale",
        reason: `vote age ${input.ageMs}ms exceeds maxAgeMs ${input.maxAgeMs}`,
        decisive: false,
      },
      input,
    );
  }

  if (input.status === "network_error" || input.status === "timeout") {
    return attachVoteMetadata(
      {
        slug,
        disposition: "dependency_failure",
        reason: input.status === "timeout" ? "vote request timed out" : "vote request network failure",
        decisive: false,
      },
      input,
    );
  }

  if (input.status === "http_error") {
    const code = input.httpStatus ?? 0;
    // 5xx / 502-style upstream failures are dependency problems; 4xx are invalid
    // requests or persona/policy refusals — not something retrying the roster fixes.
    if (code >= 500 || code === 0) {
      return attachVoteMetadata(
        {
          slug,
          disposition: "dependency_failure",
          reason: `vote endpoint HTTP ${code || "error"}`,
          decisive: false,
        },
        input,
      );
    }
    if (code === 404) {
      return attachVoteMetadata(
        {
          slug,
          disposition: "stale",
          reason: "claim not found at vote endpoint",
          decisive: false,
        },
        input,
      );
    }
    return attachVoteMetadata(
      {
        slug,
        disposition: "invalid",
        reason: `vote endpoint HTTP ${code}`,
        decisive: false,
      },
      input,
    );
  }

  if (!isVerdict(input.verdict)) {
    return attachVoteMetadata(
      {
        slug,
        disposition: "invalid",
        reason: "missing or unknown verdict",
        decisive: false,
      },
      input,
    );
  }

  const confidence = clampConfidence(input.confidence);
  return attachVoteMetadata(
    {
      slug,
      disposition: "valid",
      reason: "accepted",
      verdict: input.verdict,
      confidence,
      decisive: isDecisiveVerdict(input.verdict),
    },
    input,
  );
}

/**
 * Fold classified attempts into a ballot: first valid vote per slug wins and
 * its original arrival identity is preserved.
 *
 * - Identical retries (same verdict and confidence) are deduplicated
 *   idempotently and reference the original arrival identity.
 * - Conflicting duplicates (different verdict or confidence) are rejected as
 *   duplicated and surfaced as explicit inconsistencies in `conflicts`.
 * - With `rejectEquivocation` / `equivocationPolicy`, conflicting verdicts are
 *   rejected as "equivocation" (and by default the persona is disqualified).
 */
export function buildBallot(
  classified: ClassifiedVote[],
  opts?: BuildBallotOptions,
): {
  ballot: ClassifiedVote[];
  rejected: ClassifiedVote[];
  conflicts: DuplicateVoteConflict[];
} {
  const acceptedBySlug = new Map<string, ClassifiedVote>();
  const ballot: ClassifiedVote[] = [];
  const rejected: ClassifiedVote[] = [];
  const conflicts: DuplicateVoteConflict[] = [];
  const policy =
    opts?.equivocationPolicy ??
    (opts?.rejectEquivocation ? "disqualify_all" : "drop_duplicate");
  const disqualified = new Set<string>();
  const equivocationReject = (vote: ClassifiedVote, reason: string): ClassifiedVote => ({
    ...vote,
    disposition: "equivocation",
    reason,
    decisive: false,
    verdict: undefined,
    confidence: undefined,
  });

  for (const vote of classified) {
    if (vote.disposition !== "valid") {
      rejected.push(vote);
      continue;
    }
    if (disqualified.has(vote.slug)) {
      rejected.push(equivocationReject(vote, `persona '${vote.slug}' is disqualified for equivocation`));
      continue;
    }
    const original = acceptedBySlug.get(vote.slug);
    if (original && policy !== "drop_duplicate" && original.verdict !== vote.verdict) {
      conflicts.push({
        slug: vote.slug,
        ...(original.arrivalId ? { originalArrivalId: original.arrivalId } : {}),
        ...(vote.arrivalId ? { duplicateArrivalId: vote.arrivalId } : {}),
        originalVerdict: original.verdict,
        duplicateVerdict: vote.verdict,
        originalConfidence: original.confidence,
        duplicateConfidence: vote.confidence,
        reason: `conflicting vote for persona '${vote.slug}' (equivocation)`,
      });
      if (policy === "disqualify_all") {
        disqualified.add(vote.slug);
        acceptedBySlug.delete(vote.slug);
        const priorIndex = ballot.findIndex((v) => v.slug === vote.slug);
        if (priorIndex !== -1) {
          const [evicted] = ballot.splice(priorIndex, 1);
          rejected.push(equivocationReject(evicted, "disqualified for conflicting votes (equivocation)"));
        }
      }
      rejected.push(equivocationReject(vote, `conflicting vote for persona '${vote.slug}' (equivocation)`));
      continue;
    }
    if (original) {
      const isConflict =
        vote.verdict !== original.verdict || vote.confidence !== original.confidence;
      const originalRef = original.arrivalId ? ` (arrival '${original.arrivalId}')` : "";
      const reason = isConflict
        ? `conflicting duplicate vote for persona '${vote.slug}': original ${original.verdict}(${original.confidence})${originalRef} vs duplicate ${vote.verdict}(${vote.confidence})${vote.arrivalId ? ` (arrival '${vote.arrivalId}')` : ""}`
        : `duplicate vote for persona '${vote.slug}' (idempotent retry${original.arrivalId ? ` of arrival '${original.arrivalId}'` : ""})`;

      if (isConflict) {
        conflicts.push({
          slug: vote.slug,
          ...(original.arrivalId ? { originalArrivalId: original.arrivalId } : {}),
          ...(vote.arrivalId ? { duplicateArrivalId: vote.arrivalId } : {}),
          originalVerdict: original.verdict,
          duplicateVerdict: vote.verdict,
          originalConfidence: original.confidence,
          duplicateConfidence: vote.confidence,
          reason,
        });
      }

      rejected.push({
        ...vote,
        disposition: "duplicated",
        reason,
        decisive: false,
        verdict: undefined,
        confidence: undefined,
        ...(original.arrivalId ? { originalArrivalId: original.arrivalId } : {}),
        conflict: isConflict,
      });
      continue;
    }
    acceptedBySlug.set(vote.slug, vote);
    ballot.push(vote);
  }

  return { ballot, rejected, conflicts };
}

/**
 * Format an agreement percentage alongside its valid eligible vote sample size.
 *
 * Distinguishes an absent ballot (`sampleSize === 0` or `agreementPct === null`)
 * from a real ballot with 0% agreement (`0% (0/n, n=n)`).
 */
export function formatAgreementWithSampleSize(
  summary: Pick<CouncilAgreementSummary, "status" | "agreementPct" | "agreeingVotes" | "sampleSize">,
): string {
  if (
    summary.status === "absent_ballot" ||
    summary.sampleSize <= 0 ||
    summary.agreementPct === null
  ) {
    return "No ballot (n=0)";
  }
  return `${summary.agreementPct}% (${summary.agreeingVotes}/${summary.sampleSize}, n=${summary.sampleSize})`;
}

/**
 * Summarize council agreement percentage alongside sample size using only
 * valid eligible votes as the denominator.
 *
 * Invalid, stale, duplicated, cancelled, paused, expired, equivocated,
 * dependency-failure, deadline-abstention, and ineligible-voter attempts are
 * excluded from the denominator. An absent ballot (`sampleSize === 0`) yields
 * `status: "absent_ballot"` and `agreementPct: null` rather than `0%`.
 */
export function summarizeCouncilAgreement(
  attempts: readonly ClassifiedVote[],
  opts?: CouncilAgreementOptions,
): CouncilAgreementSummary {
  const { ballot } = buildBallot([...attempts]);
  const eligibleSet =
    opts?.eligibleVoteSet !== undefined
      ? new Set(
          opts.eligibleVoteSet
            .map((s) => (typeof s === "string" ? s.trim().toLowerCase() : ""))
            .filter(Boolean),
        )
      : null;

  const validEligible = ballot.filter((v) => {
    const slug = (v.slug ?? "").trim().toLowerCase();
    if (!slug) return false;
    if (eligibleSet !== null && !eligibleSet.has(slug)) return false;
    return v.verdict !== undefined && isVerdict(v.verdict);
  });

  const sampleSize = validEligible.length;
  const totalAttempts = attempts.length;
  const excludedCount = Math.max(0, totalAttempts - sampleSize);

  if (sampleSize === 0) {
    const absent: CouncilAgreementSummary = {
      status: "absent_ballot",
      sampleSize: 0,
      agreeingVotes: 0,
      agreementPct: null,
      verdict: null,
      totalAttempts,
      excludedCount,
      display: "No ballot (n=0)",
    };
    return absent;
  }

  let agreeingVotes = 0;
  let verdict: Verdict | null = null;

  if (opts?.targetVerdict !== undefined) {
    verdict = opts.targetVerdict;
    agreeingVotes = validEligible.filter((v) => v.verdict === opts.targetVerdict).length;
  } else {
    let creator = 0;
    let challengers = 0;
    for (const v of validEligible) {
      if (v.verdict === "CREATOR_WINS") creator += 1;
      else if (v.verdict === "CHALLENGERS_WIN" || (v.verdict as string) === "CHALLENGERS_WIN") {
        challengers += 1;
      }
    }
    if (creator === 0 && challengers === 0) {
      agreeingVotes = 0;
      verdict = null;
    } else if (creator > challengers) {
      agreeingVotes = creator;
      verdict = "CREATOR_WINS";
    } else if (challengers > creator) {
      agreeingVotes = challengers;
      verdict = "CHALLENGERS_WIN";
    } else {
      agreeingVotes = creator;
      verdict = null;
    }
  }

  const agreementPct = Math.round((agreeingVotes / sampleSize) * 100);
  const status: CouncilAgreementStatus = "measured";
  return {
    status,
    sampleSize,
    agreeingVotes,
    agreementPct,
    verdict,
    totalAttempts,
    excludedCount,
    display: formatAgreementWithSampleSize({ status, agreementPct, agreeingVotes, sampleSize }),
  };
}

function countDispositions(votes: readonly ClassifiedVote[]): Record<VoteDisposition, number> {
  const counts = EMPTY_DISPOSITIONS();
  for (const vote of votes) counts[vote.disposition] += 1;
  return counts;
}

// ── Versioned Council Ballot Commitment ──────────────────────────────────────

function failCommitment(reason: BallotCommitmentFailureReason, message: string): never {
  throw new BallotCommitmentError(reason, message);
}

function normalizeEligibleVoteSet(raw: readonly string[] | undefined): string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    failCommitment("invalid_eligible_vote_set", "eligibleVoteSet must be a non-empty array of persona slugs");
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") {
      failCommitment("invalid_eligible_vote_set", "eligibleVoteSet entries must be strings");
    }
    const slug = entry.trim().toLowerCase();
    if (!slug || CONTROL_OR_SEP.test(slug)) {
      failCommitment("invalid_eligible_vote_set", `invalid eligible persona slug '${String(entry)}'`);
    }
    if (seen.has(slug)) {
      failCommitment("invalid_eligible_vote_set", `duplicate eligible persona slug '${slug}'`);
    }
    seen.add(slug);
    normalized.push(slug);
  }
  return normalized.sort((a, b) => a.localeCompare(b));
}

function normalizeParticipantIdentities(
  raw: readonly BallotParticipantInput[] | undefined,
  eligibleVoteSet: readonly string[],
  votes: readonly ClassifiedVote[],
): BallotParticipantIdentity[] {
  const eligibleSet = new Set(eligibleVoteSet);
  const bySlug = new Map<string, BallotParticipantIdentity>();

  if (raw !== undefined) {
    if (!Array.isArray(raw) || raw.length === 0) {
      failCommitment("invalid_participant_identity", "participantIdentities must be a non-empty array when provided");
    }
    for (const item of raw) {
      const spec: BallotParticipantIdentity =
        typeof item === "string"
          ? { slug: item }
          : item && typeof item === "object"
            ? item
            : failCommitment("invalid_participant_identity", "participant identity must be a string or object");
      const slug = (spec.slug ?? "").trim().toLowerCase();
      if (!slug || CONTROL_OR_SEP.test(slug)) {
        failCommitment("invalid_participant_identity", `invalid participant slug '${String(spec.slug)}'`);
      }
      if (!eligibleSet.has(slug)) {
        failCommitment(
          "ineligible_voter",
          `participant '${slug}' is not in the eligible vote set`,
        );
      }
      if (bySlug.has(slug)) {
        failCommitment("invalid_participant_identity", `duplicate participant identity for '${slug}'`);
      }
      const address = spec.address !== undefined ? spec.address.trim() : undefined;
      if (address !== undefined && (!address || CONTROL_OR_SEP.test(address))) {
        failCommitment("invalid_participant_identity", `invalid participant address for '${slug}'`);
      }
      const track = spec.track;
      if (track !== undefined && track !== "classic" && track !== "philosopher") {
        failCommitment("invalid_participant_identity", `invalid participant track '${String(track)}' for '${slug}'`);
      }
      const entry: BallotParticipantIdentity = {
        slug,
        ...(address ? { address } : {}),
        ...(track ? { track } : {}),
      };
      bySlug.set(slug, Object.freeze(entry));
    }
  } else {
    // Derive canonical participant identities from the eligible vote set + any vote addresses.
    const voteAddresses = new Map<string, string>();
    for (const v of votes) {
      if (v.disposition === "valid" && v.participantAddress) {
        const slug = v.slug.trim().toLowerCase();
        const addr = v.participantAddress.trim();
        if (CONTROL_OR_SEP.test(addr)) {
          failCommitment("invalid_participant_identity", `invalid participantAddress on vote for '${slug}'`);
        }
        if (!voteAddresses.has(slug)) {
          voteAddresses.set(slug, addr);
        }
      }
    }
    for (const slug of eligibleVoteSet) {
      const address = voteAddresses.get(slug);
      bySlug.set(
        slug,
        Object.freeze({
          slug,
          ...(address ? { address } : {}),
        }),
      );
    }
  }

  return [...bySlug.values()].sort((a, b) => a.slug.localeCompare(b.slug));
}

function serializeParticipant(p: BallotParticipantIdentity): string {
  return `${p.slug}@${p.address ?? ""}:${p.track ?? ""}`;
}

function serializeCommittedVote(v: CommittedBallotVote): string {
  return [
    v.slug,
    v.participantAddress ?? "",
    v.verdict,
    String(v.confidence),
    v.decisive ? "1" : "0",
    v.recordedAtMs !== undefined ? String(v.recordedAtMs) : "",
  ].join("|");
}

/**
 * Deterministic canonical payload for a versioned council ballot commitment.
 */
export function canonicalBallotCommitmentPayload(
  commitment: Omit<CouncilBallotCommitment, "commitmentHash" | "digest">,
): string {
  const lines = [
    "mimir-council-ballot-commitment",
    `version:${commitment.version}`,
    `claim:${commitment.claimId}`,
    `revision:${commitment.claimRevision}`,
    `boundary:${commitment.votingBoundaryMs === null ? "none" : commitment.votingBoundaryMs}`,
    `eligible:${commitment.eligibleVoteSet.join(",")}`,
    `participants:${commitment.participantIdentities.map(serializeParticipant).join(",")}`,
    `ballot:${commitment.ballot.length}`,
    ...commitment.ballot.map(serializeCommittedVote),
  ];
  return lines.join("\n");
}

function computeCommitmentDigest(
  commitment: Omit<CouncilBallotCommitment, "commitmentHash" | "digest">,
): string {
  return createHash("sha256")
    .update(canonicalBallotCommitmentPayload(commitment), "utf8")
    .digest("hex");
}

/**
 * Create a versioned council ballot commitment before outcome evaluation.
 *
 * Binds:
 * - schema `version` ({@link COUNCIL_BALLOT_COMMITMENT_VERSION})
 * - `claimId` and `claimRevision`
 * - `eligibleVoteSet` (the approved eligible persona slugs)
 * - `participantIdentities` (persona slugs and optional wallet addresses / tracks)
 * - `votingBoundaryMs` (when provided) and the canonical `ballot` snapshot.
 *
 * Throws {@link BallotCommitmentError} if any input is malformed, if a voter is
 * outside the eligible vote set or mismatches its bound participant identity, or
 * if any vote was recorded or altered after `votingBoundaryMs`.
 */
export function createBallotCommitment(input: BallotCommitmentInput): CouncilBallotCommitment {
  const version = input.version ?? COUNCIL_BALLOT_COMMITMENT_VERSION;
  if (
    typeof version !== "number" ||
    !Number.isInteger(version) ||
    version !== COUNCIL_BALLOT_COMMITMENT_VERSION
  ) {
    failCommitment(
      "invalid_version",
      `unsupported council ballot commitment version: ${String(version)}`,
    );
  }

  if (!Number.isInteger(input.claimId) || input.claimId < 1) {
    failCommitment("invalid_claim_id", `claimId must be a positive integer, got ${String(input.claimId)}`);
  }

  const claimRevision = normalizeRevisionString(input.claimRevision);
  if (!claimRevision) {
    failCommitment(
      "invalid_claim_revision",
      `claimRevision must be a non-empty string or non-negative integer, got ${String(input.claimRevision)}`,
    );
  }

  let votingBoundaryMs: number | null = null;
  if (input.votingBoundaryMs !== undefined && input.votingBoundaryMs !== null) {
    if (
      typeof input.votingBoundaryMs !== "number" ||
      !Number.isFinite(input.votingBoundaryMs) ||
      !Number.isInteger(input.votingBoundaryMs) ||
      input.votingBoundaryMs < 0
    ) {
      failCommitment(
        "invalid_voting_boundary",
        `votingBoundaryMs must be a non-negative integer epoch ms, got ${String(input.votingBoundaryMs)}`,
      );
    }
    votingBoundaryMs = input.votingBoundaryMs;
  }

  const rawVotes = input.votes ?? input.ballot ?? [];
  if (!Array.isArray(rawVotes)) {
    failCommitment("ballot_altered", "votes must be an array");
  }

  const eligibleVoteSet = normalizeEligibleVoteSet(input.eligibleVoteSet ?? input.eligibleSlugs);
  const eligibleSet = new Set(eligibleVoteSet);
  const participantIdentities = normalizeParticipantIdentities(
    input.participantIdentities ?? input.participants,
    eligibleVoteSet,
    rawVotes,
  );
  const participantBySlug = new Map(participantIdentities.map((p) => [p.slug, p]));

  // Pre-check all attempts for post-boundary alteration or ineligible valid votes
  // before folding duplicates, so boundary violations never slip through silently.
  for (const attempt of rawVotes) {
    if (!attempt || typeof attempt !== "object") {
      failCommitment("ballot_altered", "malformed vote entry in ballot");
    }
    const slug = (attempt.slug ?? "").trim().toLowerCase();
    if (votingBoundaryMs !== null) {
      if (
        attempt.alteredAtMs !== undefined &&
        (!Number.isFinite(attempt.alteredAtMs) || attempt.alteredAtMs > votingBoundaryMs)
      ) {
        failCommitment(
          "altered_after_boundary",
          `vote for '${slug || "unknown"}' was altered at ${String(attempt.alteredAtMs)}ms after approved voting boundary ${votingBoundaryMs}ms`,
        );
      }
      if (
        attempt.recordedAtMs !== undefined &&
        (!Number.isFinite(attempt.recordedAtMs) || attempt.recordedAtMs > votingBoundaryMs)
      ) {
        failCommitment(
          "recorded_after_boundary",
          `vote for '${slug || "unknown"}' was recorded at ${String(attempt.recordedAtMs)}ms after approved voting boundary ${votingBoundaryMs}ms`,
        );
      }
    }
    if (attempt.claimRevision !== undefined) {
      const attemptRev = normalizeRevisionString(attempt.claimRevision);
      if (!attemptRev || attemptRev !== claimRevision) {
        failCommitment(
          "claim_revision_mismatch",
          `vote for '${slug || "unknown"}' targets claimRevision '${String(attempt.claimRevision)}', expected '${claimRevision}'`,
        );
      }
    }
    if (attempt.disposition === "valid") {
      if (!slug || !eligibleSet.has(slug)) {
        failCommitment(
          "ineligible_voter",
          `voter '${slug}' is not in the committed eligible vote set`,
        );
      }
      const boundParticipant = participantBySlug.get(slug);
      if (!boundParticipant) {
        failCommitment(
          "participant_identity_mismatch",
          `voter '${slug}' has no bound participant identity`,
        );
      }
      if (attempt.participantAddress !== undefined) {
        const addr = attempt.participantAddress.trim();
        if (!addr || CONTROL_OR_SEP.test(addr)) {
          failCommitment("invalid_participant_identity", `invalid participantAddress for '${slug}'`);
        }
        if (boundParticipant.address && boundParticipant.address !== addr) {
          failCommitment(
            "participant_identity_mismatch",
            `voter '${slug}' participantAddress '${addr}' does not match bound address '${boundParticipant.address}'`,
          );
        }
      }
    }
  }

  const { ballot: folded } = buildBallot([...rawVotes]);
  const committedBallot: CommittedBallotVote[] = folded.map((vote) => {
    const slug = vote.slug.trim().toLowerCase();
    if (!vote.verdict || !isVerdict(vote.verdict)) {
      failCommitment("ballot_altered", `valid ballot vote for '${slug}' is missing a valid verdict`);
    }
    const confidence = clampConfidence(vote.confidence);
    const decisive = isDecisiveVerdict(vote.verdict);
    if (vote.decisive !== decisive) {
      failCommitment("ballot_altered", `ballot vote for '${slug}' has inconsistent decisive flag`);
    }
    const bound = participantBySlug.get(slug);
    const participantAddress = vote.participantAddress?.trim() || bound?.address;
    const item: CommittedBallotVote = {
      slug,
      ...(participantAddress ? { participantAddress } : {}),
      verdict: vote.verdict,
      confidence,
      decisive,
      ...(vote.recordedAtMs !== undefined ? { recordedAtMs: vote.recordedAtMs } : {}),
    };
    return Object.freeze(item);
  });

  const unsigned = {
    version,
    claimId: input.claimId,
    claimRevision,
    votingBoundaryMs,
    eligibleVoteSet: Object.freeze([...eligibleVoteSet]),
    participantIdentities: Object.freeze([...participantIdentities]),
    ballot: Object.freeze(committedBallot),
  };

  const commitmentHash = computeCommitmentDigest(unsigned);

  return Object.freeze({
    ...unsigned,
    commitmentHash,
    digest: commitmentHash,
  });
}

/** Alias for {@link createBallotCommitment}. */
export const commitCouncilBallot = createBallotCommitment;

/**
 * Verify a candidate ballot and evaluation context against a versioned council
 * ballot commitment before outcome evaluation.
 *
 * Rejects any ballot altered after the approved voting boundary, any claim
 * revision or eligible vote set drift, any participant identity mismatch, and
 * any version or SHA-256 digest mismatch.
 */
export function verifyBallotCommitment(
  commitment: CouncilBallotCommitment | null | undefined,
  attempts: readonly ClassifiedVote[],
  context?: BallotCommitmentVerifyContext,
): BallotCommitmentVerification {
  if (!commitment || typeof commitment !== "object") {
    return {
      ok: false,
      reason: "ballot_altered",
      detail: "missing council ballot commitment",
    };
  }

  if (
    typeof commitment.version !== "number" ||
    !Number.isInteger(commitment.version) ||
    commitment.version !== COUNCIL_BALLOT_COMMITMENT_VERSION
  ) {
    return {
      ok: false,
      reason: "invalid_version",
      detail: `unsupported ballot commitment version ${String(commitment.version)} (expected ${COUNCIL_BALLOT_COMMITMENT_VERSION})`,
    };
  }

  if (!Number.isInteger(commitment.claimId) || commitment.claimId < 1) {
    return {
      ok: false,
      reason: "invalid_claim_id",
      detail: `invalid committed claimId ${String(commitment.claimId)}`,
    };
  }

  if (context?.claimId !== undefined && context.claimId !== commitment.claimId) {
    return {
      ok: false,
      reason: "invalid_claim_id",
      detail: `evaluation claimId ${context.claimId} does not match committed claimId ${commitment.claimId}`,
    };
  }

  const committedRevision = normalizeRevisionString(commitment.claimRevision);
  if (!committedRevision) {
    return {
      ok: false,
      reason: "invalid_claim_revision",
      detail: "committed claimRevision is empty or invalid",
    };
  }

  if (context?.claimRevision !== undefined) {
    const contextRevision = normalizeRevisionString(context.claimRevision);
    if (!contextRevision || contextRevision !== committedRevision) {
      return {
        ok: false,
        reason: "claim_revision_mismatch",
        detail: `evaluation claimRevision '${String(context.claimRevision)}' does not match committed revision '${committedRevision}'`,
      };
    }
  }

  if (
    commitment.votingBoundaryMs !== null &&
    (typeof commitment.votingBoundaryMs !== "number" ||
      !Number.isFinite(commitment.votingBoundaryMs) ||
      !Number.isInteger(commitment.votingBoundaryMs) ||
      commitment.votingBoundaryMs < 0)
  ) {
    return {
      ok: false,
      reason: "invalid_voting_boundary",
      detail: `invalid committed votingBoundaryMs ${String(commitment.votingBoundaryMs)}`,
    };
  }

  if (
    context?.votingBoundaryMs !== undefined &&
    context.votingBoundaryMs !== null &&
    commitment.votingBoundaryMs !== null &&
    context.votingBoundaryMs !== commitment.votingBoundaryMs
  ) {
    return {
      ok: false,
      reason: "invalid_voting_boundary",
      detail: `evaluation votingBoundaryMs ${context.votingBoundaryMs} does not match committed boundary ${commitment.votingBoundaryMs}`,
    };
  }

  const effectiveBoundaryMs =
    commitment.votingBoundaryMs ??
    (context?.votingBoundaryMs !== undefined && context.votingBoundaryMs !== null
      ? context.votingBoundaryMs
      : null);

  let committedEligible: string[];
  try {
    committedEligible = normalizeEligibleVoteSet(commitment.eligibleVoteSet);
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof BallotCommitmentError ? err.reason : "invalid_eligible_vote_set",
      detail: err instanceof Error ? err.message : "invalid committed eligibleVoteSet",
    };
  }

  if (
    committedEligible.length !== commitment.eligibleVoteSet.length ||
    committedEligible.some((slug, idx) => slug !== commitment.eligibleVoteSet[idx])
  ) {
    return {
      ok: false,
      reason: "eligible_vote_set_mismatch",
      detail: "committed eligibleVoteSet is not in canonical form",
    };
  }

  if (context?.eligibleVoteSet !== undefined) {
    let contextEligible: string[];
    try {
      contextEligible = normalizeEligibleVoteSet(context.eligibleVoteSet);
    } catch (err) {
      return {
        ok: false,
        reason: err instanceof BallotCommitmentError ? err.reason : "invalid_eligible_vote_set",
        detail: err instanceof Error ? err.message : "invalid context eligibleVoteSet",
      };
    }
    if (
      contextEligible.length !== committedEligible.length ||
      contextEligible.some((slug, idx) => slug !== committedEligible[idx])
    ) {
      return {
        ok: false,
        reason: "eligible_vote_set_mismatch",
        detail: `eligible vote set [${contextEligible.join(",")}] does not match committed set [${committedEligible.join(",")}]`,
      };
    }
  }

  let committedParticipants: BallotParticipantIdentity[];
  try {
    committedParticipants = normalizeParticipantIdentities(
      commitment.participantIdentities,
      committedEligible,
      [],
    );
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof BallotCommitmentError ? err.reason : "invalid_participant_identity",
      detail: err instanceof Error ? err.message : "invalid committed participantIdentities",
    };
  }

  if (
    committedParticipants.length !== commitment.participantIdentities.length ||
    committedParticipants.some(
      (p, idx) =>
        serializeParticipant(p) !== serializeParticipant(commitment.participantIdentities[idx]!),
    )
  ) {
    return {
      ok: false,
      reason: "participant_identity_mismatch",
      detail: "committed participantIdentities were altered or out of canonical order",
    };
  }

  if (context?.participantIdentities !== undefined) {
    let contextParticipants: BallotParticipantIdentity[];
    try {
      contextParticipants = normalizeParticipantIdentities(
        context.participantIdentities,
        committedEligible,
        [],
      );
    } catch (err) {
      return {
        ok: false,
        reason: err instanceof BallotCommitmentError ? err.reason : "invalid_participant_identity",
        detail: err instanceof Error ? err.message : "invalid context participantIdentities",
      };
    }
    if (
      contextParticipants.length !== committedParticipants.length ||
      contextParticipants.some(
        (p, idx) => serializeParticipant(p) !== serializeParticipant(committedParticipants[idx]!),
      )
    ) {
      return {
        ok: false,
        reason: "participant_identity_mismatch",
        detail: "evaluation participantIdentities do not match committed participant identities",
      };
    }
  }

  // Recompute digest over the commitment object itself to detect any tampering with commitment fields.
  const expectedHash = computeCommitmentDigest({
    version: commitment.version,
    claimId: commitment.claimId,
    claimRevision: committedRevision,
    votingBoundaryMs: commitment.votingBoundaryMs,
    eligibleVoteSet: commitment.eligibleVoteSet,
    participantIdentities: commitment.participantIdentities,
    ballot: commitment.ballot,
  });

  const providedHash = (commitment.commitmentHash ?? commitment.digest ?? "").trim().toLowerCase();
  if (
    !providedHash ||
    providedHash !== expectedHash ||
    (commitment.digest !== undefined && commitment.digest.trim().toLowerCase() !== expectedHash)
  ) {
    return {
      ok: false,
      reason: "digest_mismatch",
      detail: "ballot commitment hash does not match canonical commitment payload",
      commitmentHash: providedHash,
      expectedHash,
    };
  }

  const eligibleSet = new Set(committedEligible);
  const participantBySlug = new Map(committedParticipants.map((p) => [p.slug, p]));

  // Inspect every attempt for post-boundary edits, revision drift, or ineligible voters.
  for (const attempt of attempts) {
    const slug = (attempt.slug ?? "").trim().toLowerCase();
    if (effectiveBoundaryMs !== null) {
      if (
        attempt.alteredAtMs !== undefined &&
        (!Number.isFinite(attempt.alteredAtMs) || attempt.alteredAtMs > effectiveBoundaryMs)
      ) {
        return {
          ok: false,
          reason: "altered_after_boundary",
          detail: `ballot vote for '${slug || "unknown"}' was altered at ${String(attempt.alteredAtMs)}ms after approved voting boundary ${effectiveBoundaryMs}ms`,
          commitmentHash: providedHash,
          expectedHash,
        };
      }
      if (
        attempt.recordedAtMs !== undefined &&
        (!Number.isFinite(attempt.recordedAtMs) || attempt.recordedAtMs > effectiveBoundaryMs)
      ) {
        return {
          ok: false,
          reason: "recorded_after_boundary",
          detail: `ballot vote for '${slug || "unknown"}' was recorded at ${String(attempt.recordedAtMs)}ms after approved voting boundary ${effectiveBoundaryMs}ms`,
          commitmentHash: providedHash,
          expectedHash,
        };
      }
    }
    if (attempt.claimRevision !== undefined) {
      const attemptRev = normalizeRevisionString(attempt.claimRevision);
      if (!attemptRev || attemptRev !== committedRevision) {
        return {
          ok: false,
          reason: "claim_revision_mismatch",
          detail: `ballot vote for '${slug || "unknown"}' carries claimRevision '${String(attempt.claimRevision)}', expected '${committedRevision}'`,
          commitmentHash: providedHash,
          expectedHash,
        };
      }
    }
    if (attempt.disposition === "valid") {
      if (!slug || !eligibleSet.has(slug)) {
        return {
          ok: false,
          reason: "ineligible_voter",
          detail: `ballot vote from '${slug}' is not in the committed eligible vote set`,
          commitmentHash: providedHash,
          expectedHash,
        };
      }
      const bound = participantBySlug.get(slug);
      if (!bound) {
        return {
          ok: false,
          reason: "participant_identity_mismatch",
          detail: `ballot vote from '${slug}' is missing a committed participant identity`,
          commitmentHash: providedHash,
          expectedHash,
        };
      }
      if (
        bound.address &&
        attempt.participantAddress !== undefined &&
        attempt.participantAddress.trim() !== bound.address
      ) {
        return {
          ok: false,
          reason: "participant_identity_mismatch",
          detail: `ballot vote from '${slug}' has participantAddress '${attempt.participantAddress.trim()}', expected '${bound.address}'`,
          commitmentHash: providedHash,
          expectedHash,
        };
      }
    }
  }

  // Compare folded valid ballot against committed ballot snapshot.
  const { ballot: candidateBallot } = buildBallot([...attempts]);
  if (candidateBallot.length !== commitment.ballot.length) {
    return {
      ok: false,
      reason: "altered_after_boundary",
      detail: `ballot vote count (${candidateBallot.length}) differs from committed ballot (${commitment.ballot.length}) after voting boundary`,
      commitmentHash: providedHash,
      expectedHash,
    };
  }

  for (let i = 0; i < commitment.ballot.length; i += 1) {
    const committedVote = commitment.ballot[i]!;
    const actualVote = candidateBallot[i]!;
    const actualSlug = actualVote.slug.trim().toLowerCase();
    const bound = participantBySlug.get(actualSlug);
    const actualAddress = actualVote.participantAddress?.trim() || bound?.address;
    const actualConfidence = clampConfidence(actualVote.confidence);

    if (actualSlug !== committedVote.slug) {
      return {
        ok: false,
        reason: "altered_after_boundary",
        detail: `ballot order or voter at position ${i} changed from '${committedVote.slug}' to '${actualSlug}' after voting boundary`,
        commitmentHash: providedHash,
        expectedHash,
      };
    }
    if ((actualAddress ?? undefined) !== (committedVote.participantAddress ?? undefined)) {
      return {
        ok: false,
        reason: "participant_identity_mismatch",
        detail: `participant address for '${actualSlug}' changed after voting boundary`,
        commitmentHash: providedHash,
        expectedHash,
      };
    }
    if (
      actualVote.verdict !== committedVote.verdict ||
      actualConfidence !== committedVote.confidence ||
      actualVote.decisive !== committedVote.decisive
    ) {
      return {
        ok: false,
        reason: "altered_after_boundary",
        detail: `ballot vote for '${actualSlug}' was altered after approved voting boundary`,
        commitmentHash: providedHash,
        expectedHash,
      };
    }
    if (
      committedVote.recordedAtMs !== undefined &&
      actualVote.recordedAtMs !== committedVote.recordedAtMs
    ) {
      return {
        ok: false,
        reason: "altered_after_boundary",
        detail: `recordedAtMs for '${actualSlug}' changed after approved voting boundary`,
        commitmentHash: providedHash,
        expectedHash,
      };
    }
  }

  return {
    ok: true,
    detail: "ballot commitment verified",
    commitmentHash: expectedHash,
    expectedHash,
  };
}

/**
 * Decide whether the council ballot may settle the claim, or how to fall back.
 *
 * Every returned evaluation carries `policyRevision`, derived from the effective
 * quorum, so a recorded decision can be replayed deterministically under the
 * same revision.
 *
 * When a ballot commitment or voting-boundary binding is supplied in `opts`,
 * it is verified BEFORE outcome evaluation. Any ballot altered after the
 * approved voting boundary (or mismatching participant identities, claim
 * revision, or eligible vote set) is rejected with `abort_invalid_commitment`.
 *
 * @param strictConfig — when set and {@link isInvalidQuorumConfig} is true,
 *   returns `abort_invalid_config` instead of normalizing.
 */
export function evaluateQuorum(
  attempts: ClassifiedVote[],
  quorumRaw: unknown = DEFAULT_COUNCIL_QUORUM,
  opts?: QuorumEvaluationOptions,
): QuorumEvaluation {
  const claimState = opts?.claimState;
  const quorum = normalizeQuorum(quorumRaw);
  const policyRevision = policyRevisionFor(quorum);
  const absentAgreement = summarizeCouncilAgreement([]);

  if (claimState === "cancelled") {
    return {
      action: "abort_cancelled",
      quorum,
      policyRevision,
      decisiveCount: 0,
      acceptedCount: 0,
      sampleSize: 0,
      agreement: absentAgreement,
      dispositions: countDispositions(attempts),
      reason: "claim is cancelled — council settlement aborted",
      acceptedSlugs: [],
      ballot: [],
      conflicts: [],
    };
  }

  if (claimState === "resolved") {
    return {
      action: "abort_resolved",
      quorum,
      policyRevision,
      decisiveCount: 0,
      acceptedCount: 0,
      sampleSize: 0,
      agreement: absentAgreement,
      dispositions: countDispositions(attempts),
      reason: "claim is already resolved — council pass is stale",
      acceptedSlugs: [],
      ballot: [],
      conflicts: [],
    };
  }

  if (claimState === "paused") {
    return {
      action: "abort_paused",
      quorum,
      policyRevision,
      decisiveCount: 0,
      acceptedCount: 0,
      sampleSize: 0,
      agreement: absentAgreement,
      dispositions: countDispositions(attempts),
      reason: "claim is paused — council settlement aborted",
      acceptedSlugs: [],
      ballot: [],
      conflicts: [],
    };
  }

  const isExpired =
    claimState === "expired" ||
    opts?.ballotExpired === true ||
    (opts?.maxBallotAgeMs != null &&
      opts?.ballotAgeMs != null &&
      opts.ballotAgeMs > opts.maxBallotAgeMs) ||
    (opts?.ballotDeadlineMs != null && (opts.nowMs ?? Date.now()) > opts.ballotDeadlineMs);

  if (isExpired) {
    return {
      action: "abort_expired",
      quorum,
      policyRevision,
      decisiveCount: 0,
      acceptedCount: 0,
      sampleSize: 0,
      agreement: absentAgreement,
      dispositions: countDispositions(attempts),
      reason: "ballot expired — council settlement aborted",
      acceptedSlugs: [],
      ballot: [],
      conflicts: [],
    };
  }

  if (opts?.strictConfig && isInvalidQuorumConfig(quorumRaw)) {
    return {
      action: "abort_invalid_config",
      quorum: 0,
      policyRevision: policyRevisionFor(0),
      decisiveCount: 0,
      acceptedCount: 0,
      sampleSize: 0,
      agreement: absentAgreement,
      dispositions: countDispositions(attempts),
      reason: `invalid COUNCIL_QUORUM value: ${String(quorumRaw)}`,
      acceptedSlugs: [],
      ballot: [],
      conflicts: [],
    };
  }

  // Verify or seal the versioned council ballot commitment BEFORE outcome evaluation.
  let verifiedCommitment: CouncilBallotCommitment | undefined;
  const hasCommitmentContext =
    opts?.commitment !== undefined ||
    opts?.votingBoundaryMs !== undefined ||
    opts?.eligibleVoteSet !== undefined ||
    opts?.claimRevision !== undefined ||
    opts?.participantIdentities !== undefined;

  if (opts?.commitment !== undefined) {
    const verification = verifyBallotCommitment(opts.commitment, attempts, {
      claimId: opts.claimId,
      claimRevision: opts.claimRevision,
      eligibleVoteSet: opts.eligibleVoteSet,
      participantIdentities: opts.participantIdentities,
      votingBoundaryMs: opts.votingBoundaryMs,
    });
    if (!verification.ok) {
      return {
        action: "abort_invalid_commitment",
        quorum,
        policyRevision,
        decisiveCount: 0,
        acceptedCount: 0,
        sampleSize: 0,
        agreement: summarizeCouncilAgreement([]),
        dispositions: countDispositions(attempts),
        reason: `ballot commitment rejected (${verification.reason ?? "ballot_altered"}): ${verification.detail}`,
        acceptedSlugs: [],
        ballot: [],
        conflicts: [],
        commitment: opts.commitment,
        commitmentValid: false,
        commitmentFailureReason: verification.reason ?? "ballot_altered",
      };
    }
    verifiedCommitment = opts.commitment;
  } else if (hasCommitmentContext) {
    try {
      const derivedEligible =
        opts?.eligibleVoteSet ??
        Array.from(
          new Set(
            attempts
              .map((a) => (a.slug ?? "").trim().toLowerCase())
              .filter(Boolean),
          ),
        );
      verifiedCommitment = createBallotCommitment({
        claimId: opts?.claimId ?? 1,
        claimRevision: opts?.claimRevision ?? 1,
        eligibleVoteSet: derivedEligible.length > 0 ? derivedEligible : ["__none__"],
        participantIdentities: opts?.participantIdentities,
        votingBoundaryMs: opts?.votingBoundaryMs,
        votes: attempts,
      });
    } catch (err) {
      const failureReason: BallotCommitmentFailureReason =
        err instanceof BallotCommitmentError ? err.reason : "ballot_altered";
      const detail = err instanceof Error ? err.message : "invalid ballot commitment";
      return {
        action: "abort_invalid_commitment",
        quorum,
        policyRevision,
        decisiveCount: 0,
        acceptedCount: 0,
        sampleSize: 0,
        agreement: summarizeCouncilAgreement([]),
        dispositions: countDispositions(attempts),
        reason: `ballot commitment rejected (${failureReason}): ${detail}`,
        acceptedSlugs: [],
        ballot: [],
        conflicts: [],
        commitmentValid: false,
        commitmentFailureReason: failureReason,
      };
    }
  }

  const { ballot, rejected, conflicts } = buildBallot(attempts, opts);
  const all = [...ballot, ...rejected];
  const dispositions = countDispositions(all);
  const decisive = ballot.filter((v) => v.decisive);
  const decisiveCount = decisive.length;
  const acceptedSlugs = ballot.map((v) => v.slug);
  const commitmentProps =
    verifiedCommitment !== undefined
      ? { commitment: verifiedCommitment, commitmentValid: true }
      : {};
  const independence = opts?.checkIndependence
    ? evaluateQuorumIndependence(ballot, undefined, { quorum, ...opts.independenceConfig })
    : undefined;
  const agreement = summarizeCouncilAgreement(attempts, {
    eligibleVoteSet: opts?.eligibleVoteSet,
  });

  if (decisiveCount >= quorum) {
    return {
      action: "use_council",
      quorum,
      policyRevision,
      decisiveCount,
      acceptedCount: ballot.length,
      sampleSize: agreement.sampleSize,
      agreement,
      dispositions,
      reason: `quorum met: ${decisiveCount}/${quorum} decisive votes (${agreement.display})`,
      acceptedSlugs,
      ballot,
      conflicts,
      ...commitmentProps,
      ...(independence ? { independence } : {}),
    };
  }

  const dep = dispositions.dependency_failure;
  const paused = dispositions.paused;
  const equiv = dispositions.equivocation;
  const expired = dispositions.expired;
  const reasonParts = [
    `below quorum: ${decisiveCount} decisive < ${quorum} (${agreement.display})`,
    dispositions.invalid ? `${dispositions.invalid} invalid` : null,
    dispositions.stale ? `${dispositions.stale} stale` : null,
    dispositions.duplicated ? `${dispositions.duplicated} duplicated` : null,
    dispositions.cancelled ? `${dispositions.cancelled} cancelled` : null,
    paused ? `${paused} paused` : null,
    dep ? `${dep} dependency_failure` : null,
    equiv ? `${equiv} equivocation` : null,
    expired ? `${expired} expired` : null,
  ].filter(Boolean);

  return {
    action: "fallback_solo",
    quorum,
    policyRevision,
    decisiveCount,
    acceptedCount: ballot.length,
    sampleSize: agreement.sampleSize,
    agreement,
    dispositions,
    reason: reasonParts.join("; "),
    acceptedSlugs,
    ballot,
    conflicts,
    ...commitmentProps,
    ...(independence ? { independence } : {}),
  };
}

/** True when the oracle should settle with its own evidence (not abort). */
export function shouldFallbackSolo(evaluation: QuorumEvaluation): boolean {
  return evaluation.action === "fallback_solo";
}

/** True when council tally is authoritative for this settlement. */
export function shouldUseCouncil(evaluation: QuorumEvaluation): boolean {
  return evaluation.action === "use_council";
}

/** True when council settlement aborted due to ballot or deadline expiration. */
export function isExpiredQuorumEvaluation(evaluation: QuorumEvaluation): boolean {
  return evaluation.action === "abort_expired";
}

/** True when vote attempt was classified or rejected as equivocation. */
export function isEquivocatedVote(vote: ClassifiedVote): boolean {
  return vote.disposition === "equivocation";
}

export interface SyntheticScenarioInput {
  slug: string;
  verdict?: Verdict | "error" | "timeout" | "delayed";
  confidence?: number;
  equivocateWith?: Verdict;
  delayedByMs?: number;
  maxAgeMs?: number;
  httpStatus?: number;
}

/**
 * Simulate a council voting scenario covering equivocation, delayed votes,
 * and partial provider outages without making any live network or LLM calls.
 */
export function simulateCouncilScenario(
  scenarios: SyntheticScenarioInput[],
  quorumRaw: unknown = DEFAULT_COUNCIL_QUORUM,
  opts?: QuorumEvaluationOptions,
): QuorumEvaluation {
  const attempts: ClassifiedVote[] = [];

  for (const s of scenarios) {
    if (s.verdict === "error") {
      attempts.push(
        classifyVoteAttempt({
          slug: s.slug,
          claimId: 42,
          expectedClaimId: 42,
          claimState: opts?.claimState ?? "active",
          status: "http_error",
          httpStatus: s.httpStatus ?? 503,
        }),
      );
      continue;
    }

    if (s.verdict === "timeout") {
      attempts.push(
        classifyVoteAttempt({
          slug: s.slug,
          claimId: 42,
          expectedClaimId: 42,
          claimState: opts?.claimState ?? "active",
          status: "timeout",
        }),
      );
      continue;
    }

    const isDelayed =
      s.verdict === "delayed" ||
      (s.delayedByMs != null && s.maxAgeMs != null && s.delayedByMs > s.maxAgeMs);

    const voteAttempt: VoteAttemptInput = {
      slug: s.slug,
      claimId: 42,
      expectedClaimId: 42,
      claimState: opts?.claimState ?? "active",
      status: "ok",
      verdict: s.verdict === "delayed" ? "CREATOR_WINS" : s.verdict ?? "CREATOR_WINS",
      confidence: s.confidence ?? 80,
      ageMs: s.delayedByMs,
      maxAgeMs: s.maxAgeMs,
      expired: isDelayed,
    };
    attempts.push(classifyVoteAttempt(voteAttempt));

    if (s.equivocateWith) {
      attempts.push(
        classifyVoteAttempt({
          slug: s.slug,
          claimId: 42,
          expectedClaimId: 42,
          claimState: opts?.claimState ?? "active",
          status: "ok",
          verdict: s.equivocateWith,
          confidence: s.confidence ?? 80,
        }),
      );
    }
  }

  return evaluateQuorum(attempts, quorumRaw, opts);
}

/** Minimal shape of a claim as read from chain for joinability selection. */
export interface JoinableClaimInput {
  id: number;
  /** Claim lifecycle state as reported by the contract. */
  state?: ClaimSettleState | string;
  /** Unix seconds deadline for joining, when known. */
  joinDeadline?: number | bigint | null;
  /** Unix seconds when the claim was created, when known. */
  createdAt?: number | bigint | null;
  /** True when the claim has already been settled/resolved. */
  resolved?: boolean;
  /** True when the claim has been cancelled. */
  cancelled?: boolean;
  /** True when the claim is paused. */
  paused?: boolean;
  /** Number of jurors already on the claim, when known. */
  jurCount?: number;
  /** Maximum jurors allowed on the claim, when known. */
  maxJurors?: number;
}

const TERMINAL_STATES = new Set<string>(["cancelled", "resolved"]);

function toSeconds(value: number | bigint | null | undefined): number | null {
  if (value == null || value === undefined) return null;
  if (typeof value === "bigint") {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return Number.isFinite(value) ? value : null;
}

/**
 * Select claims that are still joinable at `totalSeconds`: open/active,
 * not cancelled/resolved/paused, join deadline not yet passed, and juror
 * slots remaining. Pure so the poll loop can delegate the filter to it and
 * tests can exercise it without a chain.
 *
 * @param claims — batched reads from `readClaimsBatch`
 * @param now — current time in Unix seconds (matches contract timestamps)
 */
export function selectJoinableClaims(
  claims: readonly JoinableClaimInput[],
  now: number,
): JoinableClaimInput[] {
  if (!Number.isFinite(now)) return [];
  const out: JoinableClaimInput[] = [];
  for (const claim of claims) {
    if (!claim || !Number.isInteger(claim.id) || claim.id < 1) continue;
    if (claim.resolved || claim.cancelled || claim.paused) continue;
    if (claim.state != null && TERMINAL_STATES.has(String(claim.state).toLowerCase())) continue;
    if (claim.state != null && String(claim.state).toLowerCase() === "paused") continue;

    const deadline = toSeconds(claim.joinDeadline);
    if (deadline != null && deadline > 0 && now >= deadline) continue;

    if (
      claim.maxJurors != null &&
      Number.isFinite(claim.maxJurors) &&
      claim.jurCount != null &&
      Number.isFinite(claim.jurCount) &&
      claim.jurCount >= claim.maxJurors
    ) {
      continue;
    }

    out.push(claim);
  }
  return out;
}
