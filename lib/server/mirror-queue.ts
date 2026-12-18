/**
 * What a basket subscriber has not mirrored yet.
 *
 * Following a basket records an intent; it cannot move money on its own. Soroban
 * has no `msg.sender` for a top-level call, so the staking account is an explicit
 * argument that must itself authorise -- `challenge_claim(challenger, …)` cannot
 * execute without that account's signature, and Mimir holds no key for the
 * subscriber. Delegated signing would need an owner-granted USDC allowance
 * (`lib/agents/spend-permissions.ts`), which a plain basket follower has not given.
 *
 * So the honest middle is this: compute what the subscriber WOULD have mirrored,
 * show it, and let them sign it themselves in one click. No custody, no waiting on
 * infrastructure that is not configured, and the queue is exactly the input the
 * delegated executor will consume once it exists.
 *
 * Positions already taken are excluded, so a mirror is never offered twice and
 * re-following does not duplicate anything.
 *
 * Each pending mirror preview is bound to a versioned basket composition snapshot
 * and its canonical SHA-256 digest (`compositionVersion`, `compositionDigest`).
 * When a basket's member identities or weights change materially from the snapshot
 * the follower reviewed, pending mirror previews for that basket are invalidated
 * until the follower reviews the updated composition.
 */

import "server-only";

import { getChallengersByClaimId, getClaimsByFilter, listBasketSubscriptions } from "@/lib/db";
import { computeMirrorAmountAtomic, formatMirrorAtomicUsdc, toUsdcAtomic } from "@/lib/baskets";
import {
  type BasketPolicy,
  DEFAULT_BASKET_POLICY,
  type FollowerMirrorPreview,
  type FollowerPosition,
  previewFollowerMirrorExposure,
} from "@/lib/baskets";
import {
  basketCompositionDigest,
  compareBasketCompositions,
  createBasketCompositionSnapshot,
  DEFAULT_MATERIAL_COMPOSITION_DRIFT_BPS,
  verifyBasketCompositionSnapshot,
  type BasketCompositionDiff,
  type BasketCompositionMember,
  type BasketCompositionSnapshot,
} from "@/lib/baskets";
import { isHash32Hex } from "@/lib/content-hash";
import { allBasketDefinitions } from "./basket-directory";
import { listDirectoryAgents } from "./agent-directory";
import { parseAddressParam } from "./api-validation";

export interface PendingMirror {
  basketId: string;
  basketName: string;
  claimId: number;
  question: string;
  /** The member whose position is being copied. */
  agentId: string;
  agentName: string;
  /** What that member staked, in exact 7-decimal atomic USDC units (base-10 integer string). */
  memberStakeAtomic: string;
  /** What the subscriber would stake: per-market cap scaled by weight, in exact 7-decimal atomic USDC units. */
  mirrorAmountAtomic: string;
  weightBps: number;
  deadline: number;
  category: string;
  mode: string;
  /** Per-market budget left after this mirror, in exact 7-decimal atomic USDC units. */
  remainingBudgetAtomic: string;
  requiresUserSignature: true;
  delegatedAuthority: false;
  /** Version of the basket composition snapshot this preview was built from. */
  compositionVersion: number;
  /** Canonical SHA-256 digest binding the basket's member identities and weights. */
  compositionDigest: string;
}

export interface MirrorQueueBasketDefinition {
  id: string;
  name: string;
  members: Array<{ agentId: string; weightBps: number }>;
  /** Monotonic composition version; defaults to 1 when omitted. */
  version?: number;
  createdAt?: number;
  /** Optional pre-built composition snapshot to verify against live members. */
  compositionSnapshot?: BasketCompositionSnapshot;
}

export interface BasketCompositionReviewPin {
  basketId?: string;
  version?: number;
  compositionDigest: string;
  members?: readonly BasketCompositionMember[];
  materialDriftBps?: number;
}

export type ReviewedBasketComposition =
  | BasketCompositionSnapshot
  | BasketCompositionReviewPin
  | string;

export type MirrorInvalidationReason =
  | "basket_not_found"
  | "invalid_basket_composition"
  | "invalid_reviewed_snapshot"
  | "version_regression"
  | "composition_digest_mismatch"
  | "members_changed"
  | "member_removed"
  | "weights_changed_materially";

export interface InvalidatedBasketComposition {
  basketId: string;
  reason: MirrorInvalidationReason;
  reviewedVersion?: number;
  currentVersion?: number;
  reviewedDigest?: string;
  currentDigest?: string;
  diff?: BasketCompositionDiff;
}

export interface InvalidatedMirrorPreview {
  mirror: PendingMirror;
  reason: MirrorInvalidationReason;
  currentVersion?: number;
  currentDigest?: string;
  diff?: BasketCompositionDiff;
}

export interface ValidateMirrorPreviewsResult {
  valid: PendingMirror[];
  invalidated: InvalidatedMirrorPreview[];
}

export interface MirrorQueueOptions {
  /**
   * Per-basket composition snapshots or digest pins the follower has reviewed.
   * When a basket's live composition changes materially from the reviewed snapshot,
   * pending mirror previews for that basket are invalidated.
   */
  reviewedCompositions?: Record<string, ReviewedBasketComposition>;
  /**
   * Weight-change threshold in basis points considered material when member
   * identities are unchanged. Defaults to DEFAULT_MATERIAL_COMPOSITION_DRIFT_BPS (1 bps).
   */
  materialDriftBps?: number;
}

export interface MirrorReviewQueueResult {
  mirrors: PendingMirror[];
  snapshots: Record<string, BasketCompositionSnapshot>;
  invalidated: InvalidatedBasketComposition[];
}

/** The data sources the queue is built from, injectable for testing. */

/** The data sources the queue is built from, injectable for testing. */
export interface MirrorQueueDependencies {
  listSubscriptions: (wallet: string) => Promise<string[]>;
  listDefinitions: () => Promise<MirrorQueueBasketDefinition[]>;
  listAgents: () => Promise<Array<{ id: string; displayName: string; address: string }>>;
  listOpenClaims: () => Promise<Array<{
    id: number;
    question?: string | null;
    deadline: number;
    creator?: string | null;
    category?: string | null;
    market_type?: string | null;
  }>>;
  listChallengers: (claimId: number) => Promise<Array<{ address: string; stake: number; stakeAtomic?: string | bigint }>>;
  /**
   * Recently resolved claims, used to explain why a suggestion disappeared
   * (`closed_market`). Optional so existing callers and fixtures keep working.
   */
  listClosedClaims?: () => Promise<Array<{ id: number; question?: string | null; deadline: number; creator?: string | null }>>;
  listFollowerPositions?: (wallet: string) => Promise<FollowerPosition[]>;
  listReviewedCompositions?: (wallet: string) => Promise<Record<string, ReviewedBasketComposition>>;
  materialDriftBps?: number;
}

const defaultDependencies: MirrorQueueDependencies = {
  listSubscriptions: (wallet) => listBasketSubscriptions(wallet),
  listDefinitions: () => allBasketDefinitions(),
  listAgents: () => listDirectoryAgents(),
  listOpenClaims: () =>
    getClaimsByFilter({ states: ["open", "active"], orderBy: "deadline_asc", limit: 50 }),
  listChallengers: (claimId) => getChallengersByClaimId(claimId),
  listClosedClaims: () =>
    getClaimsByFilter({ states: ["resolved", "settled"], orderBy: "deadline_desc", limit: 50 }),
};

function resolveLiveSnapshot(
  definition: MirrorQueueBasketDefinition,
  capturedAtMs: number,
): BasketCompositionSnapshot | null {
  let snapshot: BasketCompositionSnapshot;
  try {
    snapshot = createBasketCompositionSnapshot({
      basketId: definition.id,
      members: definition.members,
      version: definition.version ?? definition.compositionSnapshot?.version ?? 1,
      capturedAt:
        definition.createdAt ??
        definition.compositionSnapshot?.capturedAt ??
        capturedAtMs,
      previousDigest: definition.compositionSnapshot?.previousDigest ?? null,
      requireFullAllocation: false,
    });
  } catch {
    return null;
  }

  if (definition.compositionSnapshot) {
    const verdict = verifyBasketCompositionSnapshot(definition.compositionSnapshot, {
      requireFullAllocation: false,
    });
    if (
      !verdict.ok ||
      definition.compositionSnapshot.basketId !== snapshot.basketId ||
      definition.compositionSnapshot.version !== snapshot.version ||
      definition.compositionSnapshot.compositionDigest !== snapshot.compositionDigest
    ) {
      return null;
    }
  }

  return snapshot;
}

function evaluateReviewedComposition(
  basketId: string,
  reviewed: ReviewedBasketComposition,
  liveSnapshot: BasketCompositionSnapshot,
  defaultMaterialDriftBps: number,
): InvalidatedBasketComposition | null {
  if (typeof reviewed === "string") {
    const reviewedDigest = reviewed.trim();
    if (!isHash32Hex(reviewedDigest)) {
      return {
        basketId,
        reason: "invalid_reviewed_snapshot",
        currentVersion: liveSnapshot.version,
        currentDigest: liveSnapshot.compositionDigest,
      };
    }
    if (reviewedDigest.toLowerCase() !== liveSnapshot.compositionDigest) {
      return {
        basketId,
        reason: "composition_digest_mismatch",
        reviewedDigest: reviewedDigest.toLowerCase(),
        currentVersion: liveSnapshot.version,
        currentDigest: liveSnapshot.compositionDigest,
      };
    }
    return null;
  }

  if (!reviewed || typeof reviewed !== "object") {
    return {
      basketId,
      reason: "invalid_reviewed_snapshot",
      currentVersion: liveSnapshot.version,
      currentDigest: liveSnapshot.compositionDigest,
    };
  }

  if (
    reviewed.basketId !== undefined &&
    reviewed.basketId.trim() !== "" &&
    reviewed.basketId.trim() !== basketId
  ) {
    return {
      basketId,
      reason: "invalid_reviewed_snapshot",
      currentVersion: liveSnapshot.version,
      currentDigest: liveSnapshot.compositionDigest,
    };
  }

  const rawDigest =
    typeof reviewed.compositionDigest === "string"
      ? reviewed.compositionDigest.trim()
      : "";
  if (!isHash32Hex(rawDigest)) {
    return {
      basketId,
      reason: "invalid_reviewed_snapshot",
      currentVersion: liveSnapshot.version,
      currentDigest: liveSnapshot.compositionDigest,
    };
  }
  const reviewedDigest = rawDigest.toLowerCase();

  if (reviewed.version !== undefined) {
    if (!Number.isSafeInteger(reviewed.version) || reviewed.version < 1) {
      return {
        basketId,
        reason: "invalid_reviewed_snapshot",
        reviewedDigest,
        currentVersion: liveSnapshot.version,
        currentDigest: liveSnapshot.compositionDigest,
      };
    }
    if (liveSnapshot.version < reviewed.version) {
      return {
        basketId,
        reason: "version_regression",
        reviewedVersion: reviewed.version,
        currentVersion: liveSnapshot.version,
        reviewedDigest,
        currentDigest: liveSnapshot.compositionDigest,
      };
    }
  }

  const thresholdBps =
    ("materialDriftBps" in reviewed && reviewed.materialDriftBps !== undefined
      ? reviewed.materialDriftBps
      : undefined) ?? defaultMaterialDriftBps;

  if (
    !Number.isInteger(thresholdBps) ||
    thresholdBps < 1 ||
    thresholdBps > 10_000
  ) {
    return {
      basketId,
      reason: "invalid_reviewed_snapshot",
      reviewedVersion: reviewed.version,
      currentVersion: liveSnapshot.version,
      reviewedDigest,
      currentDigest: liveSnapshot.compositionDigest,
    };
  }

  if (reviewed.members !== undefined) {
    let computedReviewedDigest: string;
    try {
      computedReviewedDigest = basketCompositionDigest(reviewed.members);
    } catch {
      return {
        basketId,
        reason: "invalid_reviewed_snapshot",
        reviewedVersion: reviewed.version,
        currentVersion: liveSnapshot.version,
        reviewedDigest,
        currentDigest: liveSnapshot.compositionDigest,
      };
    }

    if (computedReviewedDigest !== reviewedDigest) {
      return {
        basketId,
        reason: "invalid_reviewed_snapshot",
        reviewedVersion: reviewed.version,
        currentVersion: liveSnapshot.version,
        reviewedDigest,
        currentDigest: liveSnapshot.compositionDigest,
      };
    }

    const diff = compareBasketCompositions(reviewed.members, liveSnapshot.members, {
      materialDriftBps: thresholdBps,
    });
    if (diff.materialChange) {
      return {
        basketId,
        reason:
          diff.reason === "members_changed"
            ? "members_changed"
            : "weights_changed_materially",
        reviewedVersion: reviewed.version,
        currentVersion: liveSnapshot.version,
        reviewedDigest,
        currentDigest: liveSnapshot.compositionDigest,
        diff,
      };
    }

    return null;
  }

  if (reviewedDigest !== liveSnapshot.compositionDigest) {
    return {
      basketId,
      reason: "composition_digest_mismatch",
      reviewedVersion: reviewed.version,
      currentVersion: liveSnapshot.version,
      reviewedDigest,
      currentDigest: liveSnapshot.compositionDigest,
    };
  }

  return null;
}

/**
 * Why a mirror suggestion is no longer actionable.
 *
 * - `closed_market`     — the claim resolved, or its deadline is too close to stake.
 * - `already_mirrored`  — the subscriber already holds a position on the claim.
 * - `stale_composition` — the basket member behind the signal is no longer in
 *                         the agent directory.
 */
export type MirrorIneligibilityReason = "closed_market" | "already_mirrored" | "stale_composition";

/** A suggestion that is no longer actionable, kept so the UI can say why. */
export interface IneligibleMirror {
  reason: MirrorIneligibilityReason;
  basketId: string;
  basketName: string;
  claimId: number;
  question: string;
  /** The member whose original position this was. Absent for stale_composition. */
  agentId?: string;
  agentName?: string;
  /** The member's original stake in atomic USDC (7 decimals), when known. */
  memberStakeAtomic?: string;
  deadline: number;
}

export interface MirrorEligibilityResult {
  /** Suggestions the subscriber can still act on, sorted by deadline ascending. */
  pending: PendingMirror[];
  /** Suggestions that are no longer actionable, with an explicit reason. */
  ineligible: IneligibleMirror[];
}

export type MirrorQueueSource =
  | "subscriptions"
  | "definitions"
  | "agents"
  | "open_claims"
  | "challengers";

export type MirrorQueueStatus =
  | "invalid_subscriber"
  | "no_subscriptions"
  | "complete"
  | "incomplete";

export interface MirrorQueueSourceFailure {
  source: MirrorQueueSource;
  /** Present when a per-claim challenger lookup failed. */
  claimId?: number;
  /** Bounded, single-line error message. */
  message: string;
}

export interface MirrorQueueFailureSummary {
  /** Total number of source failures encountered (may exceed failures.length). */
  totalFailures: number;
  /** Distinct unavailable sources in deterministic order. */
  unavailableSources: MirrorQueueSource[];
  /** Bounded list of failure details (capped at MAX_MIRROR_QUEUE_FAILURES). */
  failures: MirrorQueueSourceFailure[];
  /** True when additional failures were omitted to keep the summary bounded. */
  truncated: boolean;
  /** Short actionable summary suitable for API responses, UI, and logs. */
  summary: string;
}

export interface MirrorQueueResult {
  status: MirrorQueueStatus;
  /** True when all required sources succeeded. */
  complete: boolean;
  mirrors: PendingMirror[];
  /** Suggestions that are no longer actionable, with an explicit reason. */
  ineligible: IneligibleMirror[];
  /** Basket IDs the subscriber follows (empty when unavailable or none). */
  following: string[];
  /** Bounded failure summary when status === "incomplete"; null otherwise. */
  failureSummary: MirrorQueueFailureSummary | null;
  /** Live composition snapshots for baskets whose mirrors were offered. */
  snapshots: Record<string, BasketCompositionSnapshot>;
  /** Baskets whose composition changed materially since the follower reviewed it. */
  invalidated: InvalidatedBasketComposition[];
}

export const MAX_MIRROR_QUEUE_FAILURES = 10;
export const MAX_MIRROR_QUEUE_FAILURE_MESSAGE_LENGTH = 160;

const SOURCE_ORDER: readonly MirrorQueueSource[] = [
  "subscriptions",
  "definitions",
  "agents",
  "open_claims",
  "challengers",
];

function formatSourceError(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  const normalized = raw.replace(/\s+/g, " ").trim();
  if (!normalized) return "Source unavailable";
  if (normalized.length <= MAX_MIRROR_QUEUE_FAILURE_MESSAGE_LENGTH) {
    return normalized;
  }
  return `${normalized.slice(0, MAX_MIRROR_QUEUE_FAILURE_MESSAGE_LENGTH - 1)}…`;
}

function buildFailureSummary(
  recordedFailures: MirrorQueueSourceFailure[],
  failedSources: Set<MirrorQueueSource>,
  totalFailures: number,
): MirrorQueueFailureSummary {
  const unavailableSources = SOURCE_ORDER.filter((source) => failedSources.has(source));
  const truncated = totalFailures > recordedFailures.length;
  const sourceList = unavailableSources.join(", ");
  const countDetail = truncated
    ? `${totalFailures} failures recorded (showing first ${recordedFailures.length})`
    : `${totalFailures} failure${totalFailures === 1 ? "" : "s"} recorded`;
  const summary = `Mirror queue incomplete: unavailable ${sourceList} (${countDetail}).`;

  return {
    totalFailures,
    unavailableSources,
    failures: recordedFailures,
    truncated,
    summary,
  };
}

function stakeAtomicOf(position: { stake: number; stakeAtomic?: string | bigint }): string | undefined {
  try {
    return position.stakeAtomic !== undefined
      ? toUsdcAtomic(typeof position.stakeAtomic === "bigint" ? position.stakeAtomic : BigInt(position.stakeAtomic)).toString()
      : toUsdcAtomic(position.stake).toString();
  } catch {
    return undefined;
  }
}

/**
 * Mirrors still open to a subscriber.
 *
 * Weighted, not flat: a member at 10% of a basket should pull 10% of the
 * subscriber's per-market budget, or following a basket would just be following
 * whichever member happened to act first.
 *
 * When the follower has a pinned/reviewed composition snapshot for a basket and
 * the basket's composition has since changed materially, previews for that basket
 * are invalidated and excluded from the returned list.
 *
 * Kept for callers that only need the mirror array; use `pendingMirrorQueueFor`
 * when you need to distinguish empty results from unavailable sources.
 */
export async function pendingMirrorsFor(
  subscriber: string,
  perMarketUsdc: Record<string, number> = {},
  dependencies: MirrorQueueDependencies = defaultDependencies,
  options: MirrorQueueOptions = {},
): Promise<PendingMirror[]> {
  return (await pendingMirrorQueueFor(subscriber, perMarketUsdc, dependencies, options)).mirrors;
}

/**
 * Compute pending mirror previews alongside versioned composition snapshots and
 * any baskets invalidated due to material composition changes since follower review.
 */
export async function reviewPendingMirrorsFor(
  subscriber: string,
  perMarketUsdc: Record<string, number> = {},
  dependencies: MirrorQueueDependencies = defaultDependencies,
  options: MirrorQueueOptions = {},
): Promise<MirrorReviewQueueResult> {
  const result = await pendingMirrorQueueFor(subscriber, perMarketUsdc, dependencies, options);
  return { mirrors: result.mirrors, snapshots: result.snapshots, invalidated: result.invalidated };
}

/**
 * Pending mirrors plus suggestions that are no longer actionable, each with an
 * explicit reason, so a suggestion never silently disappears.
 */
export async function classifyMirrorsFor(
  subscriber: string,
  perMarketUsdc: Record<string, number> = {},
  dependencies: MirrorQueueDependencies = defaultDependencies,
  options: MirrorQueueOptions = {},
): Promise<MirrorEligibilityResult> {
  const result = await pendingMirrorQueueFor(subscriber, perMarketUsdc, dependencies, options);
  return { pending: result.mirrors, ineligible: result.ineligible };
}

/**
 * Resolve pending mirrors and ineligible suggestions along with completeness
 * metadata and a bounded failure summary when a backing source is unavailable.
 *
 * Callers can distinguish:
 *  - `status === "invalid_subscriber"` — address failed StrKey validation
 *  - `status === "no_subscriptions"`   — subscriber follows no baskets
 *  - `status === "complete"`           — all sources succeeded (empty `mirrors`
 *                                        means genuinely no eligible opportunities)
 *  - `status === "incomplete"`         — one or more sources failed; `mirrors`
 *                                        contains any partial results and
 *                                        `failureSummary` explains what failed
 */
export async function pendingMirrorQueueFor(
  subscriber: string,
  perMarketUsdc: Record<string, number> = {},
  dependencies: MirrorQueueDependencies = defaultDependencies,
  options: MirrorQueueOptions = {},
): Promise<MirrorQueueResult> {
  // Strkey check, and the address is then used verbatim throughout. The EVM regex
  // this replaced rejected every Stellar address, so the mirror queue was empty
  // for every real user; the `toLowerCase()` beside it would then have failed to
  // match any stored strkey even if the guard had let one through.
  const wallet = parseAddressParam(subscriber);
  if (!wallet) {
    return {
      status: "invalid_subscriber",
      complete: true,
      mirrors: [],
      ineligible: [],
      following: [],
      failureSummary: null,
      snapshots: {},
      invalidated: [],
    };
  }

  const recordedFailures: MirrorQueueSourceFailure[] = [];
  const failedSources = new Set<MirrorQueueSource>();
  let totalFailures = 0;

  const recordFailure = (source: MirrorQueueSource, error: unknown, claimId?: number) => {
    totalFailures += 1;
    failedSources.add(source);
    if (recordedFailures.length < MAX_MIRROR_QUEUE_FAILURES) {
      const entry: MirrorQueueSourceFailure = {
        source,
        message: formatSourceError(error),
      };
      if (claimId !== undefined) entry.claimId = claimId;
      recordedFailures.push(entry);
    }
  };

  let subscribed: string[];
  try {
    subscribed = await dependencies.listSubscriptions(wallet);
  } catch (error) {
    recordFailure("subscriptions", error);
    return {
      status: "incomplete",
      complete: false,
      mirrors: [],
      ineligible: [],
      following: [],
      failureSummary: buildFailureSummary(recordedFailures, failedSources, totalFailures),
      snapshots: {},
      invalidated: [],
    };
  }

  if (subscribed.length === 0) {
    return {
      status: "no_subscriptions",
      complete: true,
      mirrors: [],
      ineligible: [],
      following: [],
      failureSummary: null,
      snapshots: {},
      invalidated: [],
    };
  }

  const [definitionsResult, directoryResult, openClaimsResult] = await Promise.allSettled([
    dependencies.listDefinitions(),
    dependencies.listAgents(),
    dependencies.listOpenClaims(),
  ]);
  // Closed claims only explain vanished suggestions; their absence never hides a pending mirror.
  const closedClaims = await (dependencies.listClosedClaims?.() ?? Promise.resolve([])).catch(() => []);

  const definitions =
    definitionsResult.status === "fulfilled"
      ? definitionsResult.value
      : (recordFailure("definitions", definitionsResult.reason), []);
  const directory =
    directoryResult.status === "fulfilled"
      ? directoryResult.value
      : (recordFailure("agents", directoryResult.reason), []);
  const openClaims =
    openClaimsResult.status === "fulfilled"
      ? openClaimsResult.value
      : (recordFailure("open_claims", openClaimsResult.reason), []);

  // A failed review lookup leaves no pin, so mirrors are offered against the live
  // composition, which is exactly what each preview's digest then binds.
  const depReviewed = dependencies.listReviewedCompositions
    ? await dependencies.listReviewedCompositions(wallet).catch(() => ({}))
    : {};
  const reviewedCompositions: Record<string, ReviewedBasketComposition> = {
    ...depReviewed,
    ...(options.reviewedCompositions ?? {}),
  };
  const materialDriftBps =
    options.materialDriftBps ?? dependencies.materialDriftBps ?? DEFAULT_MATERIAL_COMPOSITION_DRIFT_BPS;

  const agentById = new Map(directory.map((agent) => [agent.id, agent]));
  const nowMs = Date.now();
  const nowSeconds = Math.floor(nowMs / 1000);

  const pending: PendingMirror[] = [];
  const seenClaims = new Set<number>();
  const ineligible: IneligibleMirror[] = [];
  const snapshots: Record<string, BasketCompositionSnapshot> = {};
  const invalidated: InvalidatedBasketComposition[] = [];
  // Cache challenger lookups per claim so shared claims across multiple baskets
  // are queried once and failures are not double-counted.
  const challengersByClaim = new Map<
    number,
    { ok: true; challengers: Array<{ address: string; stake: number; stakeAtomic?: string | bigint }> } | { ok: false }
  >();
  // One ineligible entry per (basket, claim).
  const classified = new Set<string>();

  for (const basketId of subscribed) {
    const definition = definitions.find((candidate) => candidate.id === basketId);
    if (!definition) continue;

    const liveSnapshot = resolveLiveSnapshot(definition, nowMs);
    if (!liveSnapshot) {
      invalidated.push({ basketId, reason: "invalid_basket_composition" });
      continue;
    }
    const reviewed = reviewedCompositions[basketId];
    if (reviewed !== undefined) {
      const invalidation = evaluateReviewedComposition(basketId, reviewed, liveSnapshot, materialDriftBps);
      if (invalidation) {
        invalidated.push(invalidation);
        continue;
      }
    }
    snapshots[basketId] = liveSnapshot;
    const budget = perMarketUsdc[basketId] ?? 2;

    const markIneligible = (
      reason: MirrorIneligibilityReason,
      claim: { id: number; question?: string | null; deadline: number },
      challengers: ReadonlyArray<{ address: string; stake: number; stakeAtomic?: string | bigint }>,
    ): void => {
      const key = `${basketId}:${claim.id}`;
      if (classified.has(key)) return;
      const base = {
        reason,
        basketId,
        basketName: definition.name,
        claimId: claim.id,
        question: claim.question ?? `Claim #${claim.id}`,
        deadline: claim.deadline,
      };
      if (reason === "stale_composition") {
        classified.add(key);
        ineligible.push(base);
        return;
      }
      for (const member of definition.members) {
        const agent = agentById.get(member.agentId);
        const position = agent ? challengers.find((c) => c.address === agent.address) : undefined;
        if (!agent || !position) continue;
        classified.add(key);
        ineligible.push({ ...base, agentId: agent.id, agentName: agent.displayName, memberStakeAtomic: stakeAtomicOf(position) });
        return;
      }
    };

    for (const claim of closedClaims) {
      if (claim.creator === wallet) continue;
      const challengers = await dependencies.listChallengers(claim.id).catch(() => []);
      markIneligible("closed_market", claim, challengers);
    }

    for (const claim of openClaims) {
      if (seenClaims.has(claim.id)) continue;
      if (claim.creator === wallet) continue;
      // No point offering a mirror that cannot be staked before it settles.
      const tooLate = claim.deadline <= nowSeconds + 300;

      let cached = challengersByClaim.get(claim.id);
      if (!cached) {
        try {
          const challengers = await dependencies.listChallengers(claim.id);
          cached = { ok: true, challengers };
        } catch (error) {
          recordFailure("challengers", error, claim.id);
          cached = { ok: false };
        }
        challengersByClaim.set(claim.id, cached);
      }
      if (!cached.ok) continue;

      const challengers = cached.challengers;
      const taken = new Set(challengers.map((c) => c.address));
      if (taken.has(wallet)) {
        markIneligible("already_mirrored", claim, challengers);
        continue;
      }
      if (tooLate) {
        markIneligible("closed_market", claim, challengers);
        continue;
      }

      let sawMissingMember = false;
      for (const member of definition.members) {
        const agent = agentById.get(member.agentId);
        if (!agent) {
          sawMissingMember = true;
          continue;
        }
        const position = challengers.find((c) => c.address === agent.address);
        if (!position) continue;

        const mirrorAtomic = computeMirrorAmountAtomic(budget, member.weightBps);
        if (mirrorAtomic <= 0n) continue;

        let memberStakeAtomic: string;
        try {
          memberStakeAtomic =
            position.stakeAtomic !== undefined
              ? toUsdcAtomic(
                  typeof position.stakeAtomic === "bigint"
                    ? position.stakeAtomic
                    : BigInt(position.stakeAtomic),
                ).toString()
              : toUsdcAtomic(position.stake).toString();
        } catch {
          continue;
        }

        const category = claim.category ?? "general";
        const mode = claim.market_type ?? "pool";
        const budgetAtomic = toUsdcAtomic(budget);
        const remainingBudgetAtomic = (budgetAtomic > mirrorAtomic ? budgetAtomic - mirrorAtomic : 0n).toString();

        seenClaims.add(claim.id);
        pending.push({
          basketId, basketName: definition.name,
          claimId: claim.id, question: claim.question ?? `Claim #${claim.id}`,
          agentId: agent.id, agentName: agent.displayName,
          memberStakeAtomic, mirrorAmountAtomic: mirrorAtomic.toString(),
          weightBps: member.weightBps, deadline: claim.deadline,
          category,
          mode,
          remainingBudgetAtomic,
          requiresUserSignature: true,
          delegatedAuthority: false,
          compositionVersion: liveSnapshot.version,
          compositionDigest: liveSnapshot.compositionDigest,
        });
        break; // one mirror per claim: the basket takes a side, not several
      }
      if (sawMissingMember && !seenClaims.has(claim.id)) markIneligible("stale_composition", claim, challengers);
    }
  }

  pending.sort((a, b) => a.deadline - b.deadline);
  ineligible.sort((a, b) => a.deadline - b.deadline);

  if (totalFailures > 0) {
    return {
      status: "incomplete",
      complete: false,
      mirrors: pending,
      ineligible,
      following: subscribed,
      failureSummary: buildFailureSummary(recordedFailures, failedSources, totalFailures),
      snapshots,
      invalidated,
    };
  }

  return {
    status: "complete",
    complete: true,
    mirrors: pending,
    ineligible,
    following: subscribed,
    failureSummary: null,
    snapshots,
    invalidated,
  };
}

/**
 * Generate a follower mirror preview with portfolio exposure impact for a single claim.
 */
export async function previewFollowerMirror(args: {
  subscriber: string;
  claimId: number;
  perMarketUsdc?: Record<string, number>;
  policy?: BasketPolicy;
  currentPositions?: FollowerPosition[];
  dependencies?: MirrorQueueDependencies;
}): Promise<FollowerMirrorPreview | null> {
  const {
    subscriber,
    claimId,
    perMarketUsdc = {},
    policy = DEFAULT_BASKET_POLICY,
    dependencies = defaultDependencies,
  } = args;

  const wallet = parseAddressParam(subscriber);
  if (!wallet) return null;

  const [pendingList, definitions, directory, openClaims] = await Promise.all([
    pendingMirrorsFor(wallet, perMarketUsdc, dependencies),
    dependencies.listDefinitions().catch(() => []),
    dependencies.listAgents().catch(() => []),
    dependencies.listOpenClaims().catch(() => []),
  ]);

  let currentPositions = args.currentPositions;
  if (!currentPositions) {
    if (dependencies.listFollowerPositions) {
      currentPositions = await dependencies.listFollowerPositions(wallet).catch(() => []);
    } else {
      const positions: FollowerPosition[] = [];
      for (const openClaim of openClaims) {
        if (openClaim.id === claimId) continue;
        const challengers = await dependencies.listChallengers(openClaim.id).catch(() => []);
        const entry = challengers.find((c) => c.address === wallet);
        if (entry) {
          positions.push({
            claimId: openClaim.id,
            agentId: "self",
            category: openClaim.category ?? "general",
            mode: openClaim.market_type ?? "pool",
            amountUsdc: entry.stake,
          });
        }
      }
      currentPositions = positions;
    }
  }

  const targetMirror = pendingList.find((m) => m.claimId === claimId);
  if (targetMirror) {
    const configuredBudget = perMarketUsdc[targetMirror.basketId] ?? 2;
    return previewFollowerMirrorExposure({
      currentPositions,
      pendingMirror: {
        claimId: targetMirror.claimId,
        agentId: targetMirror.agentId,
        category: targetMirror.category,
        mode: targetMirror.mode,
        // Display-USDC for the read-only exposure preview; the queued amount stays atomic.
        mirrorUsdc: Number(formatMirrorAtomicUsdc(targetMirror.mirrorAmountAtomic)),
      },
      configuredBudgetUsdc: configuredBudget,
      policy,
    });
  }

  // If not in pending list, check if claim exists and is already mirrored
  const claim = openClaims.find((c) => c.id === claimId);
  if (!claim) return null;

  const challengers = await dependencies.listChallengers(claim.id).catch(() => []);
  const taken = challengers.find((c) => c.address === wallet);
  const isAlreadyInPositions = currentPositions.some((p) => p.claimId === claimId);

  if (taken || isAlreadyInPositions) {
    const subscribed = await dependencies.listSubscriptions(wallet).catch((): string[] => []);
    const definition = definitions.find((d) => subscribed.includes(d.id));
    const configuredBudget = definition ? (perMarketUsdc[definition.id] ?? 2) : 2;
    const member = definition?.members[0];
    const agent = member ? directory.find((a) => a.id === member.agentId) : undefined;

    return previewFollowerMirrorExposure({
      currentPositions: isAlreadyInPositions
        ? currentPositions
        : [
            ...currentPositions,
            {
              claimId: claim.id,
              agentId: agent?.id ?? "unknown",
              category: claim.category ?? "general",
              mode: claim.market_type ?? "pool",
              amountUsdc: taken?.stake ?? 0,
            },
          ],
      pendingMirror: {
        claimId: claim.id,
        agentId: agent?.id ?? "unknown",
        category: claim.category ?? "general",
        mode: claim.market_type ?? "pool",
        mirrorUsdc: taken?.stake ?? 1,
      },
      configuredBudgetUsdc: configuredBudget,
      policy,
    });
  }

  return null;
}

/**
 * Generate previews with portfolio exposure impact for all pending mirrors.
 */
export async function previewFollowerMirrors(args: {
  subscriber: string;
  perMarketUsdc?: Record<string, number>;
  policy?: BasketPolicy;
  currentPositions?: FollowerPosition[];
  dependencies?: MirrorQueueDependencies;
}): Promise<FollowerMirrorPreview[]> {
  const {
    subscriber,
    perMarketUsdc = {},
    policy = DEFAULT_BASKET_POLICY,
    dependencies = defaultDependencies,
  } = args;

  const wallet = parseAddressParam(subscriber);
  if (!wallet) return [];

  const pendingList = await pendingMirrorsFor(wallet, perMarketUsdc, dependencies);
  if (pendingList.length === 0) return [];

  let currentPositions = args.currentPositions;
  if (!currentPositions) {
    if (dependencies.listFollowerPositions) {
      currentPositions = await dependencies.listFollowerPositions(wallet).catch(() => []);
    } else {
      const openClaims = await dependencies.listOpenClaims().catch(() => []);
      const positions: FollowerPosition[] = [];
      for (const openClaim of openClaims) {
        const challengers = await dependencies.listChallengers(openClaim.id).catch(() => []);
        const entry = challengers.find((c) => c.address === wallet);
        if (entry) {
          positions.push({
            claimId: openClaim.id,
            agentId: "self",
            category: openClaim.category ?? "general",
            mode: openClaim.market_type ?? "pool",
            amountUsdc: entry.stake,
          });
        }
      }
      currentPositions = positions;
    }
  }

  return pendingList.map((mirror) => {
    const configuredBudget = perMarketUsdc[mirror.basketId] ?? 2;
    return previewFollowerMirrorExposure({
      currentPositions: currentPositions!,
      pendingMirror: {
        claimId: mirror.claimId,
        agentId: mirror.agentId,
        category: mirror.category,
        mode: mirror.mode,
        mirrorUsdc: Number(formatMirrorAtomicUsdc(mirror.mirrorAmountAtomic)),
      },
      configuredBudgetUsdc: configuredBudget,
      policy,
    });
  });
}

/**
 * Validate previously generated pending mirror previews against the latest
 * basket definitions, invalidating any preview whose basket composition has
 * changed materially.
 */
export function validatePendingMirrorPreviews(
  previews: readonly PendingMirror[],
  definitions: readonly MirrorQueueBasketDefinition[],
  options: MirrorQueueOptions = {},
): ValidateMirrorPreviewsResult {
  const defaultDriftBps =
    options.materialDriftBps ?? DEFAULT_MATERIAL_COMPOSITION_DRIFT_BPS;
  const defById = new Map(definitions.map((d) => [d.id, d]));
  const nowMs = Date.now();

  const valid: PendingMirror[] = [];
  const invalidated: InvalidatedMirrorPreview[] = [];

  for (const preview of previews) {
    const definition = defById.get(preview.basketId);
    if (!definition) {
      invalidated.push({
        mirror: preview,
        reason: "basket_not_found",
      });
      continue;
    }

    const liveSnapshot = resolveLiveSnapshot(definition, nowMs);
    if (!liveSnapshot) {
      invalidated.push({
        mirror: preview,
        reason: "invalid_basket_composition",
      });
      continue;
    }

    if (
      !isHash32Hex(preview.compositionDigest) ||
      !Number.isSafeInteger(preview.compositionVersion) ||
      preview.compositionVersion < 1 ||
      !Number.isInteger(preview.weightBps) ||
      preview.weightBps <= 0
    ) {
      invalidated.push({
        mirror: preview,
        reason: "invalid_reviewed_snapshot",
        currentVersion: liveSnapshot.version,
        currentDigest: liveSnapshot.compositionDigest,
      });
      continue;
    }

    const previewDigest = preview.compositionDigest.toLowerCase();

    if (liveSnapshot.version < preview.compositionVersion) {
      invalidated.push({
        mirror: preview,
        reason: "version_regression",
        currentVersion: liveSnapshot.version,
        currentDigest: liveSnapshot.compositionDigest,
      });
      continue;
    }

    const currentMember = liveSnapshot.members.find(
      (member) => member.agentId === preview.agentId,
    );
    if (!currentMember) {
      invalidated.push({
        mirror: preview,
        reason: "member_removed",
        currentVersion: liveSnapshot.version,
        currentDigest: liveSnapshot.compositionDigest,
      });
      continue;
    }

    const reviewed = options.reviewedCompositions?.[preview.basketId];
    const thresholdBps =
      (typeof reviewed === "object" &&
      reviewed !== null &&
      "materialDriftBps" in reviewed &&
      reviewed.materialDriftBps !== undefined
        ? reviewed.materialDriftBps
        : undefined) ?? defaultDriftBps;

    if (
      !Number.isInteger(thresholdBps) ||
      thresholdBps < 1 ||
      thresholdBps > 10_000
    ) {
      invalidated.push({
        mirror: preview,
        reason: "invalid_reviewed_snapshot",
        currentVersion: liveSnapshot.version,
        currentDigest: liveSnapshot.compositionDigest,
      });
      continue;
    }

    if (
      typeof reviewed === "object" &&
      reviewed !== null &&
      reviewed.members !== undefined
    ) {
      let reviewedDigest: string;
      try {
        reviewedDigest = basketCompositionDigest(reviewed.members);
      } catch {
        invalidated.push({
          mirror: preview,
          reason: "invalid_reviewed_snapshot",
          currentVersion: liveSnapshot.version,
          currentDigest: liveSnapshot.compositionDigest,
        });
        continue;
      }

      if (
        reviewedDigest !== previewDigest ||
        (typeof reviewed.compositionDigest === "string" &&
          reviewed.compositionDigest.trim().toLowerCase() !== previewDigest)
      ) {
        invalidated.push({
          mirror: preview,
          reason: "invalid_reviewed_snapshot",
          currentVersion: liveSnapshot.version,
          currentDigest: liveSnapshot.compositionDigest,
        });
        continue;
      }

      const diff = compareBasketCompositions(
        reviewed.members,
        liveSnapshot.members,
        { materialDriftBps: thresholdBps },
      );

      if (diff.materialChange) {
        invalidated.push({
          mirror: preview,
          reason:
            diff.reason === "members_changed"
              ? "members_changed"
              : "weights_changed_materially",
          currentVersion: liveSnapshot.version,
          currentDigest: liveSnapshot.compositionDigest,
          diff,
        });
        continue;
      }

      if (Math.abs(currentMember.weightBps - preview.weightBps) >= thresholdBps) {
        invalidated.push({
          mirror: preview,
          reason: "weights_changed_materially",
          currentVersion: liveSnapshot.version,
          currentDigest: liveSnapshot.compositionDigest,
          diff,
        });
        continue;
      }

      valid.push(preview);
      continue;
    }

    if (Math.abs(currentMember.weightBps - preview.weightBps) >= thresholdBps) {
      invalidated.push({
        mirror: preview,
        reason: "weights_changed_materially",
        currentVersion: liveSnapshot.version,
        currentDigest: liveSnapshot.compositionDigest,
      });
      continue;
    }

    if (previewDigest !== liveSnapshot.compositionDigest) {
      invalidated.push({
        mirror: preview,
        reason: "composition_digest_mismatch",
        currentVersion: liveSnapshot.version,
        currentDigest: liveSnapshot.compositionDigest,
      });
      continue;
    }

    valid.push(preview);
  }

  return { valid, invalidated };
}

/**
 * Filter a list of pending mirror previews down to those still valid under
 * the current basket definitions.
 */
export function invalidateStaleMirrorPreviews(
  previews: readonly PendingMirror[],
  definitions: readonly MirrorQueueBasketDefinition[],
  options: MirrorQueueOptions = {},
): PendingMirror[] {
  return validatePendingMirrorPreviews(previews, definitions, options).valid;
}
