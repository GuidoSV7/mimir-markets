/**
 * Request and response schema versioning (§11).
 *
 * No Zod. The repo has no validation dependency and does not need one for this: a
 * field-shape check is about forty lines, and a dependency in the request path is
 * a supply-chain surface for the sake of syntax. What was actually missing is the
 * *versioning* — a client and a server disagreeing about a payload shape should
 * fail loudly at the boundary rather than produce a confusing 500 three layers in.
 *
 * The rules:
 *
 *  - **An unknown or newer client version is refused, not coerced.** A client
 *    speaking v2 to a v1 server is asking for behaviour that does not exist.
 *  - **A missing version is accepted for reads and refused for writes.** Existing
 *    read clients must keep working; a payment whose shape nobody pinned is not
 *    something to guess at.
 *  - **An unexpected extra field is reported, never silently ignored.** Silently
 *    dropping a field is how a caller believes it set a cap that never applied.
 *  - **Every response carries its version**, so a cached body can be identified
 *    later rather than guessed at from its keys.
 *  - **Repeated scalar query parameters with differing values are refused.**
 *    Taking the first or last value silently would let a caller believe a filter
 *    applied when another one was actually used.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

export const API_SCHEMA_VERSION = 1;

/** Header a client uses to state the schema version it speaks. */
export const SCHEMA_VERSION_HEADER = "x-mimir-schema-version";

/** Advisory UI/client actions only; never authorization or executable instructions. */
export const API_RECOVERY_ACTIONS = Object.freeze([
  "refresh_request",
  "reconnect_wallet",
  "retry_later",
] as const);

export type ApiRecoveryAction = (typeof API_RECOVERY_ACTIONS)[number];

/** Ignore unknown advice from newer or untrusted servers without changing errors. */
export function isApiRecoveryAction(value: unknown): value is ApiRecoveryAction {
  return typeof value === "string" && (API_RECOVERY_ACTIONS as readonly string[]).includes(value);
}

/** Optional response property, shared by the public and agent OpenAPI contracts. */
export function apiRecoveryActionSchema() {
  return {
    type: "string",
    enum: [...API_RECOVERY_ACTIONS],
    description: "Advisory recovery action; does not change retryable or authorize an operation.",
  };
}

export interface VersionVerdict {
  ok: boolean;
  /** The version to apply. Present when ok. */
  version?: number;
  reason?: "unsupported_version" | "version_required" | "malformed_version";
  detail?: string;
}

/**
 * Decide which schema version a request is speaking.
 *
 * `mutating` requests must state it; reads may omit it and get the current
 * version, so existing clients keep working.
 */
export function resolveRequestVersion(
  raw: string | null | undefined,
  opts: { mutating?: boolean } = {},
): VersionVerdict {
  const trimmed = (raw ?? "").trim();
  if (trimmed.length === 0) {
    if (opts.mutating) {
      return {
        ok: false,
        reason: "version_required",
        detail: `${SCHEMA_VERSION_HEADER} is required for this operation`,
      };
    }
    return { ok: true, version: API_SCHEMA_VERSION };
  }
  // Digits only: "1.0", "v1" and "1 " with junk are all a client that has not
  // agreed on the format, and parseInt would silently accept "1abc" as 1.
  if (!/^\d+$/.test(trimmed)) {
    return { ok: false, reason: "malformed_version", detail: trimmed };
  }
  const version = Number(trimmed);
  if (version !== API_SCHEMA_VERSION) {
    return {
      ok: false,
      reason: "unsupported_version",
      detail: `server speaks ${API_SCHEMA_VERSION}, client sent ${version}`,
    };
  }
  return { ok: true, version };
}

// ── Pagination cursors ────────────────────────────────────────────────────────

/**
 * Query parameters that determine which records a cursor walks through and in
 * what order. Anything that changes the result set or its ordering belongs here.
 */
export interface CursorQuery {
  sort?: string;
  order?: "asc" | "desc";
  filters?: Record<string, string | number | boolean | null | undefined>;
}

/**
 * Canonical string form of a query: keys sorted, empty/undefined filters dropped,
 * values stringified. Two requests that mean the same selection normalize to the
 * same string regardless of parameter order or casing of the sort direction.
 */
export function normalizeCursorQuery(query: CursorQuery): string {
  const filters: Record<string, string> = {};
  for (const key of Object.keys(query.filters ?? {}).sort()) {
    const value = query.filters![key];
    if (value === undefined || value === null || value === "") continue;
    filters[key] = String(value);
  }
  return JSON.stringify({
    sort: query.sort ?? "",
    order: (query.order ?? "asc").toLowerCase(),
    filters,
  });
}

/** Payload carried inside a cursor. `b` binds it to a normalized query. */
export interface CursorPayload {
  /** Position: the last sort key and record id seen on the previous page. */
  k: string | number;
  i: string;
  /** Query binding: a digest of the normalized query the cursor was issued for. */
  b: string;
}

export type CursorVerdict =
  | { ok: true; payload: CursorPayload }
  | { ok: false; reason: "malformed_cursor" | "cursor_query_mismatch" };

function queryDigest(query: CursorQuery, secret: string): string {
  return createHmac("sha256", secret).update(normalizeCursorQuery(query)).digest("base64url").slice(0, 22);
}

/**
 * Mint an opaque cursor for the next page, bound to the query it was issued for.
 * `secret` is the server-side key; clients never learn the digest's preimage.
 */
export function bindCursor(
  position: { key: string | number; id: string },
  query: CursorQuery,
  secret: string,
): string {
  const payload: CursorPayload = { k: position.key, i: position.id, b: queryDigest(query, secret) };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

/**
 * Decode a cursor and check it was issued for `query`. A cursor minted under a
 * different sort or filter selection is refused rather than applied, since its
 * position is meaningless against the new result set.
 */
export function verifyCursor(cursor: string, query: CursorQuery, secret: string): CursorVerdict {
  let payload: CursorPayload;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      typeof (parsed as CursorPayload).b !== "string" ||
      typeof (parsed as CursorPayload).i !== "string" ||
      (typeof (parsed as CursorPayload).k !== "string" && typeof (parsed as CursorPayload).k !== "number")
    ) {
      return { ok: false, reason: "malformed_cursor" };
    }
    payload = parsed as CursorPayload;
  } catch {
    return { ok: false, reason: "malformed_cursor" };
  }

  const expected = Buffer.from(queryDigest(query, secret));
  const actual = Buffer.from(payload.b);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    return { ok: false, reason: "cursor_query_mismatch" };
  }
  return { ok: true, payload };
}

/**
 * Deterministic ordering comparator for equal-ranked records: sort key first,
 * then record id as a stable tiebreak. Pages never skip or repeat records that
 * share a sort key, because the position is (key, id), not key alone.
 */
export function compareWithTiebreak(
  a: { key: string | number; id: string },
  b: { key: string | number; id: string },
  order: "asc" | "desc" = "asc",
): number {
  const sign = order === "desc" ? -1 : 1;
  if (a.key < b.key) return -1 * sign;
  if (a.key > b.key) return 1 * sign;
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}

// ── Query parameters ──────────────────────────────────────────────────────────

export interface ScalarParamVerdict {
  ok: boolean;
  /** The single agreed value for the parameter. Present when ok and the key was supplied. */
  value?: string;
  reason?: "conflicting_values";
  /** Stable field-level error message. Present when not ok. */
  error?: string;
  /** The distinct values that were sent. Present when not ok. */
  values?: string[];
}

/**
 * Resolve a scalar query parameter that may be repeated.
 *
 * Accepts the raw values as they come from the request (`string | string[] | undefined`).
 * A single occurrence, or repeated occurrences that all carry the same value, resolve
 * to that value. Repeated occurrences with differing values are refused with a stable
 * field-level error rather than silently trusting the first or last value.
 */
export function resolveScalarParam(
  name: string,
  raw: string | readonly string[] | null | undefined,
): ScalarParamVerdict {
  if (raw === undefined || raw === null) return { ok: true };
  const list = typeof raw === "string" ? [raw] : [...raw];
  if (list.length === 0) return { ok: true };
  const distinct = Array.from(new Set(list));
  if (distinct.length > 1) {
    return {
      ok: false,
      reason: "conflicting_values",
      error: `${name} was supplied more than once with conflicting values`,
      values: distinct,
    };
  }
  return { ok: true, value: distinct[0] };
}

// ── Minimal shape checking ────────────────────────────────────────────────────

export type FieldType = "string" | "number" | "integer" | "boolean" | "array" | "object";

export interface FieldSpec {
  type: FieldType;
  required?: boolean;
  /** Strings: maximum length. Numbers: maximum value. */
  max?: number;
  /** Strings: minimum length. Numbers: minimum value. */
  min?: number;
  /** Strings: allowed values. */
  oneOf?: readonly string[];
  /** Arrays: maximum number of items. */
  maxItems?: number;
  /** Arrays: maximum total UTF-8 bytes across string items. */
  maxTotalBytes?: number;
}

export type ShapeSpec = Record<string, FieldSpec>;

export interface ShapeResult {
  ok: boolean;
  errors: string[];
  /** Fields present in the payload that the spec does not declare. */
  unexpected: string[];
}

function typeOk(value: unknown, type: FieldType): boolean {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "array":
      return Array.isArray(value);
    case "object":
      // Arrays are objects in JS and almost never what an "object" field means.
      return typeof value === "object" && value !== null && !Array.isArray(value);
  }
}

export function checkShape(payload: unknown, spec: ShapeSpec): ShapeResult {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return { ok: false, errors: ["payload must be a JSON object"], unexpected: [] };
  }
  const record = payload as Record<string, unknown>;
  const errors: string[] = [];

  for (const [field, rule] of Object.entries(spec)) {
    const value = record[field];
    const present = value !== undefined && value !== null;
    if (!present) {
      if (rule.required) errors.push(`${field} is required`);
      continue;
    }
    if (!typeOk(value, rule.type)) {
      errors.push(`${field} must be a ${rule.type}`);
      continue;
    }
    if (Array.isArray(value)) {
      if (rule.maxItems !== undefined && value.length > rule.maxItems) {
        errors.push(`${field} must have at most ${rule.maxItems} items`);
      }
      if (rule.maxTotalBytes !== undefined) {
        let totalBytes = 0;
        for (const item of value) {
          if (typeof item === "string") {
            totalBytes += new TextEncoder().encode(item).length;
          }
        }
        if (totalBytes > rule.maxTotalBytes) {
          errors.push(`${field} must total at most ${rule.maxTotalBytes} bytes`);
        }
      }
    }
    if (typeof value === "string") {
      if (rule.min !== undefined && value.length < rule.min) {
        errors.push(`${field} must be at least ${rule.min} characters`);
      }
      if (rule.max !== undefined && value.length > rule.max) {
        errors.push(`${field} must be at most ${rule.max} characters`);
      }
      if (rule.oneOf && !rule.oneOf.includes(value)) {
        errors.push(`${field} must be one of: ${rule.oneOf.join(", ")}`);
      }
    }
    if (typeof value === "number") {
      if (rule.min !== undefined && value < rule.min) errors.push(`${field} must be >= ${rule.min}`);
      if (rule.max !== undefined && value > rule.max) errors.push(`${field} must be <= ${rule.max}`);
    }
  }

  // Reported, not an error by itself: an extra field is usually a client on a
  // newer shape, and the version check is the right place to refuse that. But
  // silently dropping it is how a caller believes it set a cap that never applied.
  const unexpected = Object.keys(record).filter((key) => !(key in spec));

  return { ok: errors.length === 0, errors, unexpected };
}

// ── Responses ─────────────────────────────────────────────────────────────────

export interface VersionedResponse<T> {
  schemaVersion: number;
  data: T;
}

/** Wrap a payload with the version that produced it. */
export function versioned<T>(data: T): VersionedResponse<T> {
  return { schemaVersion: API_SCHEMA_VERSION, data };
}

/** Header set on every response, so a cached body can be identified later. */
export function schemaVersionHeaders(): Record<string, string> {
  return { [SCHEMA_VERSION_HEADER]: String(API_SCHEMA_VERSION) };
}

// ── Read-index and upstream source metadata ───────────────────────────────────

export const FEED_SOURCE_KINDS = ["index", "contract"] as const;
export type FeedSourceKind = (typeof FEED_SOURCE_KINDS)[number];

export const FEED_SOURCE_STATUSES = ["live", "cached", "stale", "unavailable"] as const;
export type FeedSourceStatus = (typeof FEED_SOURCE_STATUSES)[number];

export const FEED_SOURCE_FAILURE_REASONS = [
  "read_index_unavailable",
  "read_index_not_configured",
  "read_index_query_failed",
  "upstream_timeout",
  "contract_unavailable",
] as const;
export type FeedSourceFailureReason = (typeof FEED_SOURCE_FAILURE_REASONS)[number];

/**
 * Stable availability and freshness metadata attached to market feed and read-index
 * responses. Keeps a genuinely empty feed (`status: "live"` with `items: []`)
 * distinct from a degraded fallback (`status: "stale"`) or a failed upstream read
 * (`status: "unavailable"`).
 */
export interface FeedSourceMetadata {
  source: FeedSourceKind;
  status: FeedSourceStatus;
  stale: boolean;
  unavailable: boolean;
  degraded: boolean;
  lastUpdatedAt: string | null;
  ageMs: number | null;
  freshnessWindowMs: number;
  reason?: FeedSourceFailureReason;
}

const DEFAULT_FRESHNESS_WINDOW_MS = 60_000;
const STALE_WINDOW_MULTIPLIER = 5;

function normalizePositiveWindow(windowMs?: number): number {
  return typeof windowMs === "number" && Number.isFinite(windowMs) && windowMs > 0
    ? Math.floor(windowMs)
    : DEFAULT_FRESHNESS_WINDOW_MS;
}

function normalizeTimestampMs(timestampMs?: number | null): number | null {
  return typeof timestampMs === "number" && Number.isFinite(timestampMs) && timestampMs >= 0
    ? Math.floor(timestampMs)
    : null;
}

/**
 * Build deterministic source metadata for a healthy or cached read-index / contract
 * snapshot. An unknown `updatedAtMs` is classified as `"stale"` rather than `"live"`
 * so an unverified cache age never masquerades as fresh data.
 */
export function buildFeedSourceMetadata(args: {
  source?: FeedSourceKind;
  updatedAtMs?: number | null;
  freshnessWindowMs?: number;
  nowMs?: number;
  status?: Exclude<FeedSourceStatus, "unavailable">;
  reason?: FeedSourceFailureReason;
} = {}): FeedSourceMetadata {
  const source: FeedSourceKind = args.source ?? "index";
  const freshnessWindowMs = normalizePositiveWindow(args.freshnessWindowMs);
  const nowMs = normalizeTimestampMs(args.nowMs) ?? Date.now();
  const updatedAtMs = normalizeTimestampMs(args.updatedAtMs);
  const ageMs = updatedAtMs === null ? null : Math.max(0, nowMs - updatedAtMs);

  let status: Exclude<FeedSourceStatus, "unavailable">;
  if (args.status) {
    status = args.status;
  } else if (ageMs === null) {
    status = "stale";
  } else if (ageMs <= freshnessWindowMs) {
    status = "live";
  } else if (ageMs <= freshnessWindowMs * STALE_WINDOW_MULTIPLIER) {
    status = "cached";
  } else {
    status = "stale";
  }

  const stale = status === "stale";
  return {
    source,
    status,
    stale,
    unavailable: false,
    degraded: stale || args.reason !== undefined,
    lastUpdatedAt: updatedAtMs === null ? null : new Date(updatedAtMs).toISOString(),
    ageMs,
    freshnessWindowMs,
    ...(args.reason !== undefined ? { reason: args.reason } : {}),
  };
}

/**
 * Build explicit stale-source metadata when a read-index query fails or times out
 * and a previously cached snapshot is served in its place.
 */
export function staleFeedSourceMetadata(args: {
  source?: FeedSourceKind;
  updatedAtMs?: number | null;
  freshnessWindowMs?: number;
  nowMs?: number;
  reason?: FeedSourceFailureReason;
} = {}): FeedSourceMetadata {
  return buildFeedSourceMetadata({
    ...args,
    status: "stale",
    reason: args.reason ?? "read_index_query_failed",
  });
}

/**
 * Build explicit unavailable-source metadata when a read-index or upstream query
 * fails and no trustworthy snapshot can be served.
 */
export function unavailableFeedSourceMetadata(args: {
  source?: FeedSourceKind;
  updatedAtMs?: number | null;
  freshnessWindowMs?: number;
  nowMs?: number;
  reason?: FeedSourceFailureReason;
} = {}): FeedSourceMetadata {
  const source: FeedSourceKind = args.source ?? "index";
  const freshnessWindowMs = normalizePositiveWindow(args.freshnessWindowMs);
  const nowMs = normalizeTimestampMs(args.nowMs) ?? Date.now();
  const updatedAtMs = normalizeTimestampMs(args.updatedAtMs);
  const ageMs = updatedAtMs === null ? null : Math.max(0, nowMs - updatedAtMs);

  return {
    source,
    status: "unavailable",
    stale: true,
    unavailable: true,
    degraded: true,
    lastUpdatedAt: updatedAtMs === null ? null : new Date(updatedAtMs).toISOString(),
    ageMs,
    freshnessWindowMs,
    reason: args.reason ?? "read_index_unavailable",
  };
}

export const FEED_SOURCE_METADATA_SPEC: ShapeSpec = {
  source: { type: "string", required: true, oneOf: FEED_SOURCE_KINDS },
  status: { type: "string", required: true, oneOf: FEED_SOURCE_STATUSES },
  stale: { type: "boolean", required: true },
  unavailable: { type: "boolean", required: true },
  degraded: { type: "boolean", required: true },
  lastUpdatedAt: { type: "string", min: 1 },
  ageMs: { type: "integer", min: 0 },
  freshnessWindowMs: { type: "integer", required: true, min: 1 },
  reason: { type: "string", oneOf: FEED_SOURCE_FAILURE_REASONS },
};

/**
 * Validate source metadata including semantic invariants between `status`,
 * `stale`, `unavailable`, `degraded`, `lastUpdatedAt`, and `ageMs`.
 */
export function validateFeedSourceMetadata(payload: unknown): ShapeResult {
  const shape = checkShape(payload, FEED_SOURCE_METADATA_SPEC);
  if (!shape.ok) return shape;

  const record = payload as Record<string, unknown>;
  const errors = [...shape.errors];

  if (record.status === "unavailable") {
    if (record.unavailable !== true) {
      errors.push("unavailable must be true when status is unavailable");
    }
    if (record.stale !== true) {
      errors.push("stale must be true when status is unavailable");
    }
    if (record.degraded !== true) {
      errors.push("degraded must be true when status is unavailable");
    }
  } else if (record.unavailable !== false) {
    errors.push("unavailable must be false when status is not unavailable");
  }

  if (record.status === "stale") {
    if (record.stale !== true) {
      errors.push("stale must be true when status is stale");
    }
    if (record.degraded !== true) {
      errors.push("degraded must be true when status is stale");
    }
  }

  if (record.status === "live" || record.status === "cached") {
    if (record.stale !== false) {
      errors.push(`stale must be false when status is ${String(record.status)}`);
    }
  }

  const hasUpdatedAt = record.lastUpdatedAt !== null && record.lastUpdatedAt !== undefined;
  const hasAge = record.ageMs !== null && record.ageMs !== undefined;
  if (hasUpdatedAt !== hasAge) {
    errors.push("lastUpdatedAt and ageMs must either both be present or both be null");
  }

  return { ok: errors.length === 0, errors, unexpected: shape.unexpected };
}

export interface MarketFeedPayload<T> {
  items: T[];
  count: number;
  cache: FeedSourceMetadata;
  nextCursor: number | null;
}

export interface VersionedMarketFeedResponse<T> extends VersionedResponse<MarketFeedPayload<T>> {
  items: T[];
  count: number;
  cache: FeedSourceMetadata;
  nextCursor: number | null;
}

/**
 * Wrap a market feed payload with schema version and explicit source metadata.
 * A healthy empty market feed (`items: []`) retains `status: "live" | "cached"`
 * with `unavailable: false`, keeping it distinct from an upstream failure.
 */
export function versionedMarketFeed<T>(args: {
  items: readonly T[];
  cache: FeedSourceMetadata;
  nextCursor?: number | null;
}): VersionedMarketFeedResponse<T> {
  if (args.cache.unavailable) {
    throw new Error(
      "unavailable read-index source cannot be wrapped as a successful market feed response",
    );
  }
  const items = [...args.items];
  const nextCursor = args.nextCursor ?? null;
  const payload: MarketFeedPayload<T> = {
    items,
    count: items.length,
    cache: args.cache,
    nextCursor,
  };
  return {
    schemaVersion: API_SCHEMA_VERSION,
    data: payload,
    ...payload,
  };
}

// ── Agent API Drift Check ─────────────────────────────────────────────────────

/**
 * Define the expected shape of the Agent API request body for drift checking.
 *
 * This spec mirrors the JSON Schema in schemas/agent-api-v1.schema.json and the
 * runtime validation in lib/agents/api.ts. It ensures the contract-first approach
 * is enforced at the API boundary.
 */
export const AGENT_API_REQUEST_SPEC: ShapeSpec = {
  version: { type: "string", required: true, oneOf: ["v1"] },
  agentId: { type: "string", required: true, min: 3, max: 64 },
  action: { type: "string", required: true, oneOf: ["register", "heartbeat", "proposeMarket", "createMarket", "publishReasoning", "vote", "stake", "listPositions", "listEarnings", "revoke", "dryRun"] },
  idempotencyKey: { type: "string", required: true, min: 1, max: 128 },
  nonce: { type: "string", required: true, min: 1, max: 128 },
  signedAt: { type: "integer", required: true },
  body: { type: "object", required: true },
  signature: { type: "string", required: true, min: 16, max: 256 },
};

/**
 * Validate the agent API request against the defined schema spec.
 *
 * Returns a ShapeResult indicating validity, errors, and any unexpected fields.
 */
export function validateAgentApiRequest(payload: unknown): ShapeResult {
  return checkShape(payload, AGENT_API_REQUEST_SPEC);
}

// ── Conditional read responses ────────────────────────────────────────────────

/**
 * Visibility of a market read view. Private (invite-scoped) views must never
 * share a cache key with public ones, so visibility is part of the key input.
 */
export type ReadVisibility = "public" | "invite";

export interface SettlementIdentity {
  marketId: string;
  settlementId: string;
  visibility: ReadVisibility;
  /** Invite scope identifier. Required when visibility is "invite". */
  inviteScope?: string;
}

/**
 * Build the cache-key material for a settled-market read. Visibility and invite
 * scope are bound into the identity so a private response cannot be served to,
 * or collide with, a public one.
 */
export function settlementCacheKey(id: SettlementIdentity): string {
  if (id.visibility === "invite" && !id.inviteScope) {
    throw new Error("invite-scoped settlement identity requires inviteScope");
  }
  const scope = id.visibility === "invite" ? `invite:${id.inviteScope}` : "public";
  return `v${API_SCHEMA_VERSION}|${id.marketId}|${id.settlementId}|${scope}`;
}

/**
 * Headers for a conditional response. Private views are marked `private` so
 * shared caches never store them, and the ETag is derived from the cache key.
 */
export function conditionalReadHeaders(id: SettlementIdentity, etag: string): Record<string, string> {
  const cacheControl = id.visibility === "invite" ? "private, no-cache" : "public, max-age=0, must-revalidate";
  return {
    ...schemaVersionHeaders(),
    ETag: `"${etag}"`,
    "Cache-Control": cacheControl,
    Vary: "Accept-Encoding",
  };
}

// ── Observation freshness ─────────────────────────────────────────────────────

/**
 * Freshness metadata attached to every market observation payload (feed, detail
 * and performance endpoints). The same keys and meaning apply everywhere.
 *
 *  - `trustedLedger`: the ledger sequence the observation was read from. Soroban
 *    contract state is authoritative; this is the ledger the Postgres read index
 *    was verified against. `null` when no trusted ledger is known.
 *  - `observedAt`: ISO-8601 UTC time the observation was taken.
 *  - `knownGaps`: ledger ranges or sources known to be missing from the index.
 *    Empty when the observation is complete.
 */
export interface ObservationFreshness {
  trustedLedger: number | null;
  observedAt: string;
  knownGaps: string[];
}

export interface ObservationFreshnessInput {
  trustedLedger?: number | null;
  observedAt: Date | string;
  knownGaps?: readonly string[];
}

/**
 * Build the shared freshness block. Normalises the observation time to ISO UTC,
 * rejects an invalid time or a non-integer ledger rather than emitting them, and
 * copies `knownGaps` so callers cannot mutate a returned payload.
 */
export function observationFreshness(input: ObservationFreshnessInput): ObservationFreshness {
  const observed = input.observedAt instanceof Date ? input.observedAt : new Date(input.observedAt);
  if (Number.isNaN(observed.getTime())) {
    throw new RangeError("observedAt must be a valid date");
  }
  const ledger = input.trustedLedger ?? null;
  if (ledger !== null && (!Number.isInteger(ledger) || ledger < 0)) {
    throw new RangeError("trustedLedger must be a non-negative integer or null");
  }
  return {
    trustedLedger: ledger,
    observedAt: observed.toISOString(),
    knownGaps: [...(input.knownGaps ?? [])],
  };
}

// ── Capability Discovery Schema Versioning ────────────────────────────────────

export const CAPABILITY_SCHEMA_VERSION = "mimir.capabilities.v1" as const;

export const SUPPORTED_CAPABILITY_SCHEMA_VERSIONS = [
  CAPABILITY_SCHEMA_VERSION,
] as const;

export type CapabilitySchemaVersion =
  (typeof SUPPORTED_CAPABILITY_SCHEMA_VERSIONS)[number];

export type CapabilityVersionReason =
  | "unsupported_version"
  | "malformed_version"
  | "conflicting_version";

export interface CapabilityVersionVerdict {
  ok: boolean;
  schemaVersion?: CapabilitySchemaVersion;
  reason?: CapabilityVersionReason;
  field?: "version" | "schemaVersion";
  detail?: string;
}

const CAPABILITY_SCHEMA_VERSION_RE = /^mimir\.capabilities\.v(0|[1-9]\d*)$/;
const CAPABILITY_VERSION_ALIAS_RE = /^v?(0|[1-9]\d*)$/;

function parseCapabilitySchemaVersionValue(raw: string): CapabilityVersionVerdict {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return {
      ok: false,
      reason: "malformed_version",
      field: "schemaVersion",
      detail: "schemaVersion must not be empty",
    };
  }
  if (!CAPABILITY_SCHEMA_VERSION_RE.test(trimmed)) {
    return {
      ok: false,
      reason: "malformed_version",
      field: "schemaVersion",
      detail: `schemaVersion must match ${CAPABILITY_SCHEMA_VERSION} format`,
    };
  }
  if (
    !(SUPPORTED_CAPABILITY_SCHEMA_VERSIONS as readonly string[]).includes(trimmed)
  ) {
    return {
      ok: false,
      reason: "unsupported_version",
      field: "schemaVersion",
      detail: `unsupported capability schemaVersion: ${trimmed}`,
    };
  }
  return { ok: true, schemaVersion: trimmed as CapabilitySchemaVersion };
}

function parseCapabilityVersionAliasValue(raw: string): CapabilityVersionVerdict {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return {
      ok: false,
      reason: "malformed_version",
      field: "version",
      detail: "version must not be empty",
    };
  }
  if (
    trimmed === CAPABILITY_SCHEMA_VERSION ||
    trimmed === "1" ||
    trimmed === "v1"
  ) {
    return { ok: true, schemaVersion: CAPABILITY_SCHEMA_VERSION };
  }
  if (
    CAPABILITY_SCHEMA_VERSION_RE.test(trimmed) ||
    CAPABILITY_VERSION_ALIAS_RE.test(trimmed)
  ) {
    return {
      ok: false,
      reason: "unsupported_version",
      field: "version",
      detail: `unsupported capability version: ${trimmed}`,
    };
  }
  return {
    ok: false,
    reason: "malformed_version",
    field: "version",
    detail: `malformed capability version: ${trimmed}`,
  };
}

/**
 * Resolve and validate `?version=` and `?schemaVersion=` query parameters for
 * the capability discovery endpoint.
 *
 * Enforces strict scalar-parameter semantics (duplicate scalar keys are
 * rejected rather than silently taking the first value), refuses unknown or
 * newer versions rather than coercing them, and rejects conflicting values when
 * both parameters are supplied.
 */
export function resolveCapabilityVersionQuery(
  searchParams: URLSearchParams,
): CapabilityVersionVerdict {
  const versions = searchParams.getAll("version");
  if (versions.length > 1) {
    return {
      ok: false,
      reason: "conflicting_version",
      field: "version",
      detail: "duplicate scalar query parameter 'version'",
    };
  }

  const schemaVersions = searchParams.getAll("schemaVersion");
  if (schemaVersions.length > 1) {
    return {
      ok: false,
      reason: "conflicting_version",
      field: "schemaVersion",
      detail: "duplicate scalar query parameter 'schemaVersion'",
    };
  }

  const schemaVerdict =
    schemaVersions.length === 1
      ? parseCapabilitySchemaVersionValue(schemaVersions[0]!)
      : undefined;
  const versionVerdict =
    versions.length === 1
      ? parseCapabilityVersionAliasValue(versions[0]!)
      : undefined;

  if (schemaVerdict && !schemaVerdict.ok) {
    return schemaVerdict;
  }
  if (versionVerdict && !versionVerdict.ok) {
    return versionVerdict;
  }

  if (
    schemaVerdict?.schemaVersion &&
    versionVerdict?.schemaVersion &&
    schemaVerdict.schemaVersion !== versionVerdict.schemaVersion
  ) {
    return {
      ok: false,
      reason: "conflicting_version",
      field: "schemaVersion",
      detail: "version and schemaVersion query parameters conflict",
    };
  }

  return {
    ok: true,
    schemaVersion:
      schemaVerdict?.schemaVersion ??
      versionVerdict?.schemaVersion ??
      CAPABILITY_SCHEMA_VERSION,
  };
}

/** Top-level shape spec for the public capability discovery document. */
export const CAPABILITY_DOCUMENT_SPEC: ShapeSpec = {
  schemaVersion: {
    type: "string",
    required: true,
    oneOf: SUPPORTED_CAPABILITY_SCHEMA_VERSIONS,
  },
  apiSchemaVersion: {
    type: "integer",
    required: true,
    min: API_SCHEMA_VERSION,
    max: API_SCHEMA_VERSION,
  },
  supportedSchemaVersions: { type: "array", required: true },
  discoveryPath: { type: "string", required: true, oneOf: ["/api/capabilities"] },
  service: { type: "object", required: true },
  network: { type: "object", required: true },
  asset: { type: "object", required: true },
  paymentProtocol: { type: "object", required: true },
  rateLimits: { type: "object", required: true },
  endpoints: { type: "array", required: true },
};
