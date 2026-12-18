/**
 * The proposal review queue.
 *
 * Reads the pending market-creator proposals and moves them through the
 * queued -> in_review -> approved/rejected state machine. It is an operator tool,
 * not a user-facing API, so every handler is gated on the `internal_worker` tier
 * and the shared `CRON_SECRET` — the same pattern as the cron routes. An unset
 * `CRON_SECRET` refuses rather than waving callers through.
 * GET query parameters must be single-valued; repeated keys are rejected instead
 * of silently selecting one occurrence.
 */

import { NextRequest, NextResponse } from "next/server";
import { authorizeRequest } from "@/lib/api/policy";
import { apiError } from "@/lib/api/errors";
import {
  isDbConfigured,
  claimProposalForReview,
  completeProposalReview,
  cancelProposal,
  markProposalDependencyFailed,
  markStaleProposals,
  recordProposalReviewDecision,
  updateProposalReviewStatus,
  listProposalsForReview,
  getProposal,
  getProposalById,
  getProposalBacklogTriage,
  REVIEW_STATUSES,
  type ReviewStatus,
  type MarketProposalRow,
} from "@/lib/db";
import {
  validateSignedWindow,
  validateReviewRevision,
  enrichProposalWithExpiry,
  resolveProposalExpiry,
  resolveProposalExpiryPolicyRevision,
  toCanonicalUtc,
  type ProposalExpiryResolution,
} from "@/lib/signed-window";
import {
  decisionForReviewStatus,
  defaultReasonCodeForDecision,
  isProposalReviewReasonCode,
  type ProposalReviewReasonCode,
} from "@/lib/proposal-review-history";

export const runtime = "nodejs";

const ROUTE = "/api/proposals/review";

/**
 * Normalize a freshness input into the shared observation-freshness shape
 * (see lib/api/schema.ts). Invalid ledgers and timestamps collapse to null and
 * gaps are coerced to a clean string array.
 */
function buildObservationFreshness(input: {
  trustedLedger?: unknown;
  observedAt?: unknown;
  knownGaps?: unknown;
} | null | undefined): { trustedLedger: number | null; observedAt: string | null; knownGaps: string[] } {
  const ledger = input?.trustedLedger;
  const trustedLedger =
    typeof ledger === "number" && Number.isInteger(ledger) && ledger >= 0 ? ledger : null;
  let observedAt: string | null = null;
  const at = input?.observedAt;
  if (typeof at === "string" && at !== "" && !Number.isNaN(Date.parse(at))) {
    observedAt = new Date(at).toISOString();
  } else if (at instanceof Date && !Number.isNaN(at.getTime())) {
    observedAt = at.toISOString();
  }
  const knownGaps = Array.isArray(input?.knownGaps)
    ? (input!.knownGaps as unknown[]).filter((g): g is string => typeof g === "string" && g !== "")
    : [];
  return { trustedLedger, observedAt, knownGaps };
}

function json(data: unknown, status = 200): NextResponse {
  return NextResponse.json(data, { status });
}

function errorResponse(
  message: string,
  status = 400,
  extra: Record<string, unknown> = {},
): NextResponse {
  const { code, ...rest } = extra;
  return json(
    {
      error: {
        ...(typeof code === "string" ? { code } : {}),
        message,
      },
      ...rest,
    },
    status,
  );
}

function expiryEnvelope(expiry: ProposalExpiryResolution): Record<string, unknown> {
  return {
    expiryStatus: expiry.status,
    exists: expiry.exists,
    expired: expiry.expired,
    isExpired: expiry.isExpired,
    effectiveExpiresAt: expiry.effectiveExpiresAt,
    effectiveExpiresAtUtc: expiry.effectiveExpiresAtUtc,
    effectiveExpiry: expiry.effectiveExpiresAtUtc,
    deadlineAtUtc: expiry.deadlineAtUtc,
    reviewWindowExpiresAt: expiry.reviewWindowExpiresAt,
    reviewWindowExpiresAtUtc: expiry.reviewWindowExpiresAtUtc,
    expirySource: expiry.expirySource,
    remainingMs: expiry.remainingMs,
    policyRevision: expiry.policyRevision,
    evaluatedAtUtc: expiry.evaluatedAtUtc,
  };
}

function absentProposalResponse(proposalId: string, nowMs: number): NextResponse {
  const expiry = resolveProposalExpiry(null, { now: nowMs });
  return errorResponse("Proposal not found", 404, {
    code: "proposal_not_found",
    proposalId,
    status: "absent",
    ...expiryEnvelope(expiry),
  });
}

function expiredProposalResponse(
  proposalId: string,
  proposal: Record<string, unknown>,
  expiry: ProposalExpiryResolution,
): NextResponse {
  return errorResponse("Proposal has expired", 409, {
    code: "proposal_expired",
    proposalId,
    status: "expired",
    reviewStatus: proposal.review_status ?? null,
    ...expiryEnvelope(expiry),
  });
}

function invalidTransition(
  message: string,
  proposalId: string,
  existing: Record<string, unknown>,
  expiry: ProposalExpiryResolution,
): NextResponse {
  return errorResponse(message, 409, {
    code: "invalid_state_transition",
    proposalId,
    status: existing.review_status ?? null,
    ...expiryEnvelope(expiry),
  });
}

/**
 * Return a machine-readable `apiError` envelope with the given status.
 *
 * Used for 5xx failures so the client never sees a raw exception message
 * (hostnames, SQL fragments, stack-adjacent detail). The detail is logged
 * server-side instead. The `status` argument is honoured even when it differs
 * from the code's default, so the route's contract is unchanged.
 */
function internalErrorResponse(status = 500): NextResponse {
  const result = apiError("internal_error", "Internal server error");
  return NextResponse.json(result.body, { status, headers: result.headers });
}

async function requireAuth(request: NextRequest): Promise<NextResponse | null> {
  const header = request.headers.get("authorization") ?? "";
  const presented = header.startsWith("Bearer ") ? header.slice(7) : "";
  const auth = await authorizeRequest("internal_worker", {
    route: ROUTE,
    presentedSecret: presented,
    expectedSecret: process.env.CRON_SECRET,
  });
  if (!auth.allowed) {
    const error = auth.error;
    if (!error) return errorResponse("Unauthorized", 401);
    return NextResponse.json(error.body, { status: error.status, headers: error.headers });
  }

  // Validate signed window if window headers or query parameters are present
  const nonce = request.headers.get("x-mimir-nonce") ?? request.headers.get("x-nonce");
  const expiresAtHeader = request.headers.get("x-mimir-expires-at") ?? request.headers.get("x-expires-at");
  const url = new URL(request.url);
  // A repeated window parameter must not silently pick one occurrence.
  if (["nonce", "expiresAt", "expires_at"].some((key) => url.searchParams.getAll(key).length > 1)) {
    return errorResponse("Duplicate query parameters are not allowed", 400);
  }
  const nonceParam = url.searchParams.get("nonce");
  const expiresAtParam = url.searchParams.get("expiresAt") ?? url.searchParams.get("expires_at");

  const effectiveNonce = nonce ?? nonceParam;
  const effectiveExpiresAtRaw = expiresAtHeader ?? expiresAtParam;

  if (effectiveNonce !== null || effectiveExpiresAtRaw !== null) {
    const expiresAt = effectiveExpiresAtRaw ? Number(effectiveExpiresAtRaw) : Number.NaN;
    const windowResult = validateSignedWindow(effectiveNonce, expiresAt);
    if (!windowResult.ok) {
      return json({ error: { message: windowResult.message, code: windowResult.code, field: windowResult.field } }, 400);
    }
  }

  return null;
}

function parseIntParam(raw: string | null): number | undefined {
  if (raw === null || raw === "") return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || Number.isNaN(n)) return undefined;
  return Math.trunc(n);
}

/** Require a non-empty string; returns the trimmed value or null. */
function requireString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Compute the current review revision for a proposal.
 *
 * An unreviewed or queued/in-review proposal is at revision 0.
 * Once a review decision has been recorded (approved, rejected, or decided review),
 * the revision advances to 1. An explicit numeric revision field on the record
 * is preferred when present.
 */
export function getProposalRevision(proposal: MarketProposalRow): number {
  if (typeof (proposal as unknown as { revision?: number }).revision === "number") {
    return (proposal as unknown as { revision?: number }).revision!;
  }
  const isDecided =
    proposal.reviewed_at !== null ||
    proposal.review_status === "approved" ||
    proposal.review_status === "rejected" ||
    (proposal as unknown as { review?: string }).review === "agree" ||
    (proposal as unknown as { review?: string }).review === "disagree";
  return isDecided ? 1 : 0;
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  const denied = await requireAuth(request);
  if (denied) return denied;

  const { searchParams } = new URL(request.url);
  const queryKeys = new Set(searchParams.keys());
  if ([...queryKeys].some((key) => searchParams.getAll(key).length > 1)) {
    return errorResponse("Duplicate query parameters are not allowed", 400);
  }

  if (!isDbConfigured()) {
    return errorResponse("Database not configured", 503);
  }

  const exportType = searchParams.get("export");
  const isTriage =
    exportType === "triage" ||
    searchParams.get("view") === "triage" ||
    searchParams.get("triage") === "true";

  const limitRaw = searchParams.get("limit");
  const offsetRaw = searchParams.get("offset");
  const limit = parseIntParam(limitRaw);
  const offset = parseIntParam(offsetRaw);

  if (isTriage) {
    try {
      const triageExport = await getProposalBacklogTriage({ limit, offset });
      return json(triageExport);
    } catch (err) {
      console.error("[proposals/review] GET triage error:", err);
      return internalErrorResponse(500);
    }
  }

  const proposalIdRaw = searchParams.get("proposalId") ?? searchParams.get("proposal_id");
  const statusRaw = searchParams.get("status");

  let status: ReviewStatus | null = null;
  if (statusRaw !== null && statusRaw !== "") {
    if (!REVIEW_STATUSES.includes(statusRaw as ReviewStatus)) {
      return errorResponse(`Invalid status: ${statusRaw}`, 400);
    }
    status = statusRaw as ReviewStatus;
  }

  try {
    if (proposalIdRaw !== null && proposalIdRaw.trim() !== "") {
      const proposalId = proposalIdRaw.trim();
      const nowMs = Date.now();
      const row = await getProposalById(proposalId);
      if (!row) {
        return absentProposalResponse(proposalId, nowMs);
      }
      const expiry = resolveProposalExpiry(row, { now: nowMs });
      const enriched = enrichProposalWithExpiry(row, { now: nowMs });
      return json({
        proposal: enriched,
        proposals: [enriched],
        proposalId,
        status: row.review_status ?? null,
        ...expiryEnvelope(expiry),
      });
    }

    const result = await listProposalsForReview({ status, limit, offset });
    return json({
      proposals: result.proposals,
      limit: result.limit,
      offset: result.offset,
      policyRevision: result.policyRevision,
      evaluatedAtUtc: result.evaluatedAtUtc,
      freshness: buildObservationFreshness((result as { freshness?: unknown }).freshness as never),
    });
  } catch (err) {
    console.error("[proposals/review] GET error:", err);
    return errorResponse(err instanceof Error ? err.message : "Internal error", 500);
  }
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const denied = await requireAuth(request);
  if (denied) return denied;

  if (!isDbConfigured()) {
    return errorResponse("Database not configured", 503);
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return errorResponse("Invalid JSON body", 400);
  }

  const {
    action,
    proposalId,
    reviewer,
    approve,
    reason,
    nonce,
    expiresAt,
    expectedRevision,
    reasonCode,
    privateNote,
    supersededByProposalId,
  } = (body ?? {}) as {
    action: "claim" | "complete" | "cancel" | "supersede" | "expire" | "mark_stale" | "mark_dependency_failed";
    proposalId?: string;
    reviewer?: string;
    approve?: boolean;
    reason?: string;
    nonce?: unknown;
    expiresAt?: unknown;
    expectedRevision?: unknown;
    expires_at?: unknown;
    reasonCode?: string;
    privateNote?: string;
    supersededByProposalId?: string;
  };

  if (
    typeof body === "object" &&
    body !== null &&
    "expires_at" in body &&
    !("expiresAt" in body)
  ) {
    const b = body as Record<string, unknown>;
    const windowResult = validateSignedWindow(b.nonce, b.expires_at);
    if (!windowResult.ok) {
      return json({ error: { message: windowResult.message, code: windowResult.code, field: windowResult.field } }, 400);
    }
  }

  if (!action) {
    return errorResponse("Missing action", 400);
  }

  if (nonce !== undefined || expiresAt !== undefined) {
    const windowResult = validateSignedWindow(nonce, expiresAt);
    if (!windowResult.ok) {
      const err = apiError(windowResult.code, windowResult.message, { field: windowResult.field });
      return NextResponse.json(err.body, { status: err.status, headers: err.headers });
    }
  }

  if (expectedRevision !== undefined) {
    const formatCheck = validateReviewRevision(expectedRevision);
    if (!formatCheck.ok) {
      const err = apiError(formatCheck.code, formatCheck.message, { field: formatCheck.field });
      return NextResponse.json(err.body, { status: err.status, headers: err.headers });
    }
    if (!proposalId) {
      const err = apiError("invalid_request", "expectedRevision requires proposalId", {
        field: "expectedRevision",
      });
      return NextResponse.json(err.body, { status: err.status, headers: err.headers });
    }
    const currentProposal = await getProposal(proposalId);
    if (!currentProposal) {
      const err = apiError("not_found", `Proposal not found: ${proposalId}`);
      return NextResponse.json(err.body, { status: err.status, headers: err.headers });
    }
    const currentRevision = getProposalRevision(currentProposal);
    const revCheck = validateReviewRevision(expectedRevision, currentRevision);
    if (!revCheck.ok) {
      const err = apiError(revCheck.code, revCheck.message, { field: revCheck.field });
      return NextResponse.json(err.body, { status: err.status, headers: err.headers });
    }
  }

  let validatedReasonCode: ProposalReviewReasonCode | undefined;
  if (reasonCode !== undefined) {
    if (!isProposalReviewReasonCode(reasonCode)) {
      return errorResponse(`Invalid reasonCode: ${reasonCode}`, 400);
    }
    validatedReasonCode = reasonCode;
  }
  if (
    (privateNote !== undefined && typeof privateNote !== "string") ||
    (supersededByProposalId !== undefined && requireString(supersededByProposalId) === null)
  ) {
    return errorResponse("privateNote and supersededByProposalId must be strings", 400);
  }

  try {
    const nowMs = Date.now();
    switch (action) {
      case "claim": {
        if (!proposalId || !reviewer) {
          return errorResponse("claim requires proposalId and reviewer", 400);
        }
        const live = await getProposalById(proposalId);
        if (!live) {
          return absentProposalResponse(proposalId, nowMs);
        }
        const expiry = resolveProposalExpiry(live, { now: nowMs });
        if (expiry.expired) {
          return expiredProposalResponse(proposalId, live, expiry);
        }
        const existing = await getProposal(proposalId);
        if (existing && getProposalRevision(existing) > 0) {
          const err = apiError("conflict", "proposal review revision is stale: review decision already recorded", {
            field: "expectedRevision",
          });
          return NextResponse.json(err.body, { status: err.status, headers: err.headers });
        }
        const ok = await claimProposalForReview(proposalId, reviewer);
        if (!ok) {
          const refreshed = await getProposal(proposalId);
          if (refreshed && getProposalRevision(refreshed) > 0) {
            const err = apiError("conflict", "proposal review revision is stale: review decision already recorded", {
              field: "expectedRevision",
            });
            return NextResponse.json(err.body, { status: err.status, headers: err.headers });
          }
          return invalidTransition("Proposal not available for claim (not queued or already claimed)", proposalId, live, expiry);
        }
        return json({ success: true, proposalId, status: "in_review", ...expiryEnvelope(expiry) });
      }

      case "complete": {
        if (!proposalId || !reviewer || typeof approve !== "boolean") {
          return errorResponse("complete requires proposalId, reviewer, and approve (boolean)", 400);
        }
        const live = await getProposalById(proposalId);
        if (!live) {
          return absentProposalResponse(proposalId, nowMs);
        }
        const expiry = resolveProposalExpiry(live, { now: nowMs });
        if (expiry.expired) {
          return expiredProposalResponse(proposalId, live, expiry);
        }
        const existing = await getProposal(proposalId);
        if (existing && getProposalRevision(existing) > 0) {
          const err = apiError("conflict", "proposal review revision is stale: review decision already recorded", {
            field: "expectedRevision",
          });
          return NextResponse.json(err.body, { status: err.status, headers: err.headers });
        }
        const ok = await completeProposalReview(proposalId, reviewer, approve);
        if (!ok) {
          const refreshed = await getProposal(proposalId);
          if (refreshed && getProposalRevision(refreshed) > 0) {
            const err = apiError("conflict", "proposal review revision is stale: review decision already recorded", {
              field: "expectedRevision",
            });
            return NextResponse.json(err.body, { status: err.status, headers: err.headers });
          }
          return invalidTransition("Proposal not in review by this reviewer", proposalId, live, expiry);
        }
        const decision = approve ? "accepted" : "rejected";
        const effectiveReasonCode = validatedReasonCode ?? defaultReasonCodeForDecision(decision);
        await recordProposalReviewDecision({
          proposalId,
          decision,
          reasonCode: effectiveReasonCode,
          actorId: reviewer,
          privateNote: privateNote ?? reason ?? null,
        });
        return json({
          success: true,
          proposalId,
          status: approve ? "approved" : "rejected",
          decision,
          reasonCode: effectiveReasonCode,
          ...expiryEnvelope(expiry),
        });
      }

      case "cancel": {
        // Authorise exactly one proposal transition. The id and reason are
        // validated as non-empty strings so a malformed or blank request can
        // never reach the state change, and only the named proposal is passed
        // through. Other proposals and delegated spending grants are untouched.
        const targetId = requireString(proposalId);
        const cancelReason = requireString(reason);
        if (!targetId || !cancelReason) {
          return errorResponse("cancel requires proposalId and reason", 400);
        }
        const live = await getProposalById(targetId);
        if (!live) {
          return absentProposalResponse(targetId, nowMs);
        }
        const expiry = resolveProposalExpiry(live, { now: nowMs });
        if (expiry.expired) {
          return expiredProposalResponse(targetId, live, expiry);
        }
        const ok = await cancelProposal(targetId, cancelReason);
        if (!ok) {
          return invalidTransition("Proposal not cancellable (not queued or in_review)", targetId, live, expiry);
        }
        const decision = supersededByProposalId ? "superseded" : "rejected";
        const effectiveReasonCode =
          validatedReasonCode ??
          (supersededByProposalId ? "SUPERSEDED_BY_NEWER_PROPOSAL" : "CANCELLED_BY_OPERATOR");
        await recordProposalReviewDecision({
          proposalId: targetId,
          decision,
          reasonCode: effectiveReasonCode,
          supersededByProposalId: supersededByProposalId ?? null,
          actorId: reviewer ?? null,
          privateNote: privateNote ?? cancelReason,
        });
        return json({
          success: true,
          proposalId: targetId,
          status: "cancelled",
          decision,
          reasonCode: effectiveReasonCode,
          ...expiryEnvelope(expiry),
        });
      }

      case "supersede": {
        const targetId = requireString(proposalId);
        if (!targetId || !supersededByProposalId) {
          return errorResponse("supersede requires proposalId and supersededByProposalId", 400);
        }
        const ok = await cancelProposal(targetId, reason ?? `superseded by ${supersededByProposalId}`);
        if (!ok) {
          return errorResponse("Proposal not superseding-eligible (not queued or in_review)", 409);
        }
        const effectiveReasonCode = validatedReasonCode ?? "SUPERSEDED_BY_NEWER_PROPOSAL";
        await recordProposalReviewDecision({
          proposalId: targetId,
          decision: "superseded",
          reasonCode: effectiveReasonCode,
          supersededByProposalId,
          actorId: reviewer ?? null,
          privateNote: privateNote ?? reason ?? null,
        });
        return json({
          success: true,
          proposalId: targetId,
          status: "cancelled",
          decision: "superseded",
          reasonCode: effectiveReasonCode,
          supersededByProposalId,
        });
      }

      case "expire": {
        const targetId = requireString(proposalId);
        if (!targetId) {
          return errorResponse("expire requires proposalId", 400);
        }
        const effectiveReasonCode = validatedReasonCode ?? "REVIEW_DEADLINE_EXPIRED";
        const ok = await updateProposalReviewStatus(targetId, "stale", {
          failureReason: reason ?? effectiveReasonCode,
        });
        if (!ok) {
          return errorResponse("Proposal not found or could not be expired", 409);
        }
        await recordProposalReviewDecision({
          proposalId: targetId,
          decision: "expired",
          reasonCode: effectiveReasonCode,
          actorId: reviewer ?? null,
          privateNote: privateNote ?? reason ?? null,
        });
        return json({
          success: true,
          proposalId: targetId,
          status: "stale",
          decision: "expired",
          reasonCode: effectiveReasonCode,
        });
      }

      case "mark_dependency_failed": {
        if (!proposalId || !reason) {
          return errorResponse("mark_dependency_failed requires proposalId and reason", 400);
        }
        const live = await getProposalById(proposalId);
        if (!live) {
          return absentProposalResponse(proposalId, nowMs);
        }
        const expiry = resolveProposalExpiry(live, { now: nowMs });
        if (expiry.expired) {
          return expiredProposalResponse(proposalId, live, expiry);
        }
        const ok = await markProposalDependencyFailed(proposalId, reason);
        if (!ok) {
          return invalidTransition("Proposal not in a state that can be marked as dependency_failed", proposalId, live, expiry);
        }
        const effectiveReasonCode = validatedReasonCode ?? "DEPENDENCY_FAILED";
        await recordProposalReviewDecision({
          proposalId,
          decision: "rejected",
          reasonCode: effectiveReasonCode,
          actorId: reviewer ?? null,
          privateNote: privateNote ?? reason,
        });
        return json({
          success: true,
          proposalId,
          status: "dependency_failed",
          decision: "rejected",
          reasonCode: effectiveReasonCode,
          ...expiryEnvelope(expiry),
        });
      }

      case "mark_stale": {
        const nowSeconds = Math.floor(nowMs / 1000);
        const count = await markStaleProposals(nowSeconds);
        return json({
          success: true,
          markedStale: count,
          policyRevision: resolveProposalExpiryPolicyRevision(
            process.env.PROPOSAL_EXPIRY_POLICY_REVISION,
          ),
          evaluatedAtUtc: toCanonicalUtc(nowMs),
        });
      }

      default:
        return errorResponse(`Unknown action: ${action}`, 400);
    }
  } catch (err) {
    console.error("[proposals/review] Error:", err);
    return errorResponse(err instanceof Error ? err.message : "Internal error", 500);
  }
}

export async function PATCH(request: NextRequest): Promise<NextResponse> {
  const denied = await requireAuth(request);
  if (denied) return denied;

  if (!isDbConfigured()) {
    return errorResponse("Database not configured", 503);
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return errorResponse("Invalid JSON body", 400);
  }

  const {
    proposalId,
    status,
    reviewer,
    failureReason,
    nonce,
    expiresAt,
    expectedRevision,
    reasonCode,
    privateNote,
    supersededByProposalId,
  } = (body ?? {}) as {
    proposalId: string;
    status: ReviewStatus;
    reviewer?: string;
    failureReason?: string;
    nonce?: unknown;
    expiresAt?: unknown;
    expectedRevision?: unknown;
    reasonCode?: string;
    privateNote?: string;
    supersededByProposalId?: string;
  };

  if (!proposalId || !status) {
    return errorResponse("Missing proposalId or status", 400);
  }

  if (!REVIEW_STATUSES.includes(status)) {
    return errorResponse(`Invalid status: ${status}`, 400);
  }

  if (nonce !== undefined || expiresAt !== undefined) {
    const windowResult = validateSignedWindow(nonce, expiresAt);
    if (!windowResult.ok) {
      const err = apiError(windowResult.code, windowResult.message, { field: windowResult.field });
      return NextResponse.json(err.body, { status: err.status, headers: err.headers });
    }
  }

  if (expectedRevision !== undefined) {
    const formatCheck = validateReviewRevision(expectedRevision);
    if (!formatCheck.ok) {
      const err = apiError(formatCheck.code, formatCheck.message, { field: formatCheck.field });
      return NextResponse.json(err.body, { status: err.status, headers: err.headers });
    }
    const currentProposal = await getProposal(proposalId);
    if (!currentProposal) {
      const err = apiError("not_found", `Proposal not found: ${proposalId}`);
      return NextResponse.json(err.body, { status: err.status, headers: err.headers });
    }
    const currentRevision = getProposalRevision(currentProposal);
    const revisionCheck = validateReviewRevision(expectedRevision, currentRevision);
    if (!revisionCheck.ok) {
      const err = apiError(revisionCheck.code, revisionCheck.message, { field: revisionCheck.field });
      return NextResponse.json(err.body, { status: err.status, headers: err.headers });
    }
  }

  let validatedReasonCode: ProposalReviewReasonCode | undefined;
  if (reasonCode !== undefined) {
    if (!isProposalReviewReasonCode(reasonCode)) {
      return errorResponse(`Invalid reasonCode: ${reasonCode}`, 400);
    }
    validatedReasonCode = reasonCode;
  }
  if (
    (privateNote !== undefined && typeof privateNote !== "string") ||
    (supersededByProposalId !== undefined && requireString(supersededByProposalId) === null)
  ) {
    return errorResponse("privateNote and supersededByProposalId must be strings", 400);
  }

  try {
    const nowMs = Date.now();
    const live = await getProposalById(proposalId);
    if (!live) {
      return absentProposalResponse(proposalId, nowMs);
    }
    const expiry = resolveProposalExpiry(live, { now: nowMs });
    // Marking an expired proposal stale is the one transition expiry must allow.
    if (expiry.expired && status !== "stale") {
      return expiredProposalResponse(proposalId, live, expiry);
    }

    const ok = await updateProposalReviewStatus(proposalId, status, { reviewer, failureReason });
    if (!ok) {
      const refreshed = await getProposal(proposalId);
      if (refreshed && getProposalRevision(refreshed) > 0) {
        const err = apiError("conflict", "proposal review revision is stale: review decision already recorded", {
          field: "expectedRevision",
        });
        return NextResponse.json(err.body, { status: err.status, headers: err.headers });
      }
      return invalidTransition("Proposal not found or invalid state transition", proposalId, live, expiry);
    }
    const decision = decisionForReviewStatus(status, { supersededByProposalId });
    if (decision) {
      const effectiveReasonCode =
        validatedReasonCode ??
        (status === "dependency_failed"
          ? "DEPENDENCY_FAILED"
          : status === "cancelled" && !supersededByProposalId
            ? "CANCELLED_BY_OPERATOR"
            : defaultReasonCodeForDecision(decision));
      await recordProposalReviewDecision({
        proposalId,
        decision,
        reasonCode: effectiveReasonCode,
        supersededByProposalId: supersededByProposalId ?? null,
        actorId: reviewer ?? null,
        privateNote: privateNote ?? failureReason ?? null,
      });
    }
    const updatedExpiry =
      status === "stale"
        ? resolveProposalExpiry({ ...live, review_status: "stale" }, { now: nowMs })
        : expiry;
    return json({ success: true, proposalId, status, ...expiryEnvelope(updatedExpiry) });
  } catch (err) {
    console.error("[proposals/review] PATCH Error:", err);
    return errorResponse(err instanceof Error ? err.message : "Internal error", 500);
  }
}
