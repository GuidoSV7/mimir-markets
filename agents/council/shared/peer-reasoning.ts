/**
 * Paid council-to-council reads and versioned peer-reasoning ballot commitments.
 *
 * A persona can buy another persona's public reasoning before making its own
 * decision. This turns the council into a small information market instead of
 * ten isolated voters.
 *
 * Deliberation deadlines: each peer read pass can be bounded by an overall
 * deadline. Sellers that did not contribute reasoning before the deadline are
 * reported by `buyPeerReasoningOutcomes` as deadline abstentions rather than
 * being silently dropped, so a missing opinion is never mistaken for consensus.
 *
 * Before outcome evaluation, peer-reasoning reads can be bound into a versioned
 * commitment ({@link createPeerReasoningCommitment} / {@link verifyPeerReasoningCommitment})
 * that locks participant identities (buyer + eligible sellers), claim revision,
 * and the eligible vote set, and rejects any ballot or read altered after the
 * approved voting boundary.
 */

import { createHash } from "node:crypto";
import { fetchWithBudget, payingWalletFor, type PayingWallet } from "../../../lib/x402/buyer";
import { outboundTraceHeaders } from "../../../lib/ops/trace-http";
import { getCouncilWallet } from "../../../lib/agent-wallets";
import {
  BallotCommitmentError,
  COUNCIL_BALLOT_COMMITMENT_VERSION,
  createBallotCommitment,
  formatAgreementWithSampleSize,
  verifyBallotCommitment,
  type BallotCommitmentFailureReason,
  type BallotCommitmentVerification,
  type BallotParticipantIdentity,
  type BallotParticipantInput,
  type CouncilAgreementStatus,
  type CouncilBallotCommitment,
} from "../../../lib/council/quorum";
import { usdcToUnits } from "../../../lib/usdc";
import { sha256Hex } from "../../../lib/content-hash";
import {
  type PersonaSpec,
  personaSecretEnv,
} from "../personas";

export {
  BallotCommitmentError,
  COUNCIL_BALLOT_COMMITMENT_VERSION,
  createBallotCommitment,
  verifyBallotCommitment,
  type BallotCommitmentFailureReason,
  type BallotCommitmentVerification,
  type BallotParticipantIdentity,
  type BallotParticipantInput,
  type CouncilBallotCommitment,
};

// Literal, not an alias: quorum -> independence -> peer-reasoning is a load cycle,
// so reading the quorum binding at module top level throws. The type pins equality.
export const PEER_REASONING_COMMITMENT_VERSION: typeof COUNCIL_BALLOT_COMMITMENT_VERSION = 1;

export interface ClaimStatementInput {
  question?: string;
  creatorPosition?: string;
  creator_position?: string;
  sideA?: string;
  counterPosition?: string;
  counter_position?: string;
  opponent_position?: string;
  sideB?: string;
  resolutionUrl?: string;
  resolution_url?: string;
  settlementRule?: string;
  settlement_rule?: string;
  contextHash?: string;
  context_hash?: string;
}

/**
 * Computes a deterministic SHA-256 digest over a claim's statement wording
 * (question, creator position, counter position) and source commitment
 * (resolution URL, settlement rule, context hash).
 *
 * Any change to wording or source commitment produces a different digest,
 * invalidating cached peer reasoning while preserving entries for unrelated claims.
 */
export function claimStatementDigest(claim: ClaimStatementInput): string {
  const question = (claim.question ?? "").trim();
  const creatorPos = (claim.creatorPosition ?? claim.creator_position ?? claim.sideA ?? "").trim();
  const counterPos = (claim.counterPosition ?? claim.counter_position ?? claim.opponent_position ?? claim.sideB ?? "").trim();
  const sourceUrl = (claim.resolutionUrl ?? claim.resolution_url ?? "").trim();
  const rule = (claim.settlementRule ?? claim.settlement_rule ?? "").trim();
  const ctxHash = (claim.contextHash ?? claim.context_hash ?? "").trim().toLowerCase();

  const payload = [
    `question:${question}`,
    `creator:${creatorPos}`,
    `counter:${counterPos}`,
    `source:${sourceUrl}`,
    `rule:${rule}`,
    `context:${ctxHash}`,
  ].join("\n");

  return sha256Hex(payload);
}

/** Upper bound on cached peer reasoning entries so memory stays bounded. */
export const PEER_REASONING_CACHE_MAX_ENTRIES = 500;

export interface PersistedPeerReasoning {
  claimId: number;
  buyerSlug: string;
  statementDigest: string;
  reads: PeerReasoningRead[];
  cachedAt: number;
}

const persistentPeerReasoningCache = new Map<string, PersistedPeerReasoning>();

export function peerReasoningCacheKey(
  claimId: number,
  buyerSlug: string,
  statementDigest?: string,
): string {
  return statementDigest ? `${claimId}:${buyerSlug}:${statementDigest}` : `${claimId}:${buyerSlug}`;
}

export function getCachedPeerReasoning(
  claimId: number,
  buyerSlug: string,
  statementDigest?: string,
): PeerReasoningRead[] | null {
  if (statementDigest) {
    const key = peerReasoningCacheKey(claimId, buyerSlug, statementDigest);
    const hit = persistentPeerReasoningCache.get(key);
    if (hit) return hit.reads;
    return null;
  }
  for (const [, value] of persistentPeerReasoningCache) {
    if (value.claimId === claimId && value.buyerSlug === buyerSlug) {
      return value.reads;
    }
  }
  return null;
}

export function setCachedPeerReasoning(
  claimId: number,
  buyerSlug: string,
  reads: PeerReasoningRead[],
  statementDigest = "",
  nowMs = Date.now(),
): void {
  // Clear any existing entries for this claimId and buyerSlug so old digests are replaced
  for (const [key, value] of persistentPeerReasoningCache) {
    if (value.claimId === claimId && value.buyerSlug === buyerSlug) {
      persistentPeerReasoningCache.delete(key);
    }
  }

  const key = peerReasoningCacheKey(claimId, buyerSlug, statementDigest);
  persistentPeerReasoningCache.set(key, {
    claimId,
    buyerSlug,
    statementDigest,
    reads,
    cachedAt: nowMs,
  });
  while (persistentPeerReasoningCache.size > PEER_REASONING_CACHE_MAX_ENTRIES) {
    const oldest = persistentPeerReasoningCache.keys().next().value;
    if (oldest === undefined) break;
    persistentPeerReasoningCache.delete(oldest);
  }
}

export function clearPeerReasoningCache(): void {
  persistentPeerReasoningCache.clear();
}

export function peerReasoningCacheSize(): number {
  return persistentPeerReasoningCache.size;
}

export function prunePeerReasoningCache(joinableClaimIds: ReadonlySet<number>): void {
  for (const [key, value] of persistentPeerReasoningCache) {
    if (!joinableClaimIds.has(value.claimId)) {
      persistentPeerReasoningCache.delete(key);
    }
  }
}

export function invalidatePeerReasoning(claimId: number, statementDigest?: string): void {
  for (const [key, value] of persistentPeerReasoningCache) {
    if (value.claimId === claimId) {
      if (!statementDigest || value.statementDigest === statementDigest) {
        persistentPeerReasoningCache.delete(key);
      }
    }
  }
}

export interface PeerReasoningRead {
  sellerSlug: string;
  sellerName: string;
  reasoning: string;
  pricePaidUnits: string | null;
  /**
   * Quorum policy revision in force when this read was taken. Recorded so
   * aggregate decisions can reference the exact policy they were made under,
   * and so historical captured ballots replay deterministically even after
   * policy defaults change.
   */
  policyRevision?: string;
  claimRevision?: string;
  recordedAtMs?: number;
  alteredAtMs?: number;
}

/**
 * A peer that was asked but did not contribute reasoning in time. This is an
 * abstention, not a disagreement: it carries no opinion and must not be counted
 * toward either side of a consensus.
 */
export interface PeerDeadlineAbstention {
  kind: "deadline_abstention";
  sellerSlug: string;
  reason: "deadline_exceeded";
}

export type PeerReadOutcome = PeerReasoningRead | PeerDeadlineAbstention;

function isDeadlineAbstention(o: PeerReadOutcome): o is PeerDeadlineAbstention {
  return (o as PeerDeadlineAbstention).kind === "deadline_abstention";
}

/** Narrow a mixed outcome list to substantive peer reasoning only. */
export function substantivePeerReads(outcomes: readonly PeerReadOutcome[]): PeerReasoningRead[] {
  return outcomes.filter((o): o is PeerReasoningRead => !isDeadlineAbstention(o));
}

export interface CommittedPeerReasoningRead {
  readonly sellerSlug: string;
  readonly sellerName: string;
  readonly reasoningHash: string;
  readonly pricePaidUnits: string | null;
  readonly recordedAtMs?: number;
}

export interface PeerReasoningCommitment {
  readonly version: number;
  readonly claimId: number;
  readonly claimRevision: string;
  readonly buyerSlug: string;
  readonly votingBoundaryMs: number | null;
  readonly eligibleVoteSet: readonly string[];
  readonly participantIdentities: readonly BallotParticipantIdentity[];
  readonly reads: readonly CommittedPeerReasoningRead[];
  readonly commitmentHash: string;
  readonly digest: string;
}

export interface PeerReasoningCommitmentInput {
  version?: number;
  claimId: number;
  claimRevision: number | string;
  buyerSlug: string;
  eligibleVoteSet: readonly string[];
  participantIdentities?: readonly BallotParticipantInput[];
  votingBoundaryMs?: number | null;
  reads: readonly PeerReasoningRead[];
}

export interface PeerReasoningVerifyContext {
  claimId?: number;
  claimRevision?: number | string;
  buyerSlug?: string;
  eligibleVoteSet?: readonly string[];
  participantIdentities?: readonly BallotParticipantInput[];
  votingBoundaryMs?: number | null;
}

/**
 * Stable reference for the quorum policy revision that peer reads are
 * recorded under. Pinned explicitly so that changing defaults elsewhere does
 * not silently rewrite the revision attached to previously captured ballots.
 */
export const PEER_REASONING_POLICY_REVISION = "quorum-policy/v1";

interface ReasoningResponse {
  claimId?: number;
  claimRevision?: number | string;
  reasoning?: string;
  paidTo?: string;
  recordedAtMs?: number;
  alteredAtMs?: number;
  persona?: {
    slug?: string;
    name?: string;
  };
}

const CONTROL_OR_SEP = /[\u0000-\u001f\u007f|,]/;

function normalizeSlug(raw: unknown): string {
  return typeof raw === "string" ? raw.trim().toLowerCase() : "";
}

function normalizeRevision(value: number | string | undefined | null): string | null {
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

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function normalizePeerEligibleSet(
  raw: readonly string[],
  buyerSlug: string,
): string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new BallotCommitmentError(
      "invalid_eligible_vote_set",
      "eligibleVoteSet must be a non-empty array of peer persona slugs",
    );
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const slug = normalizeSlug(item);
    if (!slug || CONTROL_OR_SEP.test(slug)) {
      throw new BallotCommitmentError(
        "invalid_eligible_vote_set",
        `invalid eligible peer slug '${String(item)}'`,
      );
    }
    if (slug === buyerSlug) {
      throw new BallotCommitmentError(
        "ineligible_voter",
        `buyer '${buyerSlug}' cannot be in its own eligible peer vote set`,
      );
    }
    if (seen.has(slug)) {
      throw new BallotCommitmentError(
        "invalid_eligible_vote_set",
        `duplicate eligible peer slug '${slug}'`,
      );
    }
    seen.add(slug);
    out.push(slug);
  }
  return out.sort((a, b) => a.localeCompare(b));
}

function normalizePeerParticipants(
  raw: readonly BallotParticipantInput[] | undefined,
  buyerSlug: string,
  eligibleVoteSet: readonly string[],
): BallotParticipantIdentity[] {
  const allowed = new Set<string>([buyerSlug, ...eligibleVoteSet]);
  const bySlug = new Map<string, BallotParticipantIdentity>();

  if (raw !== undefined) {
    if (!Array.isArray(raw) || raw.length === 0) {
      throw new BallotCommitmentError(
        "invalid_participant_identity",
        "participantIdentities must be a non-empty array when provided",
      );
    }
    for (const item of raw) {
      const spec: BallotParticipantIdentity =
        typeof item === "string"
          ? { slug: item }
          : item && typeof item === "object"
            ? item
            : (() => {
                throw new BallotCommitmentError(
                  "invalid_participant_identity",
                  "participant identity must be a string or object",
                );
              })();
      const slug = normalizeSlug(spec.slug);
      if (!slug || CONTROL_OR_SEP.test(slug)) {
        throw new BallotCommitmentError(
          "invalid_participant_identity",
          `invalid participant slug '${String(spec.slug)}'`,
        );
      }
      if (!allowed.has(slug)) {
        throw new BallotCommitmentError(
          "ineligible_voter",
          `participant '${slug}' is neither buyer '${buyerSlug}' nor in eligibleVoteSet`,
        );
      }
      if (bySlug.has(slug)) {
        throw new BallotCommitmentError(
          "invalid_participant_identity",
          `duplicate participant identity for '${slug}'`,
        );
      }
      const address = spec.address !== undefined ? spec.address.trim() : undefined;
      if (address !== undefined && (!address || CONTROL_OR_SEP.test(address))) {
        throw new BallotCommitmentError(
          "invalid_participant_identity",
          `invalid participant address for '${slug}'`,
        );
      }
      const track = spec.track;
      if (track !== undefined && track !== "classic" && track !== "philosopher") {
        throw new BallotCommitmentError(
          "invalid_participant_identity",
          `invalid participant track '${String(track)}' for '${slug}'`,
        );
      }
      bySlug.set(
        slug,
        Object.freeze({
          slug,
          ...(address ? { address } : {}),
          ...(track ? { track } : {}),
        }),
      );
    }
    if (!bySlug.has(buyerSlug)) {
      throw new BallotCommitmentError(
        "participant_identity_mismatch",
        `buyer '${buyerSlug}' is missing from participantIdentities`,
      );
    }
  } else {
    for (const slug of allowed) {
      bySlug.set(slug, Object.freeze({ slug }));
    }
  }

  return [...bySlug.values()].sort((a, b) => a.slug.localeCompare(b.slug));
}

function serializePeerParticipant(p: BallotParticipantIdentity): string {
  return `${p.slug}@${p.address ?? ""}:${p.track ?? ""}`;
}

function serializeCommittedPeerRead(r: CommittedPeerReasoningRead): string {
  return [
    r.sellerSlug,
    r.sellerName,
    r.reasoningHash,
    r.pricePaidUnits ?? "",
    r.recordedAtMs !== undefined ? String(r.recordedAtMs) : "",
  ].join("|");
}

function canonicalPeerReasoningCommitmentPayload(
  commitment: Omit<PeerReasoningCommitment, "commitmentHash" | "digest">,
): string {
  return [
    "mimir-council-peer-reasoning-commitment",
    `version:${commitment.version}`,
    `claim:${commitment.claimId}`,
    `revision:${commitment.claimRevision}`,
    `buyer:${commitment.buyerSlug}`,
    `boundary:${commitment.votingBoundaryMs === null ? "none" : commitment.votingBoundaryMs}`,
    `eligible:${commitment.eligibleVoteSet.join(",")}`,
    `participants:${commitment.participantIdentities.map(serializePeerParticipant).join(",")}`,
    `reads:${commitment.reads.length}`,
    ...commitment.reads.map(serializeCommittedPeerRead),
  ].join("\n");
}

function computePeerCommitmentDigest(
  commitment: Omit<PeerReasoningCommitment, "commitmentHash" | "digest">,
): string {
  return sha256Text(canonicalPeerReasoningCommitmentPayload(commitment));
}

/**
 * Create a versioned commitment over a buyer persona's peer-reasoning ballot
 * before outcome evaluation.
 */
export function createPeerReasoningCommitment(
  input: PeerReasoningCommitmentInput,
): PeerReasoningCommitment {
  const version = input.version ?? PEER_REASONING_COMMITMENT_VERSION;
  if (
    typeof version !== "number" ||
    !Number.isInteger(version) ||
    version !== PEER_REASONING_COMMITMENT_VERSION
  ) {
    throw new BallotCommitmentError(
      "invalid_version",
      `unsupported peer-reasoning commitment version: ${String(version)}`,
    );
  }

  if (!Number.isInteger(input.claimId) || input.claimId < 1) {
    throw new BallotCommitmentError(
      "invalid_claim_id",
      `claimId must be a positive integer, got ${String(input.claimId)}`,
    );
  }

  const claimRevision = normalizeRevision(input.claimRevision);
  if (!claimRevision) {
    throw new BallotCommitmentError(
      "invalid_claim_revision",
      `claimRevision must be a non-empty string or non-negative integer, got ${String(input.claimRevision)}`,
    );
  }

  const buyerSlug = normalizeSlug(input.buyerSlug);
  if (!buyerSlug || CONTROL_OR_SEP.test(buyerSlug)) {
    throw new BallotCommitmentError(
      "invalid_participant_identity",
      `invalid buyerSlug '${String(input.buyerSlug)}'`,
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
      throw new BallotCommitmentError(
        "invalid_voting_boundary",
        `votingBoundaryMs must be a non-negative integer epoch ms, got ${String(input.votingBoundaryMs)}`,
      );
    }
    votingBoundaryMs = input.votingBoundaryMs;
  }

  const eligibleVoteSet = normalizePeerEligibleSet(input.eligibleVoteSet, buyerSlug);
  const eligibleSet = new Set(eligibleVoteSet);
  const participantIdentities = normalizePeerParticipants(
    input.participantIdentities,
    buyerSlug,
    eligibleVoteSet,
  );
  const participantBySlug = new Map(participantIdentities.map((p) => [p.slug, p]));

  if (!Array.isArray(input.reads)) {
    throw new BallotCommitmentError("ballot_altered", "reads must be an array");
  }

  const seenSellers = new Set<string>();
  const committedReads: CommittedPeerReasoningRead[] = [];

  for (const read of input.reads) {
    const sellerSlug = normalizeSlug(read?.sellerSlug);
    if (!sellerSlug || CONTROL_OR_SEP.test(sellerSlug)) {
      throw new BallotCommitmentError(
        "invalid_participant_identity",
        `invalid sellerSlug '${String(read?.sellerSlug)}'`,
      );
    }
    if (!eligibleSet.has(sellerSlug)) {
      throw new BallotCommitmentError(
        "ineligible_voter",
        `seller '${sellerSlug}' is not in the committed eligible vote set`,
      );
    }
    if (!participantBySlug.has(sellerSlug)) {
      throw new BallotCommitmentError(
        "participant_identity_mismatch",
        `seller '${sellerSlug}' has no bound participant identity`,
      );
    }
    if (seenSellers.has(sellerSlug)) {
      throw new BallotCommitmentError(
        "ballot_altered",
        `duplicate peer reasoning read from seller '${sellerSlug}'`,
      );
    }
    if (read.claimRevision !== undefined) {
      const readRev = normalizeRevision(read.claimRevision);
      if (!readRev || readRev !== claimRevision) {
        throw new BallotCommitmentError(
          "claim_revision_mismatch",
          `peer read from '${sellerSlug}' carries claimRevision '${String(read.claimRevision)}', expected '${claimRevision}'`,
        );
      }
    }
    if (votingBoundaryMs !== null) {
      if (
        read.alteredAtMs !== undefined &&
        (!Number.isFinite(read.alteredAtMs) || read.alteredAtMs > votingBoundaryMs)
      ) {
        throw new BallotCommitmentError(
          "altered_after_boundary",
          `peer read from '${sellerSlug}' was altered at ${String(read.alteredAtMs)}ms after approved voting boundary ${votingBoundaryMs}ms`,
        );
      }
      if (
        read.recordedAtMs !== undefined &&
        (!Number.isFinite(read.recordedAtMs) || read.recordedAtMs > votingBoundaryMs)
      ) {
        throw new BallotCommitmentError(
          "recorded_after_boundary",
          `peer read from '${sellerSlug}' was recorded at ${String(read.recordedAtMs)}ms after approved voting boundary ${votingBoundaryMs}ms`,
        );
      }
    }
    const reasoning = String(read.reasoning ?? "").trim();
    if (!reasoning) {
      throw new BallotCommitmentError(
        "ballot_altered",
        `peer read from '${sellerSlug}' has empty reasoning`,
      );
    }
    const sellerName = String(read.sellerName ?? sellerSlug).trim();
    if (!sellerName || CONTROL_OR_SEP.test(sellerName)) {
      throw new BallotCommitmentError(
        "invalid_participant_identity",
        `invalid sellerName for '${sellerSlug}'`,
      );
    }

    seenSellers.add(sellerSlug);
    committedReads.push(
      Object.freeze({
        sellerSlug,
        sellerName,
        reasoningHash: sha256Text(reasoning),
        pricePaidUnits: read.pricePaidUnits ?? null,
        ...(read.recordedAtMs !== undefined ? { recordedAtMs: read.recordedAtMs } : {}),
      }),
    );
  }

  const unsigned = {
    version,
    claimId: input.claimId,
    claimRevision,
    buyerSlug,
    votingBoundaryMs,
    eligibleVoteSet: Object.freeze([...eligibleVoteSet]),
    participantIdentities: Object.freeze([...participantIdentities]),
    reads: Object.freeze(committedReads),
  };

  const commitmentHash = computePeerCommitmentDigest(unsigned);

  return Object.freeze({
    ...unsigned,
    commitmentHash,
    digest: commitmentHash,
  });
}

/**
 * Verify a list of peer-reasoning reads against a sealed {@link PeerReasoningCommitment}
 * before outcome evaluation.
 */
export function verifyPeerReasoningCommitment(
  commitment: PeerReasoningCommitment | null | undefined,
  reads: readonly PeerReasoningRead[],
  context?: PeerReasoningVerifyContext,
): BallotCommitmentVerification {
  if (!commitment || typeof commitment !== "object") {
    return {
      ok: false,
      reason: "ballot_altered",
      detail: "missing peer-reasoning commitment",
    };
  }

  if (
    typeof commitment.version !== "number" ||
    !Number.isInteger(commitment.version) ||
    commitment.version !== PEER_REASONING_COMMITMENT_VERSION
  ) {
    return {
      ok: false,
      reason: "invalid_version",
      detail: `unsupported peer-reasoning commitment version ${String(commitment.version)}`,
    };
  }

  if (context?.claimId !== undefined && context.claimId !== commitment.claimId) {
    return {
      ok: false,
      reason: "invalid_claim_id",
      detail: `claimId ${context.claimId} does not match committed claimId ${commitment.claimId}`,
    };
  }

  const committedRevision = normalizeRevision(commitment.claimRevision);
  if (!committedRevision) {
    return {
      ok: false,
      reason: "invalid_claim_revision",
      detail: "committed claimRevision is invalid",
    };
  }

  if (context?.claimRevision !== undefined) {
    const contextRevision = normalizeRevision(context.claimRevision);
    if (!contextRevision || contextRevision !== committedRevision) {
      return {
        ok: false,
        reason: "claim_revision_mismatch",
        detail: `claimRevision '${String(context.claimRevision)}' does not match committed revision '${committedRevision}'`,
      };
    }
  }

  const buyerSlug = normalizeSlug(commitment.buyerSlug);
  if (context?.buyerSlug !== undefined && normalizeSlug(context.buyerSlug) !== buyerSlug) {
    return {
      ok: false,
      reason: "participant_identity_mismatch",
      detail: `buyerSlug '${context.buyerSlug}' does not match committed buyer '${buyerSlug}'`,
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
      detail: `votingBoundaryMs ${context.votingBoundaryMs} does not match committed boundary ${commitment.votingBoundaryMs}`,
    };
  }

  let committedEligible: string[];
  try {
    committedEligible = normalizePeerEligibleSet(commitment.eligibleVoteSet, buyerSlug);
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof BallotCommitmentError ? err.reason : "invalid_eligible_vote_set",
      detail: err instanceof Error ? err.message : "invalid committed eligibleVoteSet",
    };
  }

  if (context?.eligibleVoteSet !== undefined) {
    let contextEligible: string[];
    try {
      contextEligible = normalizePeerEligibleSet(context.eligibleVoteSet, buyerSlug);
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
        detail: "eligible vote set does not match committed peer eligibleVoteSet",
      };
    }
  }

  let committedParticipants: BallotParticipantIdentity[];
  try {
    committedParticipants = normalizePeerParticipants(
      commitment.participantIdentities,
      buyerSlug,
      committedEligible,
    );
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof BallotCommitmentError ? err.reason : "invalid_participant_identity",
      detail: err instanceof Error ? err.message : "invalid committed participantIdentities",
    };
  }

  if (context?.participantIdentities !== undefined) {
    let contextParticipants: BallotParticipantIdentity[];
    try {
      contextParticipants = normalizePeerParticipants(
        context.participantIdentities,
        buyerSlug,
        committedEligible,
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
        (p, idx) =>
          serializePeerParticipant(p) !== serializePeerParticipant(committedParticipants[idx]!),
      )
    ) {
      return {
        ok: false,
        reason: "participant_identity_mismatch",
        detail: "participantIdentities do not match committed peer participant identities",
      };
    }
  }

  const expectedHash = computePeerCommitmentDigest({
    version: commitment.version,
    claimId: commitment.claimId,
    claimRevision: committedRevision,
    buyerSlug,
    votingBoundaryMs: commitment.votingBoundaryMs,
    eligibleVoteSet: commitment.eligibleVoteSet,
    participantIdentities: commitment.participantIdentities,
    reads: commitment.reads,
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
      detail: "peer-reasoning commitment hash does not match canonical payload",
      commitmentHash: providedHash,
      expectedHash,
    };
  }

  const effectiveBoundaryMs =
    commitment.votingBoundaryMs ??
    (context?.votingBoundaryMs !== undefined && context.votingBoundaryMs !== null
      ? context.votingBoundaryMs
      : null);
  const eligibleSet = new Set(committedEligible);

  for (const read of reads) {
    const sellerSlug = normalizeSlug(read?.sellerSlug);
    if (!sellerSlug || !eligibleSet.has(sellerSlug)) {
      return {
        ok: false,
        reason: "ineligible_voter",
        detail: `peer read seller '${sellerSlug}' is not in the committed eligible vote set`,
        commitmentHash: providedHash,
        expectedHash,
      };
    }
    if (read.claimRevision !== undefined) {
      const readRev = normalizeRevision(read.claimRevision);
      if (!readRev || readRev !== committedRevision) {
        return {
          ok: false,
          reason: "claim_revision_mismatch",
          detail: `peer read from '${sellerSlug}' has claimRevision '${String(read.claimRevision)}', expected '${committedRevision}'`,
          commitmentHash: providedHash,
          expectedHash,
        };
      }
    }
    if (effectiveBoundaryMs !== null) {
      if (
        read.alteredAtMs !== undefined &&
        (!Number.isFinite(read.alteredAtMs) || read.alteredAtMs > effectiveBoundaryMs)
      ) {
        return {
          ok: false,
          reason: "altered_after_boundary",
          detail: `peer read from '${sellerSlug}' was altered at ${String(read.alteredAtMs)}ms after approved voting boundary ${effectiveBoundaryMs}ms`,
          commitmentHash: providedHash,
          expectedHash,
        };
      }
      if (
        read.recordedAtMs !== undefined &&
        (!Number.isFinite(read.recordedAtMs) || read.recordedAtMs > effectiveBoundaryMs)
      ) {
        return {
          ok: false,
          reason: "recorded_after_boundary",
          detail: `peer read from '${sellerSlug}' was recorded at ${String(read.recordedAtMs)}ms after approved voting boundary ${effectiveBoundaryMs}ms`,
          commitmentHash: providedHash,
          expectedHash,
        };
      }
    }
  }

  if (reads.length !== commitment.reads.length) {
    return {
      ok: false,
      reason: "altered_after_boundary",
      detail: `peer-reasoning read count (${reads.length}) differs from committed ballot (${commitment.reads.length}) after voting boundary`,
      commitmentHash: providedHash,
      expectedHash,
    };
  }

  for (let i = 0; i < commitment.reads.length; i += 1) {
    const committedRead = commitment.reads[i]!;
    const actualRead = reads[i]!;
    const actualSlug = normalizeSlug(actualRead.sellerSlug);
    const actualName = String(actualRead.sellerName ?? "").trim();
    const actualHash = sha256Text(String(actualRead.reasoning ?? "").trim());

    if (
      actualSlug !== committedRead.sellerSlug ||
      actualName !== committedRead.sellerName ||
      actualHash !== committedRead.reasoningHash ||
      (actualRead.pricePaidUnits ?? null) !== (committedRead.pricePaidUnits ?? null) ||
      (committedRead.recordedAtMs !== undefined &&
        actualRead.recordedAtMs !== committedRead.recordedAtMs)
    ) {
      return {
        ok: false,
        reason: "altered_after_boundary",
        detail: `peer-reasoning read at index ${i} ('${actualSlug}') was altered after approved voting boundary`,
        commitmentHash: providedHash,
        expectedHash,
      };
    }
  }

  return {
    ok: true,
    detail: "peer-reasoning commitment verified",
    commitmentHash: expectedHash,
    expectedHash,
  };
}

function payingWalletForPersona(persona: PersonaSpec): PayingWallet | null {
  if (!process.env[personaSecretEnv(persona)]) return null;
  try {
    return payingWalletFor(getCouncilWallet(persona.slug));
  } catch {
    return null;
  }
}

/**
 * Replays a council policy over captured ballots without contacting any model
 * provider. Each fixture pairs a claim with the independent opinions gathered
 * earlier, so quorum and confidence rules can be compared on identical inputs.
 */
export interface CapturedBallot {
  persona: string;
  verdict: "yes" | "no" | "abstain";
  confidence: number;
}

export interface CouncilPolicy {
  name: string;
  quorum: number;
  minConfidence: number;
}

export interface PolicyDecision {
  policy: string;
  decision: "yes" | "no" | "undecided";
  /** Valid eligible votes counted as the denominator (`n`) for this policy. */
  sampleSize: number;
  /** Agreement percentage (0..100) among valid eligible votes, or `null` when ballot is absent. */
  agreementPct: number | null;
  /** Display string pairing agreement percentage with sample size (or absent ballot label). */
  agreementDisplay: string;
}

export interface PeerBallotAgreementSummary {
  status: CouncilAgreementStatus;
  /** Valid eligible votes used as the denominator (`n`). */
  sampleSize: number;
  /** Valid eligible votes agreeing with `verdict` (0 when absent or none match). */
  agreeingVotes: number;
  /** Integer percentage 0..100 when measured, or `null` when ballot is absent. */
  agreementPct: number | null;
  /** Target or leading decisive verdict (`"yes"` | `"no"`), or `null` when absent/tied/non-decisive. */
  verdict: "yes" | "no" | null;
  /** Total ballots inspected before filtering to valid eligible votes. */
  totalAttempts: number;
  /** Ballots excluded from the denominator (invalid, duplicate, ineligible, or below minConfidence). */
  excludedCount: number;
  /** Formatted string pairing agreement percentage with sample size (or absent ballot label). */
  display: string;
}

export interface PeerBallotAgreementOptions {
  /** Optional set of eligible persona slugs (case-insensitive). */
  eligiblePersonas?: readonly string[];
  /** Minimum confidence threshold for a vote to be eligible (defaults to 0). */
  minConfidence?: number;
  /** Optional target verdict (`"yes"` | `"no"`) to measure agreement against. */
  targetVerdict?: "yes" | "no";
}

function isCapturedVerdict(v: unknown): v is CapturedBallot["verdict"] {
  return v === "yes" || v === "no" || v === "abstain";
}

/**
 * Summarize agreement percentage alongside sample size for captured peer
 * ballots, using only valid eligible votes as the denominator.
 *
 * Invalid, duplicate, ineligible, or below-confidence entries are excluded
 * from the denominator. When no valid eligible votes remain (`sampleSize === 0`),
 * `status` is `"absent_ballot"` and `agreementPct` is `null` (displayed as
 * `"No ballot (n=0)"`) rather than `0%`.
 */
export function summarizePeerBallotAgreement(
  ballots: readonly CapturedBallot[],
  opts?: PeerBallotAgreementOptions,
): PeerBallotAgreementSummary {
  const eligibleSet =
    opts?.eligiblePersonas !== undefined
      ? new Set(opts.eligiblePersonas.map((s) => normalizeSlug(s)).filter(Boolean))
      : null;
  const minConfidence =
    typeof opts?.minConfidence === "number" && Number.isFinite(opts.minConfidence)
      ? opts.minConfidence
      : 0;

  const seenPersonas = new Set<string>();
  const validEligible: CapturedBallot[] = [];

  for (const b of ballots) {
    const slug = normalizeSlug(b?.persona);
    if (!slug) continue;
    if (seenPersonas.has(slug)) continue;
    if (eligibleSet !== null && !eligibleSet.has(slug)) continue;
    if (!isCapturedVerdict(b?.verdict)) continue;
    if (typeof b?.confidence !== "number" || !Number.isFinite(b.confidence)) continue;
    if (b.confidence < 0 || b.confidence > 100) continue;
    if (b.confidence < minConfidence) continue;
    seenPersonas.add(slug);
    validEligible.push(b);
  }

  const sampleSize = validEligible.length;
  const totalAttempts = ballots.length;
  const excludedCount = Math.max(0, totalAttempts - sampleSize);

  if (sampleSize === 0) {
    return {
      status: "absent_ballot",
      sampleSize: 0,
      agreeingVotes: 0,
      agreementPct: null,
      verdict: null,
      totalAttempts,
      excludedCount,
      display: "No ballot (n=0)",
    };
  }

  let agreeingVotes = 0;
  let verdict: "yes" | "no" | null = null;

  if (opts?.targetVerdict !== undefined) {
    verdict = opts.targetVerdict;
    agreeingVotes = validEligible.filter((b) => b.verdict === opts.targetVerdict).length;
  } else {
    const yes = validEligible.filter((b) => b.verdict === "yes").length;
    const no = validEligible.filter((b) => b.verdict === "no").length;
    if (yes === 0 && no === 0) {
      agreeingVotes = 0;
      verdict = null;
    } else if (yes > no) {
      agreeingVotes = yes;
      verdict = "yes";
    } else if (no > yes) {
      agreeingVotes = no;
      verdict = "no";
    } else {
      agreeingVotes = yes;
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

export function runPolicyComparison(
  ballots: CapturedBallot[],
  policies: CouncilPolicy[],
  opts?: { eligiblePersonas?: readonly string[] },
): PolicyDecision[] {
  return policies.map((policy) => {
    const summary = summarizePeerBallotAgreement(ballots, {
      eligiblePersonas: opts?.eligiblePersonas,
      minConfidence: policy.minConfidence,
    });
    const eligibleSet =
      opts?.eligiblePersonas !== undefined
        ? new Set(opts.eligiblePersonas.map((s) => normalizeSlug(s)).filter(Boolean))
        : null;
    const seen = new Set<string>();
    const counted = ballots.filter((b) => {
      const slug = normalizeSlug(b?.persona);
      if (!slug || seen.has(slug)) return false;
      if (eligibleSet !== null && !eligibleSet.has(slug)) return false;
      if (!isCapturedVerdict(b?.verdict)) return false;
      if (typeof b?.confidence !== "number" || !Number.isFinite(b.confidence)) return false;
      if (b.confidence < 0 || b.confidence > 100 || b.confidence < policy.minConfidence) return false;
      seen.add(slug);
      return b.verdict !== "abstain";
    });
    if (counted.length < policy.quorum) {
      return {
        policy: policy.name,
        decision: "undecided" as const,
        sampleSize: summary.sampleSize,
        agreementPct: summary.agreementPct,
        agreementDisplay: summary.display,
      };
    }
    const yes = counted.filter((b) => b.verdict === "yes").length;
    const no = counted.length - yes;
    if (yes === no) {
      return {
        policy: policy.name,
        decision: "undecided" as const,
        sampleSize: summary.sampleSize,
        agreementPct: summary.agreementPct,
        agreementDisplay: summary.display,
      };
    }
    return {
      policy: policy.name,
      decision: yes > no ? ("yes" as const) : ("no" as const),
      sampleSize: summary.sampleSize,
      agreementPct: summary.agreementPct,
      agreementDisplay: summary.display,
    };
  });
}

export function changedDecisions(
  baseline: PolicyDecision[],
  candidate: PolicyDecision[],
): PolicyDecision[] {
  const byName = new Map(baseline.map((d) => [d.policy, d.decision]));
  return candidate.filter((d) => byName.get(d.policy) !== d.decision);
}

export function selectPeerSellers(
  buyer: PersonaSpec,
  activePersonas: PersonaSpec[],
  claimId: number,
  count: number,
): PersonaSpec[] {
  const peers = activePersonas.filter((persona) => persona.slug !== buyer.slug);
  if (peers.length <= count) return peers;

  const buyerIndex = activePersonas.findIndex((persona) => persona.slug === buyer.slug);
  const offset = Math.max(0, buyerIndex) + claimId;
  const rotated = [...peers.slice(offset % peers.length), ...peers.slice(0, offset % peers.length)];
  return rotated.slice(0, count);
}

export interface BuyPeerReasoningArgs {
  buyer: PersonaSpec;
  activePersonas: PersonaSpec[];
  claimId: number;
  baseUrl: string;
  readsPerPersona: number;
  capUsdc: number;
  delayMs: number;
  policyRevision?: string;
  /**
   * Overall deliberation deadline for this pass, in ms from the start. A value
   * of 0 or less (the default) disables the bound.
   */
  deadlineMs?: number;
  /** Optional claim revision bound to this peer-reasoning pass. */
  claimRevision?: number | string;
  /** Optional explicit eligible peer seller slugs (defaults to selected sellers). */
  eligibleVoteSet?: readonly string[];
  /** Optional participant identities bound for buyer and eligible sellers. */
  participantIdentities?: readonly BallotParticipantInput[];
  /** Optional approved voting boundary (epoch ms); reads recorded or altered after this are rejected. */
  votingBoundaryMs?: number;
  /** Optional callback receiving the sealed versioned commitment before outcome evaluation. */
  onCommitment?: (commitment: PeerReasoningCommitment) => void;
  /** Optional injected paying wallet (for tests / synthetic fixtures). */
  payer?: PayingWallet | null;
  /** Optional injected fetchWithBudget transport (for tests / fake transports). */
  fetchWithBudgetFn?: typeof fetchWithBudget;
  /** Optional clock override (for deterministic boundary tests). */
  now?: () => number;
  /** Alias of `fetchWithBudgetFn` for fake transports / synthetic fault injection. */
  fetchWithBudgetImpl?: typeof fetchWithBudget;
  /** Injectable sleep function to avoid test latency. */
  sleepFn?: (ms: number) => Promise<void>;
  /** Max timeout in ms per peer read. */
  timeoutMs?: number;
  /** Callback on peer provider outage. */
  onOutage?: (outage: PeerOutageReport) => void;
  /** Detect and reject conflicting peer reasoning (equivocation) within one pass. */
  rejectEquivocation?: boolean;
  /** Statement digest to bind peer reasoning cache entries to. */
  statementDigest?: string;
  /** Claim statement input used to derive statement digest if not explicitly provided. */
  claim?: ClaimStatementInput;
  /** Whether to bypass the local cache check (defaults to false). */
  skipCache?: boolean;
}

export interface PeerOutageReport {
  sellerSlug: string;
  status: "network_error" | "timeout" | "http_error";
  httpStatus?: number;
  message: string;
}

export interface PeerReasoningConflict {
  sellerSlug: string;
  reason: string;
}

export interface PeerReasoningOutcome {
  reads: PeerReasoningRead[];
  outages: PeerOutageReport[];
  conflicts: PeerReasoningConflict[];
  remainingUnits: bigint;
  totalPaidUnits: bigint;
}

interface PeerReasoningPass {
  outcomes: PeerReadOutcome[];
  outages: PeerOutageReport[];
  conflicts: PeerReasoningConflict[];
  remainingUnits: bigint;
  totalPaidUnits: bigint;
}

/** Substantive peer reads only; see `buyPeerReasoningOutcomes` for deadline abstentions. */
export async function buyPeerReasoning(args: BuyPeerReasoningArgs): Promise<PeerReasoningRead[]> {
  return substantivePeerReads(await buyPeerReasoningOutcomes(args));
}

/**
 * Returns the peer reads that completed before the deadline, plus one deadline
 * abstention for every eligible seller still unanswered when the deadline
 * elapsed. Abstentions are never part of the ballot commitment.
 */
export async function buyPeerReasoningOutcomes(
  args: BuyPeerReasoningArgs,
): Promise<PeerReadOutcome[]> {
  return (await runPeerReasoningPass(args)).outcomes;
}

/**
 * Execute paid peer reads with detailed outcome reporting, including partial
 * provider outages and equivocation detection.
 */
export async function buyPeerReasoningDetailed(
  args: BuyPeerReasoningArgs,
): Promise<PeerReasoningOutcome> {
  const pass = await runPeerReasoningPass(args);
  return {
    reads: substantivePeerReads(pass.outcomes),
    outages: pass.outages,
    conflicts: pass.conflicts,
    remainingUnits: pass.remainingUnits,
    totalPaidUnits: pass.totalPaidUnits,
  };
}

async function runPeerReasoningPass(args: BuyPeerReasoningArgs): Promise<PeerReasoningPass> {
  const capUnits = usdcToUnits(args.capUsdc);
  const empty: PeerReasoningPass = {
    outcomes: [],
    outages: [],
    conflicts: [],
    remainingUnits: capUnits,
    totalPaidUnits: 0n,
  };
  if (args.readsPerPersona <= 0) return empty;

  const statementDigest =
    args.statementDigest ?? (args.claim ? claimStatementDigest(args.claim) : undefined);
  // A pass that binds a ballot commitment always buys fresh reads: a cache hit
  // would skip the revision, boundary and participant checks below.
  const bindsCommitment =
    args.onCommitment !== undefined ||
    args.claimRevision !== undefined ||
    args.votingBoundaryMs !== undefined ||
    args.eligibleVoteSet !== undefined ||
    args.participantIdentities !== undefined;
  const cacheable = statementDigest !== undefined && !bindsCommitment;
  if (cacheable && !args.skipCache) {
    const cached = getCachedPeerReasoning(args.claimId, args.buyer.slug, statementDigest);
    if (cached && cached.length > 0) return { ...empty, outcomes: cached };
  }

  const payer = args.payer !== undefined ? args.payer : payingWalletForPersona(args.buyer);
  if (!payer) return empty;

  const policyRevision = args.policyRevision ?? PEER_REASONING_POLICY_REVISION;
  const fetchFn = args.fetchWithBudgetFn ?? args.fetchWithBudgetImpl ?? fetchWithBudget;
  const sleep =
    args.sleepFn ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const outages: PeerOutageReport[] = [];
  const conflicts: PeerReasoningConflict[] = [];
  const seenSellerReasoning = new Map<string, string>();
  let totalPaidUnits = 0n;
  const reportOutage = (outage: PeerOutageReport) => {
    outages.push(outage);
    args.onOutage?.(outage);
  };
  const nowFn = args.now ?? Date.now;
  const buyerSlug = normalizeSlug(args.buyer.slug);
  const expectedRevision =
    args.claimRevision !== undefined ? normalizeRevision(args.claimRevision) : null;
  if (args.claimRevision !== undefined && !expectedRevision) {
    throw new BallotCommitmentError(
      "invalid_claim_revision",
      `invalid claimRevision '${String(args.claimRevision)}'`,
    );
  }
  let remainingUnits = capUnits;
  const sellers = selectPeerSellers(
    args.buyer,
    args.activePersonas,
    args.claimId,
    args.readsPerPersona,
  );
  const eligibleSlugs =
    args.eligibleVoteSet !== undefined
      ? normalizePeerEligibleSet(args.eligibleVoteSet, buyerSlug)
      : sellers.map((s) => normalizeSlug(s.slug));
  const eligibleSet = new Set(eligibleSlugs);

  const boundAddressBySlug = new Map<string, string>();
  if (args.participantIdentities !== undefined) {
    const normalizedParticipants = normalizePeerParticipants(
      args.participantIdentities,
      buyerSlug,
      eligibleSlugs,
    );
    for (const p of normalizedParticipants) {
      if (p.address) boundAddressBySlug.set(p.slug, p.address);
    }
  }

  const reads: PeerReasoningRead[] = [];
  const deadlineMs = args.deadlineMs ?? 0;
  const deadlineAt = deadlineMs > 0 ? nowFn() + deadlineMs : Number.POSITIVE_INFINITY;

  for (const seller of sellers) {
    if (nowFn() >= deadlineAt) break;
    if (remainingUnits <= 0n) break;
    const sellerSlug = normalizeSlug(seller.slug);
    if (!eligibleSet.has(sellerSlug)) continue;
    if (args.votingBoundaryMs !== undefined && nowFn() > args.votingBoundaryMs) {
      break;
    }

    let url =
      `${args.baseUrl.replace(/\/$/, "")}/api/council/reasoning` +
      `?claimId=${encodeURIComponent(String(args.claimId))}` +
      `&persona=${encodeURIComponent(seller.slug)}` +
      (statementDigest ? `&statementDigest=${encodeURIComponent(statementDigest)}` : "");
    if (expectedRevision !== null) {
      url += `&claimRevision=${encodeURIComponent(expectedRevision)}`;
    }

    try {
      // Trace header on the same request as the payment: a peer's paid read and
      // the persona's decision cycle are one trace. Inert to the x402 proof.
      let fetchPromise = fetchFn(url, payer, remainingUnits, {
        method: "GET",
        headers: { accept: "application/json", ...outboundTraceHeaders() },
      });
      if (args.timeoutMs != null && args.timeoutMs > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeoutPromise = new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`peer read timeout after ${args.timeoutMs}ms`)),
            args.timeoutMs,
          );
        });
        fetchPromise = Promise.race([fetchPromise, timeoutPromise]).finally(() => {
          clearTimeout(timer);
        });
      }
      const result = await fetchPromise;
      if (!result.response.ok) {
        const status = result.response.status;
        reportOutage({
          sellerSlug: seller.slug,
          status: "http_error",
          httpStatus: status,
          message: `peer reasoning endpoint HTTP ${status}`,
        });
        continue;
      }

      const body = (await result.response.json()) as ReasoningResponse;
      const reasoning = String(body.reasoning ?? "").trim();
      if (!reasoning) continue;

      // Reject responses claiming a different persona slug or ineligible seller identity.
      const reportedSlug =
        body.persona?.slug !== undefined ? normalizeSlug(body.persona.slug) : sellerSlug;
      if (!reportedSlug || reportedSlug !== sellerSlug || !eligibleSet.has(reportedSlug)) {
        continue;
      }

      const expectedAddress = boundAddressBySlug.get(sellerSlug);
      if (
        expectedAddress &&
        typeof body.paidTo === "string" &&
        body.paidTo.trim() !== expectedAddress
      ) {
        continue;
      }

      // Reject responses for a different claimId or mismatched claimRevision.
      if (body.claimId !== undefined && Number(body.claimId) !== args.claimId) {
        continue;
      }
      if (expectedRevision !== null && body.claimRevision !== undefined) {
        const reportedRevision = normalizeRevision(body.claimRevision);
        if (!reportedRevision || reportedRevision !== expectedRevision) {
          continue;
        }
      }

      // Reject reads recorded or altered after the approved voting boundary.
      if (args.votingBoundaryMs !== undefined) {
        if (
          body.alteredAtMs !== undefined &&
          (!Number.isFinite(body.alteredAtMs) || body.alteredAtMs > args.votingBoundaryMs)
        ) {
          continue;
        }
        if (
          body.recordedAtMs !== undefined &&
          (!Number.isFinite(body.recordedAtMs) || body.recordedAtMs > args.votingBoundaryMs)
        ) {
          continue;
        }
        if (nowFn() > args.votingBoundaryMs) {
          continue;
        }
      }

      if (args.rejectEquivocation) {
        const prior = seenSellerReasoning.get(sellerSlug);
        if (prior !== undefined && prior !== reasoning) {
          conflicts.push({
            sellerSlug,
            reason: `conflicting reasoning detected for seller '${sellerSlug}'`,
          });
          continue;
        }
      }
      seenSellerReasoning.set(sellerSlug, reasoning);

      const readEntry: PeerReasoningRead = {
        sellerSlug,
        sellerName: body.persona?.name ?? seller.displayName,
        reasoning: reasoning.slice(0, 360),
        pricePaidUnits: result.payment?.priceUnits?.toString() ?? null,
        policyRevision,
        ...(expectedRevision !== null
          ? { claimRevision: expectedRevision }
          : body.claimRevision !== undefined
            ? { claimRevision: String(body.claimRevision).trim() }
            : {}),
        ...(body.recordedAtMs !== undefined ? { recordedAtMs: body.recordedAtMs } : {}),
        ...(body.alteredAtMs !== undefined ? { alteredAtMs: body.alteredAtMs } : {}),
      };

      reads.push(readEntry);

      if (result.payment) {
        remainingUnits -= result.payment.priceUnits;
        totalPaidUnits += result.payment.priceUnits;
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      reportOutage({
        sellerSlug: seller.slug,
        status: /timeout|timed out/i.test(message) ? "timeout" : "network_error",
        message,
      });
      console.warn(`[council:${args.buyer.slug}] peer read failed from ${seller.slug}:`, message);
    }

    if (args.delayMs > 0) {
      await sleep(args.delayMs);
    }
  }

  const shouldCommit = bindsCommitment;

  if (shouldCommit && eligibleSlugs.length > 0) {
    const commitment = createPeerReasoningCommitment({
      claimId: args.claimId,
      claimRevision: expectedRevision ?? 1,
      buyerSlug,
      eligibleVoteSet: eligibleSlugs,
      participantIdentities: args.participantIdentities,
      votingBoundaryMs: args.votingBoundaryMs ?? null,
      reads,
    });
    const verification = verifyPeerReasoningCommitment(commitment, reads, {
      claimId: args.claimId,
      claimRevision: expectedRevision ?? 1,
      buyerSlug,
      eligibleVoteSet: eligibleSlugs,
      participantIdentities: args.participantIdentities,
      votingBoundaryMs: args.votingBoundaryMs ?? null,
    });
    if (!verification.ok) {
      throw new BallotCommitmentError(
        verification.reason ?? "ballot_altered",
        verification.detail,
      );
    }
    args.onCommitment?.(commitment);
  }

  const pass = (outcomes: PeerReadOutcome[]): PeerReasoningPass => ({
    outcomes,
    outages,
    conflicts,
    remainingUnits,
    totalPaidUnits,
  });
  if (cacheable && reads.length > 0) {
    setCachedPeerReasoning(args.claimId, args.buyer.slug, reads, statementDigest);
  }
  if (nowFn() < deadlineAt) return pass(reads);
  const answered = new Set(reads.map((r) => r.sellerSlug));
  const abstentions: PeerDeadlineAbstention[] = sellers
    .map((seller) => normalizeSlug(seller.slug))
    .filter((slug) => eligibleSet.has(slug) && !answered.has(slug))
    .map((slug) => ({ kind: "deadline_abstention", sellerSlug: slug, reason: "deadline_exceeded" }));
  return pass([...reads, ...abstentions]);
}

export interface SyntheticPeerScenario {
  sellerSlug: string;
  sellerName?: string;
  reasoning?: string;
  status?: "ok" | "timeout" | "503" | "500" | "network_error";
  pricePaidUnits?: string;
}

/**
 * Simulate synthetic peer reasoning reads with fake transport to cover partial
 * provider outages and delayed/equivocating peers without live LLM calls.
 */
export async function simulatePeerReasoningScenario(args: {
  buyer: PersonaSpec;
  activePersonas: PersonaSpec[];
  claimId: number;
  scenarios: Record<string, SyntheticPeerScenario>;
  readsPerPersona?: number;
  capUsdc?: number;
  rejectEquivocation?: boolean;
  statementDigest?: string;
  claim?: ClaimStatementInput;
  skipCache?: boolean;
}): Promise<PeerReasoningOutcome> {
  const fakePayer: PayingWallet = {
    address: "GBMGZBFKUNOS7JWPRPF5IMZR27DCR6BEP6SQVFV2I354UPY35FZTIR2Y",
    newClient: () => ({} as any),
  };

  const fakeFetchWithBudget: typeof fetchWithBudget = async (url) => {
    const urlObj = new URL(url);
    const personaSlug = urlObj.searchParams.get("persona") ?? "";
    const scenario = args.scenarios[personaSlug];

    if (!scenario || scenario.status === "network_error") {
      throw new Error(`Connection reset by peer: ${personaSlug}`);
    }
    if (scenario.status === "timeout") {
      throw new Error(`Timeout waiting for provider: ${personaSlug}`);
    }
    if (scenario.status === "503" || scenario.status === "500") {
      const code = scenario.status === "503" ? 503 : 500;
      return {
        response: new Response("Provider unavailable", { status: code }),
        payment: null,
      };
    }

    const priceUnits = BigInt(scenario.pricePaidUnits ?? "10000");
    const body = {
      reasoning: scenario.reasoning ?? `Synthetic reasoning from ${personaSlug}`,
      persona: {
        slug: scenario.sellerSlug,
        name: scenario.sellerName ?? scenario.sellerSlug,
      },
    };

    return {
      response: new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
      payment: {
        priceUnits,
        txHash: "fake_tx_hash",
      },
    };
  };

  return buyPeerReasoningDetailed({
    buyer: args.buyer,
    activePersonas: args.activePersonas,
    claimId: args.claimId,
    baseUrl: "http://localhost:3000",
    readsPerPersona: args.readsPerPersona ?? 3,
    capUsdc: args.capUsdc ?? 0.05,
    delayMs: 0,
    payer: fakePayer,
    fetchWithBudgetImpl: fakeFetchWithBudget,
    rejectEquivocation: args.rejectEquivocation,
    statementDigest: args.statementDigest,
    claim: args.claim,
    skipCache: args.skipCache,
  });
}

/**
 * Deterministically compute peer reasoning dependencies across the active roster.
 *
 * For each buyer persona, lists the seller personas it buys reasoning from.
 * Pure: uses `selectPeerSellers` so operator reporting and runtime execution stay identical.
 */
export function getPeerReasoningGroupings(
  personas: readonly PersonaSpec[],
  readsPerPersona: number = Number(process.env.COUNCIL_PEER_READS_PER_PERSONA ?? 2),
  claimId: number = 1,
): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  if (readsPerPersona <= 0 || personas.length <= 1) {
    for (const p of personas) result[p.slug] = [];
    return result;
  }
  const personaList = [...personas];
  for (const buyer of personaList) {
    const sellers = selectPeerSellers(buyer, personaList, claimId, readsPerPersona);
    result[buyer.slug] = sellers.map((s) => s.slug);
  }
  return result;
}

/**
 * Summary of peer reasoning correlation mechanism and affected personas.
 */
export function describePeerReasoningCorrelation(
  peerReadsEnabled: boolean = process.env.COUNCIL_PEER_READS === "1",
  groupings?: Record<string, string[]>,
): {
  peerReadsEnabled: boolean;
  correlationMechanism: string;
  affectedPersonas: string[];
} {
  const map = groupings ?? {};
  const affected = peerReadsEnabled
    ? Object.keys(map).filter((k) => (map[k]?.length ?? 0) > 0)
    : [];
  return {
    peerReadsEnabled,
    correlationMechanism: peerReadsEnabled
      ? "HTTP 402 peer reasoning buys create information cascade dependencies between buyer and seller personas"
      : "Peer reasoning reads disabled; personas evaluate without direct peer-to-peer reasoning transfer",
    affectedPersonas: affected,
  };
}
