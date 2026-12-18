export type VSCacheFreshnessSource = "index" | "contract";
export type VSCacheFreshnessStatus = "live" | "cached" | "stale";
export type VSCacheStaleReason =
  | "provider_lag"
  | "projection_failure"
  | "unknown_coverage";

export interface ProjectionCompleteness {
  trustedLedger: number | null;
  knownGaps: number;
  projectionGeneration: number;
}

export const CURRENT_PROJECTION_GENERATION = 1;

export interface VSCacheFreshness {
  source: VSCacheFreshnessSource;
  status: VSCacheFreshnessStatus;
  staleReason?: VSCacheStaleReason | null;
  lastUpdatedAt: string | null;
  ageMs: number | null;
  freshnessWindowMs: number;
  projection?: ProjectionCompleteness;
}

const STALE_MULTIPLIER = 5;

export function buildVSCacheFreshness(args: {
  updatedAtMs?: number | null;
  freshnessWindowMs: number;
  source: VSCacheFreshnessSource;
  projection?: ProjectionCompleteness | null;
  staleReason?: VSCacheStaleReason | null;
}): VSCacheFreshness {
  const updatedAtMs =
    typeof args.updatedAtMs === "number" && Number.isFinite(args.updatedAtMs)
      ? args.updatedAtMs
      : null;
  const ageMs = updatedAtMs == null ? null : Math.max(0, Date.now() - updatedAtMs);

  let status: VSCacheFreshnessStatus = "stale";
  if (ageMs != null) {
    if (ageMs <= args.freshnessWindowMs) {
      status = "live";
    } else if (ageMs <= args.freshnessWindowMs * STALE_MULTIPLIER) {
      status = "cached";
    }
  }

  const freshness: VSCacheFreshness = {
    source: args.source,
    status,
    lastUpdatedAt: updatedAtMs == null ? null : new Date(updatedAtMs).toISOString(),
    ageMs,
    freshnessWindowMs: args.freshnessWindowMs,
  };

  if (args.projection !== undefined && args.projection !== null) {
    freshness.projection = args.projection;
  }

  if (args.source === "index" && status === "stale") {
    freshness.staleReason = classifyVSCacheStaleReason({
      updatedAtMs,
      projection: args.projection,
      staleReason: args.staleReason,
    });
  }

  return freshness;
}

export function makeContractFreshness(opts?: {
  trustedLedger?: number | null;
}): VSCacheFreshness {
  return buildVSCacheFreshness({
    updatedAtMs: Date.now(),
    freshnessWindowMs: 1,
    source: "contract",
    projection: {
      trustedLedger: opts?.trustedLedger ?? null,
      knownGaps: 0,
      projectionGeneration: CURRENT_PROJECTION_GENERATION,
    },
  });
}

/**
 * Maps a freshness snapshot to the warning state surfaced on indexed views.
 * Returns null when no warning should be shown (non-index or fresh reads).
 */
export function mapFreshnessToWarning(
  freshness: VSCacheFreshness | null,
  nowMs = Date.now()
): VSCacheFreshness | null {
  return isStaleIndexSnapshot(freshness, nowMs) ? freshness : null;
}

/** A warning applies only to indexed reads, never to an on-chain snapshot. */
export function isStaleIndexSnapshot(
  freshness: VSCacheFreshness | null,
  nowMs = Date.now()
): boolean {
  if (!freshness || freshness.source !== "index") return false;
  if (freshness.status === "stale") return true;

  const updatedAtMs = freshness.lastUpdatedAt
    ? Date.parse(freshness.lastUpdatedAt)
    : NaN;
  if (
    !Number.isFinite(updatedAtMs) ||
    !Number.isFinite(freshness.freshnessWindowMs) ||
    freshness.freshnessWindowMs <= 0
  ) {
    return true;
  }

  return nowMs - updatedAtMs > freshness.freshnessWindowMs * STALE_MULTIPLIER;
}

/**
 * Compute a weak ETag for the public VS feed from its max `updated_at`
 * and item count. Returns null when there is no usable validator data.
 */
export function buildVsFeedEtag(args: {
  maxUpdatedAt?: string | null;
  itemCount?: number | null;
}): string | null {
  const itemCount =
    typeof args.itemCount === "number" && Number.isFinite(args.itemCount)
      ? Math.max(0, Math.floor(args.itemCount))
      : null;
  if (itemCount == null) return null;

  const maxUpdatedAt =
    typeof args.maxUpdatedAt === "string" && args.maxUpdatedAt.trim() !== ""
      ? args.maxUpdatedAt.trim()
      : null;
  if (maxUpdatedAt == null) return null;

  // Weak ETag: semantically equivalent, byte-identity not required.
  return `W/"${maxUpdatedAt}:${itemCount}"`;
}

export function classifyVSCacheStaleReason(args: {
  updatedAtMs?: number | null;
  projection?: ProjectionCompleteness | null;
  staleReason?: VSCacheStaleReason | null;
}): VSCacheStaleReason {
  if (args.staleReason) return args.staleReason;
  if ((args.projection?.knownGaps ?? 0) > 0) return "projection_failure";
  if (
    args.updatedAtMs == null ||
    (args.projection != null && args.projection.trustedLedger == null)
  ) {
    return "unknown_coverage";
  }
  return "provider_lag";
}
