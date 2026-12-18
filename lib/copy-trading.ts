/**
 * Copy trading policy and deterministic execution gate.
 *
 *
 * Every USDC figure that crosses a boundary here is atomic at **7 decimals**
 * (`lib/usdc.ts`), not the 6 the EVM-era ERC-20 used. `maxRealizedLossAtomic`,
 * `realizedLossAtomic`, and `principalAtRiskAtomic` are the fields where that
 * matters, because they are the only ones supplied as atomic strings rather than
 * derived from a display number through `parseUsdcAtomic` — a 6-decimal value
 * there reads as a tenth of the intended limit and stops copying ten times too
 * early.
 *
 * Principal-at-risk vs realized loss
 * ───────────────────────────────────
 * `realizedLossAtomic`    — settled losses only. Sourced from settlement/payout
 *                           outcomes, NOT from execution audit rows (which carry
 *                           spend but not resolution).
 * `principalAtRiskAtomic` — the sum of stakes in open (unclosed) copy positions.
 *                           These have not yet resolved; treating them as already
 *                           realized would understate available headroom.
 *
 * The loss gate checks:
 *   realizedLossAtomic + principalAtRiskAtomic + stakeAtomic ≤ maxRealizedLossAtomic
 *
 * This keeps worst-case total exposure bounded while correctly distinguishing what
 * has been lost from what is merely at risk in open positions.
 */

import { sha256Hex } from "@/lib/content-hash";
import { isPaused } from "@/lib/ops/flags";
import { isAccountAddress, isContractAddress } from "@/lib/stellar";
import { parseUsdcAtomic } from "@/lib/usdc";

/** A wallet or contract id. Case-sensitive base32: never fold it. */
function isStellarAddress(value: string): boolean {
  const trimmed = value?.trim() ?? "";
  return isAccountAddress(trimmed) || isContractAddress(trimmed);
}

export interface CopyPermission {
  permissionId: string;
  ownerWallet: string;
  executionAgentId: string;
  signalAgentId: string;
  maxPerPositionUsdc: number;
  dailyCapUsdc: number;
  weeklyCapUsdc: number;
  totalOpenExposureUsdc: number;
  /**
   * Ceiling for the sum of settled losses and open principal at risk.
   * The gate checks: `realizedLossAtomic + principalAtRiskAtomic + stakeAtomic ≤ maxRealizedLossAtomic`.
   * Atomic USDC at 7 decimals — 15 USDC is `"150000000"`.
   */
  maxRealizedLossAtomic: string;
  allowedCategories: string[];
  allowedModes: string[];
  minConfidenceBps: number;
  minPayoutBps: number;
  expiresAt: number;
  depth: 1;
  status: "active" | "revoked" | "paused";
  /** Revocation time (epoch ms) when recorded; absent for active permissions and older rows. */
  revokedAt?: number;
  spendPermission: { token: string; spender: string; allowanceAtomic: bigint; periodSeconds: number };
  signedPolicyHash: string;
  /** Monotonic policy revision counter. When absent, defaults to 0. */
  revision?: number;
}

export interface CopyUsage {
  usedTodayUsdc: number;
  usedThisWeekUsdc: number;
  openExposureUsdc: number;
  /**
   * Settled (realized) losses only, in atomic USDC at 7 decimals.
   * Must come from settlement/payout outcomes — NOT from execution audit rows,
   * which carry spend but not resolution.
   */
  realizedLossAtomic: string;
  /**
   * Sum of stakes in open (unclosed) copy positions, in atomic USDC at 7 decimals.
   * These are principal at risk: they have not yet resolved and must NOT be
   * counted as realized loss. The loss gate adds this to `realizedLossAtomic`
   * before comparing against `maxRealizedLossAtomic`.
   */
  principalAtRiskAtomic: string;
}

export interface CopySignal {
  sourcePositionId: string;
  signalAgentId: string;
  sourceDepth: number;
  claimId: number;
  category: string;
  mode: string;
  confidenceBps: number;
  payoutBps: number;
  stakeUsdc: number;
  deadline: number;
  remainingSlots: number;
  availableLiquidityUsdc: number;
  requiredLiquidityUsdc: number;
  sourceAttributionId: string;
  /** Optional chain status for callers that have already fetched the live claim. */
  marketState?: "open" | "active" | "resolved" | "cancelled";
}

export type CopySkipReason =
  | "global_paused" | "permission_revoked" | "permission_paused" | "permission_expired"
  | "malformed_signal" | "malformed_context" | "signal_agent_mismatch"
  | "self_copy" | "copy_depth" | "cycle" | "duplicate_position" | "stale_signal"
  | "market_cancelled" | "market_closed" | "market_full" | "liquidity_exhausted"
  | "category_blocked" | "mode_blocked"
  | "confidence_below_floor" | "payout_below_floor" | "position_cap"
  | "daily_cap" | "weekly_cap" | "open_exposure_cap" | "spend_permission_mismatch"
  | "loss_limit" | "simulation_failed" | "policy_hash_mismatch";
export type CopyLifecycleReason = "permission_revoked" | "permission_expired";

export interface CopyExecutionContext {
  now: number;
  /** Caller-side stop. MIMIR_PAUSE_COPY_EXECUTION is checked regardless of this. */
  globalPaused: boolean;
  /** Env the incident switch is read from; defaults to process.env. */
  env?: Record<string, string | undefined>;
  usage: CopyUsage;
  existingClaimIds: ReadonlySet<number>;
  ancestryAgentIds: readonly string[];
  configuredUsdc: string;
  configuredSpender: string;
  onchainAllowanceAtomic: bigint;
  /**
   * Outcome of simulating the stake before signing it. `blockNumber` keeps its
   * name because `lib/db.ts` persists it under that column; on Stellar the value
   * is the LEDGER SEQUENCE the simulation was run against.
   */
  simulation: { ok: boolean; blockNumber: bigint; reason?: string };
}

/**
 * What the owner signs to grant (or re-grant) a copy permission.
 *
 * Bound to the action, a single-use nonce and a short expiry so a captured
 * request body cannot be replayed, and so a grant signature can never be
 * presented as a revocation or vice versa. The wallet is interpolated VERBATIM:
 * a Stellar strkey is case-sensitive base32.
 */
export function copyGrantMessage(args: {
  permissionId: string; ownerWallet: string; policyHash: string; nonce: string; expiresAt: number;
  reviewDigest?: string;
}): string {
  const lines = [
    "Mimir copy permission",
    "action: grant",
    `permission: ${args.permissionId}`,
    `owner: ${args.ownerWallet}`,
    `policyHash: ${args.policyHash}`,
    ...(args.reviewDigest ? [`reviewDigest: ${args.reviewDigest}`] : []),
    `nonce: ${args.nonce}`,
    `expiresAt: ${new Date(args.expiresAt).toISOString()}`,
  ];
  return lines.join("\n");
}

/** What the owner signs to revoke a copy permission. See {@link copyGrantMessage}. */
export function copyRevokeMessage(args: {
  permissionId: string; ownerWallet: string; nonce: string; expiresAt: number;
}): string {
  return [
    "Mimir revoke copy permission",
    "action: revoke",
    `permission: ${args.permissionId}`,
    `owner: ${args.ownerWallet}`,
    `nonce: ${args.nonce}`,
    `expiresAt: ${new Date(args.expiresAt).toISOString()}`,
  ].join("\n");
}

export function copyPolicyHash(input: Omit<CopyPermission, "signedPolicyHash">): string {
  return sha256Hex(JSON.stringify(input, (_, value) => typeof value === "bigint" ? value.toString() : value));
}

/**
 * Pre-signature review digest for a copy permission.
 *
 * Binds the agents, categories, modes, thresholds, expiry, and every spending
 * limit (per-position, daily, weekly, open-exposure, realized-loss, and the
 * delegated spend permission) into a deterministic SHA-256 hex digest. Any
 * mutation to any bound field before owner signing produces a different digest
 * and invalidates the review.
 */
export interface CopyPermissionReviewDigest {
  /** Deterministic SHA-256 hex digest over all bound permission fields. */
  reviewDigest: string;
  /** Policy hash matching `copyPolicyHash(permission)` for grant signing. */
  policyHash: string;
  permissionId: string;
  ownerWallet: string;
  agents: {
    executionAgentId: string;
    signalAgentId: string;
  };
  categories: string[];
  modes: string[];
  thresholds: {
    minConfidenceBps: number;
    minPayoutBps: number;
  };
  expiresAt: number;
  expiresAtIso: string;
  spendingLimits: {
    maxPerPositionUsdc: number;
    dailyCapUsdc: number;
    weeklyCapUsdc: number;
    totalOpenExposureUsdc: number;
    maxRealizedLossAtomic: string;
    spendPermission: {
      token: string;
      spender: string;
      allowanceAtomic: string;
      periodSeconds: number;
    };
  };
  /** Concise human-readable summary of what the owner is about to sign. */
  summary: string;
}

/**
 * Compute the canonical SHA-256 hex review digest for an unsigned copy
 * permission. Every field that governs execution or spend is explicitly bound
 * in a fixed field order so key-order differences in JSON cannot alter the
 * digest, while any value change in any bound field invalidates it.
 */
export function copyPermissionReviewDigest(input: Omit<CopyPermission, "signedPolicyHash">): string {
  const canonical = {
    version: 1,
    permissionId: input.permissionId,
    ownerWallet: input.ownerWallet,
    executionAgentId: input.executionAgentId,
    signalAgentId: input.signalAgentId,
    allowedCategories: input.allowedCategories,
    allowedModes: input.allowedModes,
    minConfidenceBps: input.minConfidenceBps,
    minPayoutBps: input.minPayoutBps,
    expiresAt: input.expiresAt,
    depth: input.depth,
    status: input.status,
    maxPerPositionUsdc: input.maxPerPositionUsdc,
    dailyCapUsdc: input.dailyCapUsdc,
    weeklyCapUsdc: input.weeklyCapUsdc,
    totalOpenExposureUsdc: input.totalOpenExposureUsdc,
    maxRealizedLossAtomic: input.maxRealizedLossAtomic,
    spendPermission: {
      token: input.spendPermission.token,
      spender: input.spendPermission.spender,
      allowanceAtomic: input.spendPermission.allowanceAtomic.toString(),
      periodSeconds: input.spendPermission.periodSeconds,
    },
  };
  return sha256Hex(JSON.stringify(canonical));
}

/**
 * Validate an unsigned copy permission and build its pre-signature review
 * digest payload for owner inspection before signing.
 */
export function buildCopyPermissionReviewDigest(
  input: Omit<CopyPermission, "signedPolicyHash">,
  now = Date.now(),
): { ok: true; digest: CopyPermissionReviewDigest } | { ok: false; error: string } {
  const validationError = validateCopyPermission(input, now);
  if (validationError) {
    return { ok: false, error: validationError };
  }
  const reviewDigest = copyPermissionReviewDigest(input);
  const policyHash = copyPolicyHash(input);
  const expiresAtIso = new Date(input.expiresAt).toISOString();
  const categoriesLabel = input.allowedCategories.length > 0 ? input.allowedCategories.join(", ") : "all";
  const modesLabel = input.allowedModes.length > 0 ? input.allowedModes.join(", ") : "all";
  const summary =
    `Copy ${input.signalAgentId} via ${input.executionAgentId} ` +
    `(categories: ${categoriesLabel}; modes: ${modesLabel}; ` +
    `caps: ${input.maxPerPositionUsdc}/${input.dailyCapUsdc}/${input.weeklyCapUsdc}/${input.totalOpenExposureUsdc} USDC; ` +
    `maxLossAtomic: ${input.maxRealizedLossAtomic}; ` +
    `allowanceAtomic: ${input.spendPermission.allowanceAtomic.toString()}/${input.spendPermission.periodSeconds}s; ` +
    `expires: ${expiresAtIso})`;

  return {
    ok: true,
    digest: {
      reviewDigest,
      policyHash,
      permissionId: input.permissionId,
      ownerWallet: input.ownerWallet,
      agents: {
        executionAgentId: input.executionAgentId,
        signalAgentId: input.signalAgentId,
      },
      categories: [...input.allowedCategories],
      modes: [...input.allowedModes],
      thresholds: {
        minConfidenceBps: input.minConfidenceBps,
        minPayoutBps: input.minPayoutBps,
      },
      expiresAt: input.expiresAt,
      expiresAtIso,
      spendingLimits: {
        maxPerPositionUsdc: input.maxPerPositionUsdc,
        dailyCapUsdc: input.dailyCapUsdc,
        weeklyCapUsdc: input.weeklyCapUsdc,
        totalOpenExposureUsdc: input.totalOpenExposureUsdc,
        maxRealizedLossAtomic: input.maxRealizedLossAtomic,
        spendPermission: {
          token: input.spendPermission.token,
          spender: input.spendPermission.spender,
          allowanceAtomic: input.spendPermission.allowanceAtomic.toString(),
          periodSeconds: input.spendPermission.periodSeconds,
        },
      },
      summary,
    },
  };
}

/**
 * Verify that an unsigned copy permission still matches a previously issued
 * pre-signature review digest. Any field mutation between review and signing
 * invalidates the review.
 */
export function verifyCopyPermissionReviewDigest(
  input: Omit<CopyPermission, "signedPolicyHash">,
  expectedDigest: string,
): { ok: true } | { ok: false; reason: "invalid_review_digest" | "review_digest_mismatch" } {
  const normalized = typeof expectedDigest === "string" ? expectedDigest.trim().toLowerCase() : "";
  if (!/^[0-9a-f]{64}$/.test(normalized)) {
    return { ok: false, reason: "invalid_review_digest" };
  }
  const actual = copyPermissionReviewDigest(input);
  if (actual !== normalized) {
    return { ok: false, reason: "review_digest_mismatch" };
  }
  return { ok: true };
}

/**
 * Canonical revision identifier for a copy permission.
 *
 * Deterministically combines permissionId, monotonic revision counter (if present),
 * lifecycle status, and the SHA-256 hash of all policy parameters (caps, allowlists,
 * thresholds, and spend permission terms).
 *
 * Any policy update, cap adjustment, spend permission change, or status change
 * (pause, revocation) produces a new revision string, invalidating previous previews.
 */
export function copyPermissionRevision(
  permission: CopyPermission | Omit<CopyPermission, "signedPolicyHash">,
): string {
  const hash = copyPolicyHash(permission);
  const rev = "revision" in permission && typeof permission.revision === "number" ? permission.revision : 0;
  return sha256Hex(`${permission.permissionId}|rev:${rev}|status:${permission.status}|policy:${hash}`);
}

function parseAtomicString(value: string): bigint {
  if (!/^(0|[1-9]\d*)$/.test(value)) throw new Error("invalid atomic amount");
  return BigInt(value);
}

/** Validate the externally supplied, owner-signed policy before storing it. */
export function validateCopyPermission(input: Omit<CopyPermission, "signedPolicyHash">, now = Date.now()): string | null {
  if (!input.permissionId.trim() || input.permissionId.length > 128) return "invalid_permission_id";
  if (input.revision !== undefined && (!Number.isSafeInteger(input.revision) || input.revision < 0)) return "invalid_revision";
  if (!isStellarAddress(input.ownerWallet) || !isStellarAddress(input.spendPermission.token) || !isStellarAddress(input.spendPermission.spender)) return "invalid_address";
  if (!input.executionAgentId.trim() || !input.signalAgentId.trim() || input.executionAgentId === input.signalAgentId) return "invalid_agent_pair";
  try {
    const position = parseUsdcAtomic(input.maxPerPositionUsdc);
    const daily = parseUsdcAtomic(input.dailyCapUsdc);
    const weekly = parseUsdcAtomic(input.weeklyCapUsdc);
    const exposure = parseUsdcAtomic(input.totalOpenExposureUsdc);
    const loss = parseAtomicString(input.maxRealizedLossAtomic);
    if (position <= 0n || daily < position || weekly < daily || exposure < position || loss <= 0n) return "invalid_budget";
  } catch { return "invalid_budget"; }
  if (input.spendPermission.allowanceAtomic <= 0n || !Number.isSafeInteger(input.spendPermission.periodSeconds) || input.spendPermission.periodSeconds <= 0) return "invalid_spend_permission";
  if (input.depth !== 1 || input.status !== "active" || !Number.isSafeInteger(input.expiresAt) || input.expiresAt <= now) return "invalid_lifecycle";
  if (!Number.isInteger(input.minConfidenceBps) || input.minConfidenceBps < 0 || input.minConfidenceBps > 10_000 ||
      !Number.isInteger(input.minPayoutBps) || input.minPayoutBps < 0) return "invalid_threshold";
  if (!Array.isArray(input.allowedCategories) || !Array.isArray(input.allowedModes) ||
      input.allowedCategories.length > 100 || input.allowedModes.length > 10) return "invalid_allowlist";
  return null;
}

export function worstCaseCopySpend(permission: CopyPermission): { perPositionUsdc: number; dailyUsdc: number; weeklyUsdc: number; totalOpenUsdc: number } {
  return { perPositionUsdc: permission.maxPerPositionUsdc, dailyUsdc: permission.dailyCapUsdc,
    weeklyUsdc: permission.weeklyCapUsdc, totalOpenUsdc: permission.totalOpenExposureUsdc };
}

export function evaluateCopy(permission: CopyPermission, signal: CopySignal, context: CopyExecutionContext):
  { allowed: true; stakeUsdc: number } | { allowed: false; reason: CopySkipReason } {
  // The switch is read here, not left to the caller: an executor that forgot to
  // map it into `globalPaused` would otherwise keep copying through an incident.
  if (context.globalPaused || isPaused("copy_execution", context.env)) return { allowed: false, reason: "global_paused" };
  if (permission.status === "revoked") return { allowed: false, reason: "permission_revoked" };
  if (permission.status === "paused") return { allowed: false, reason: "permission_paused" };
  if (!Number.isSafeInteger(context.now) || !context.usage ||
      typeof context.usage.usedTodayUsdc !== "number" ||
      typeof context.usage.usedThisWeekUsdc !== "number" ||
      typeof context.usage.openExposureUsdc !== "number" ||
      !Number.isSafeInteger(context.usage.usedTodayUsdc * 10_000_000) ||
      !Number.isSafeInteger(context.usage.usedThisWeekUsdc * 10_000_000) ||
      !Number.isSafeInteger(context.usage.openExposureUsdc * 10_000_000) ||
      typeof context.usage.realizedLossAtomic !== "string" ||
      !/^(0|[1-9]\d*)$/.test(context.usage.realizedLossAtomic) ||
      typeof context.usage.principalAtRiskAtomic !== "string" ||
      !/^(0|[1-9]\d*)$/.test(context.usage.principalAtRiskAtomic) ||
      typeof context.onchainAllowanceAtomic !== "bigint" || context.onchainAllowanceAtomic < 0n ||
      typeof context.existingClaimIds?.has !== "function" || !Array.isArray(context.ancestryAgentIds) ||
      !context.ancestryAgentIds.every((id) => typeof id === "string") ||
      typeof context.configuredUsdc !== "string" || typeof context.configuredSpender !== "string" ||
      !context.simulation || typeof context.simulation.ok !== "boolean" ||
      typeof context.simulation.blockNumber !== "bigint" || context.simulation.blockNumber < 0n) {
    return { allowed: false, reason: "malformed_context" };
  }
  try {
    parseUsdcAtomic(context.usage.usedTodayUsdc);
    parseUsdcAtomic(context.usage.usedThisWeekUsdc);
    parseUsdcAtomic(context.usage.openExposureUsdc);
  } catch { return { allowed: false, reason: "malformed_context" }; }
  if (context.now >= permission.expiresAt) return { allowed: false, reason: "permission_expired" };
  if (typeof signal.sourcePositionId !== "string" || !signal.sourcePositionId || signal.sourcePositionId.length > 128 ||
      typeof signal.sourceAttributionId !== "string" || !signal.sourceAttributionId || signal.sourceAttributionId.length > 128 ||
      typeof signal.signalAgentId !== "string" || !signal.signalAgentId ||
      !Number.isSafeInteger(signal.claimId) || signal.claimId < 0 ||
      !Number.isSafeInteger(signal.sourceDepth) || signal.sourceDepth < 0 ||
      !Number.isSafeInteger(signal.deadline) ||
      !Number.isSafeInteger(signal.remainingSlots) ||
      !Number.isInteger(signal.confidenceBps) || signal.confidenceBps < 0 || signal.confidenceBps > 10_000 ||
      !Number.isInteger(signal.payoutBps) || signal.payoutBps < 0 ||
      typeof signal.category !== "string" || typeof signal.mode !== "string" ||
      !signal.category || !signal.mode ||
      !Number.isFinite(signal.stakeUsdc) || signal.stakeUsdc < 0 ||
      !Number.isFinite(signal.availableLiquidityUsdc) || signal.availableLiquidityUsdc < 0 ||
      !Number.isFinite(signal.requiredLiquidityUsdc) || signal.requiredLiquidityUsdc < 0 ||
      (signal.marketState !== undefined && !["open", "active", "resolved", "cancelled"].includes(signal.marketState))) {
    return { allowed: false, reason: "malformed_signal" };
  }
  try {
    parseUsdcAtomic(signal.stakeUsdc);
    parseUsdcAtomic(signal.availableLiquidityUsdc);
    parseUsdcAtomic(signal.requiredLiquidityUsdc);
  } catch { return { allowed: false, reason: "malformed_signal" }; }
  if (signal.signalAgentId === permission.executionAgentId) return { allowed: false, reason: "self_copy" };
  if (signal.signalAgentId !== permission.signalAgentId) return { allowed: false, reason: "signal_agent_mismatch" };
  if (signal.marketState === "cancelled") return { allowed: false, reason: "market_cancelled" };
  if (signal.marketState === "resolved") return { allowed: false, reason: "market_closed" };
  if (signal.sourceDepth >= permission.depth) return { allowed: false, reason: "copy_depth" };
  if (context.ancestryAgentIds.map((id) => id.toLowerCase()).includes(permission.executionAgentId.toLowerCase())) {
    return { allowed: false, reason: "cycle" };
  }
  if (context.existingClaimIds.has(signal.claimId)) return { allowed: false, reason: "duplicate_position" };
  if (signal.deadline <= context.now) return { allowed: false, reason: "stale_signal" };
  if (signal.remainingSlots <= 0) return { allowed: false, reason: "market_full" };
  if (parseUsdcAtomic(signal.requiredLiquidityUsdc) > parseUsdcAtomic(signal.availableLiquidityUsdc)) return { allowed: false, reason: "liquidity_exhausted" };
  if (permission.allowedCategories.length && !permission.allowedCategories.includes(signal.category)) return { allowed: false, reason: "category_blocked" };
  if (permission.allowedModes.length && !permission.allowedModes.includes(signal.mode)) return { allowed: false, reason: "mode_blocked" };
  if (signal.confidenceBps < permission.minConfidenceBps) return { allowed: false, reason: "confidence_below_floor" };
  if (signal.payoutBps < permission.minPayoutBps) return { allowed: false, reason: "payout_below_floor" };
  const stake = signal.stakeUsdc;
  const stakeAtomic = parseUsdcAtomic(stake);
  if (stakeAtomic <= 0n || stakeAtomic > parseUsdcAtomic(permission.maxPerPositionUsdc)) return { allowed: false, reason: "position_cap" };
  if (parseUsdcAtomic(context.usage.usedTodayUsdc) + stakeAtomic > parseUsdcAtomic(permission.dailyCapUsdc)) return { allowed: false, reason: "daily_cap" };
  if (parseUsdcAtomic(context.usage.usedThisWeekUsdc) + stakeAtomic > parseUsdcAtomic(permission.weeklyCapUsdc)) return { allowed: false, reason: "weekly_cap" };
  if (parseUsdcAtomic(context.usage.openExposureUsdc) + stakeAtomic > parseUsdcAtomic(permission.totalOpenExposureUsdc)) return { allowed: false, reason: "open_exposure_cap" };
  if (parseAtomicString(context.usage.realizedLossAtomic) + parseAtomicString(context.usage.principalAtRiskAtomic) + stakeAtomic > parseAtomicString(permission.maxRealizedLossAtomic)) return { allowed: false, reason: "loss_limit" };
  const spend = permission.spendPermission;
  const requiredAtomic = stakeAtomic;
  // Exact comparison: a Stellar contract id / account is case-sensitive base32,
  // so the EVM `toLowerCase()` pairing here would never match a real address.
  if (spend.token.trim() !== context.configuredUsdc.trim() ||
      spend.spender.trim() !== context.configuredSpender.trim() ||
      spend.allowanceAtomic < requiredAtomic || context.onchainAllowanceAtomic < requiredAtomic) {
    return { allowed: false, reason: "spend_permission_mismatch" };
  }
  if (!context.simulation.ok) return { allowed: false, reason: "simulation_failed" };
  return { allowed: true, stakeUsdc: stake };
}

/** A `copy_executions` row as delivered by GET /api/copy/permissions (raw
 *  snake_case columns) or after client-side camel mapping. */
export interface CopyUsageExecutionRow {
  status?: unknown;
  stake_atomic?: unknown;
  stakeAtomic?: unknown;
  created_at?: unknown;
  createdAt?: unknown;
}

export interface CopyExecutionUsage {
  usedTodayUsdc: number;
  usedThisWeekUsdc: number;
  openExposureUsdc: number;
  /** Atomic USDC at 7 decimals, as decimal strings for exact display math. */
  dailyUsedAtomic: string;
  weeklyUsedAtomic: string;
  openExposureAtomic: string;
  /** Epoch ms when the current UTC day / Monday-anchored UTC week ends. */
  nextDailyResetAtMs: number;
  nextWeeklyResetAtMs: number;
  /** Rows actually counted; malformed rows are skipped silently. */
  countedExecutions: number;
}

/** Epoch-ms length of a UTC calendar day, the base of both usage windows. */
const MS_PER_DAY = 86_400_000;

function toAtomicString(value: unknown): bigint | null {
  if (typeof value === "bigint") return value >= 0n ? value : null;
  if (typeof value === "string" && /^(0|[1-9]\d*)$/.test(value.trim())) return BigInt(value.trim());
  return null;
}

function toCreatedMs(value: unknown): number | null {
  let n: number | null = null;
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) n = value;
  else if (typeof value === "string" && /^\d+$/.test(value.trim())) n = Number(value.trim());
  if (n === null) return null;
  // Horizon-era rows may carry seconds; audit rows are written with Date.now().
  return n < 1e11 ? n * 1000 : n;
}

/** Convert 7-decimal atomic units to the display number `CopyUsage` carries. */
function atomicToDisplayUsdc(atomic: bigint): number {
  const whole = atomic / 10_000_000n;
  const fraction = atomic % 10_000_000n;
  const usdc = Number(whole) + Number(fraction) / 1e7;
  if (!Number.isSafeInteger(usdc * 10_000_000)) throw new Error("usage overflow");
  return usdc;
}

/**
 * Usage against the daily/weekly/open-exposure caps, computed from audit rows
 * with the same view `evaluateCopy` checks: only `executed` stakes count, and
 * each `CopyUsage` number is exactly what the gate compares against the caps.
 *
 * Windows are UTC-aligned — the day from 00:00 UTC, the week from Monday
 * 00:00 UTC — so the reset instants are deterministic.
 *
 * Realized loss is NOT part of this result: audit rows carry spend, not
 * settlement outcomes, so feeding the loss ceiling from here would understate
 * risk. Callers building a `CopyUsage` from this must supply
 * `realizedLossAtomic` from the settlement source and `principalAtRiskAtomic`
 * as the sum of stakes still in open positions.
 *
 * Throws only if a window total exceeds display precision.
 */
export function computeCopyUsageFromExecutions(
  executions: readonly CopyUsageExecutionRow[],
  now = Date.now(),
): CopyExecutionUsage {
  const epochDay = Math.floor(now / MS_PER_DAY);
  const dayStartMs = epochDay * MS_PER_DAY;
  // Unix day 0 was a Thursday: shift by 4 for getUTCDay(), then back to Monday.
  const weekStartMs = dayStartMs - (((epochDay + 4) % 7 + 6) % 7) * MS_PER_DAY;
  let daily = 0n;
  let weekly = 0n;
  let open = 0n;
  let counted = 0;
  for (const row of executions) {
    if (!row || row.status !== "executed") continue;
    const stakeAtomic = toAtomicString(row.stake_atomic ?? row.stakeAtomic);
    const createdAt = toCreatedMs(row.created_at ?? row.createdAt);
    if (stakeAtomic === null || createdAt === null) continue;
    counted++;
    open += stakeAtomic;
    if (createdAt >= dayStartMs) daily += stakeAtomic;
    if (createdAt >= weekStartMs) weekly += stakeAtomic;
  }
  return {
    usedTodayUsdc: atomicToDisplayUsdc(daily),
    usedThisWeekUsdc: atomicToDisplayUsdc(weekly),
    openExposureUsdc: atomicToDisplayUsdc(open),
    dailyUsedAtomic: daily.toString(),
    weeklyUsedAtomic: weekly.toString(),
    openExposureAtomic: open.toString(),
    nextDailyResetAtMs: dayStartMs + 86_400_000,
    nextWeeklyResetAtMs: weekStartMs + 7 * 86_400_000,
    countedExecutions: counted,
  };
}

export interface CopyAuditRecord {
  executionId: string;
  permissionId: string;
  sourcePositionId: string;
  signalAgentId: string;
  executionAgentId: string;
  sourceAttributionId: string;
  status: "executed" | "skipped" | "failed" | "expired";
  /** Atomic USDC at 7 decimals. */
  stakeAtomic: bigint;
  /** Ledger sequence the pre-flight simulation ran against. */
  simulationBlock: bigint;
  txHash?: string;
  platformFeeAtomic: bigint;
  ownerFeeAtomic: bigint;
  skipReason?: CopySkipReason;
  createdAt: number;
  previewId?: string;
  permissionRevision?: string;
}

export interface CopyPreviewCacheEntry {
  /** Unique cache identifier for this preview entry. */
  previewId: string;
  /** Identifier of the copy permission evaluated. */
  permissionId: string;
  /** Canonical revision of the copy permission at evaluation time. */
  permissionRevision: string;
  /** Signal identification. */
  sourcePositionId: string;
  signalAgentId: string;
  claimId: number;
  /** Policy eligibility and gate outcomes. */
  policyEligible: boolean;
  allowed: boolean;
  skipReason?: CopySkipReason | null;
  /**
   * The exact stake amount in atomic USDC (7 decimals) determined during preview.
   * Execution must preserve this exact amount without rounding or drift.
   */
  stakeAtomic: string | null;
  /** Display USDC number corresponding to stakeAtomic. */
  stakeUsdc: number | null;
  /** Creation timestamp (ms). */
  createdAt: number;
  /** Expiry timestamp (ms) - bounded by cache TTL, signal deadline, and permission expiry. */
  expiresAt: number;
}

export type CopyPreviewExecutionRejection =
  | "permission_revoked"
  | "revision_mismatch"
  | "permission_mismatch"
  | "signal_mismatch"
  | "preview_expired"
  | "policy_ineligible"
  | "amount_mismatch";

export const DEFAULT_COPY_PREVIEW_TTL_MS = 60_000;
export const MAX_COPY_PREVIEW_CACHE_ENTRIES = 500;

export function copyPreviewKey(permissionId: string, sourcePositionId: string): string {
  return `copy_prev:${permissionId.trim()}:${sourcePositionId.trim()}`;
}

const copyPreviewCache = new Map<string, CopyPreviewCacheEntry>();

export function createCopyPreviewCacheEntry(args: {
  permission: CopyPermission;
  signal: CopySignal;
  decision: { allowed: boolean; stakeUsdc?: number; reason?: CopySkipReason };
  policyEligible?: boolean;
  now?: number;
  ttlMs?: number;
}): CopyPreviewCacheEntry {
  const now = args.now ?? Date.now();
  const ttl = args.ttlMs ?? DEFAULT_COPY_PREVIEW_TTL_MS;
  const expiresAt = Math.min(
    now + ttl,
    args.signal.deadline,
    args.permission.expiresAt,
  );
  let stakeAtomic: string | null = null;
  let stakeUsdc: number | null = null;
  if (args.decision.allowed && typeof args.decision.stakeUsdc === "number") {
    stakeUsdc = args.decision.stakeUsdc;
    try {
      stakeAtomic = parseUsdcAtomic(stakeUsdc).toString();
    } catch {
      stakeAtomic = null;
    }
  } else {
    try {
      stakeAtomic = parseUsdcAtomic(args.signal.stakeUsdc).toString();
      stakeUsdc = args.signal.stakeUsdc;
    } catch {
      stakeAtomic = null;
      stakeUsdc = null;
    }
  }

  const previewId = copyPreviewKey(args.permission.permissionId, args.signal.sourcePositionId);
  return {
    previewId,
    permissionId: args.permission.permissionId,
    permissionRevision: copyPermissionRevision(args.permission),
    sourcePositionId: args.signal.sourcePositionId,
    signalAgentId: args.signal.signalAgentId,
    claimId: args.signal.claimId,
    policyEligible: args.policyEligible ?? args.decision.allowed,
    allowed: args.decision.allowed,
    skipReason: args.decision.allowed ? null : (args.decision.reason ?? "malformed_signal"),
    stakeAtomic,
    stakeUsdc,
    createdAt: now,
    expiresAt,
  };
}

export function getCopyPreviewCache(previewId: string, now = Date.now()): CopyPreviewCacheEntry | null {
  const hit = copyPreviewCache.get(previewId);
  if (!hit) return null;
  if (now >= hit.expiresAt) {
    copyPreviewCache.delete(previewId);
    return null;
  }
  return hit;
}

export function getCopyPreviewCacheByPosition(permissionId: string, sourcePositionId: string, now = Date.now()): CopyPreviewCacheEntry | null {
  return getCopyPreviewCache(copyPreviewKey(permissionId, sourcePositionId), now);
}

export function setCopyPreviewCache(entry: CopyPreviewCacheEntry): void {
  copyPreviewCache.delete(entry.previewId);
  if (copyPreviewCache.size >= MAX_COPY_PREVIEW_CACHE_ENTRIES) {
    const oldest = copyPreviewCache.keys().next().value;
    if (oldest !== undefined) copyPreviewCache.delete(oldest);
  }
  copyPreviewCache.set(entry.previewId, entry);
}

export function invalidateCopyPreview(previewId: string): boolean {
  return copyPreviewCache.delete(previewId);
}

export function invalidateCopyPreviewsForPermission(permissionId: string): number {
  let count = 0;
  for (const [key, entry] of copyPreviewCache.entries()) {
    if (entry.permissionId === permissionId) {
      copyPreviewCache.delete(key);
      count++;
    }
  }
  return count;
}

export function clearCopyPreviewCache(): void {
  copyPreviewCache.clear();
}

/**
 * Validate that an intended execution strictly preserves the exact amounts
 * and permission revision established during copy preview.
 *
 * Fails closed if:
 * - The permission has been revoked or modified (revision mismatch).
 * - The preview has expired.
 * - The execution amounts (atomic and display) do not match the preview amounts exactly.
 */
export function validateCopyExecutionAgainstPreview(args: {
  preview: CopyPreviewCacheEntry;
  permission: CopyPermission;
  executionStakeAtomic: bigint | string;
  executionStakeUsdc?: number;
  now?: number;
}): { ok: true; stakeAtomic: bigint; stakeUsdc: number } | { ok: false; reason: CopyPreviewExecutionRejection; detail: string } {
  const now = args.now ?? Date.now();

  if (args.permission.status === "revoked") {
    return { ok: false, reason: "permission_revoked", detail: "Copy permission has been revoked by owner" };
  }
  if (args.permission.permissionId !== args.preview.permissionId) {
    return { ok: false, reason: "permission_mismatch", detail: "Preview belongs to a different copy permission" };
  }
  const currentRevision = copyPermissionRevision(args.permission);
  if (currentRevision !== args.preview.permissionRevision) {
    return { ok: false, reason: "revision_mismatch", detail: "Permission has been updated or revoked since preview was generated" };
  }
  if (now >= args.preview.expiresAt) {
    return { ok: false, reason: "preview_expired", detail: "Copy preview has expired" };
  }
  if (!args.preview.policyEligible || !args.preview.allowed || args.preview.stakeAtomic === null || args.preview.stakeUsdc === null) {
    return { ok: false, reason: "policy_ineligible", detail: `Preview is not policy eligible: ${args.preview.skipReason ?? "unknown"}` };
  }

  const execAtomic = typeof args.executionStakeAtomic === "string" ? BigInt(args.executionStakeAtomic) : args.executionStakeAtomic;
  const previewAtomic = BigInt(args.preview.stakeAtomic);
  if (execAtomic !== previewAtomic) {
    return {
      ok: false,
      reason: "amount_mismatch",
      detail: `Execution stake atomic (${execAtomic}) does not match preview stake atomic (${previewAtomic})`,
    };
  }
  if (args.executionStakeUsdc !== undefined && args.executionStakeUsdc !== args.preview.stakeUsdc) {
    return {
      ok: false,
      reason: "amount_mismatch",
      detail: `Execution stake USDC (${args.executionStakeUsdc}) does not match preview stake USDC (${args.preview.stakeUsdc})`,
    };
  }

  return { ok: true, stakeAtomic: previewAtomic, stakeUsdc: args.preview.stakeUsdc };
}

/**
 * Evaluates copy execution bound to a pre-computed copy preview entry.
 *
 * Enforces that:
 * 1. The permission revision still matches the preview.
 * 2. The preview is still fresh and unexpired.
 * 3. The exact stake amounts (both atomic and display) are preserved verbatim.
 */
export function evaluateCopyWithPreview(
  permission: CopyPermission,
  signal: CopySignal,
  context: CopyExecutionContext,
  preview: CopyPreviewCacheEntry,
): { allowed: true; stakeUsdc: number; stakeAtomic: bigint } | { allowed: false; reason: CopySkipReason | CopyPreviewExecutionRejection } {
  const signalAtomic = parseUsdcAtomic(signal.stakeUsdc);
  const check = validateCopyExecutionAgainstPreview({
    preview,
    permission,
    executionStakeAtomic: signalAtomic,
    executionStakeUsdc: signal.stakeUsdc,
    now: context.now,
  });
  if (!check.ok) {
    if (check.reason === "permission_revoked") return { allowed: false, reason: "permission_revoked" };
    return { allowed: false, reason: check.reason };
  }

  const standard = evaluateCopy(permission, signal, context);
  if (!standard.allowed) {
    return standard;
  }

  return { allowed: true, stakeUsdc: check.stakeUsdc, stakeAtomic: check.stakeAtomic };
}


/**
 * Human-readable explanation for copy-trading permission states and constraints.
 *
 * This module provides deterministic, contract-backed feedback for UI components
 * to explain why a copy action was allowed, skipped, or failed. It ensures that
 * sensitive fields (wallet addresses, money amounts) are handled explicitly and
 * that loading, invalid, stale, disconnected, and dependency-failure behaviors
 * are clearly defined for the user.
 */

export interface CopyPermissionExplanation {
  /** Unique identifier for the permission being explained. */
  permissionId: string;
  /** The wallet address of the permission owner. */
  ownerWallet: string;
  /** Current status of the permission. */
  status: "active" | "revoked" | "paused" | "expired";
  /** Detailed reason for the current status or action outcome. */
  reason: string;
  /** Whether the permission is currently valid for execution. */
  isValid: boolean;
  /** The maximum stake allowed per position in USDC (display format). */
  maxPerPositionUsdc: number;
  /** The daily spending cap in USDC (display format). */
  dailyCapUsdc: number;
  /** The weekly spending cap in USDC (display format). */
  weeklyCapUsdc: number;
  /** The maximum open exposure allowed in USDC (display format). */
  totalOpenExposureUsdc: number;
  /** The maximum realized loss limit in atomic USDC (7 decimals). */
  maxRealizedLossAtomic: string;
  /** The allowed categories for copy signals. */
  allowedCategories: string[];
  /** The allowed modes for copy signals. */
  allowedModes: string[];
  /** The minimum confidence required in basis points. */
  minConfidenceBps: number;
  /** The minimum payout required in basis points. */
  minPayoutBps: number;
  /** The expiration timestamp of the permission. */
  expiresAt: number;
  /** The token address for spend permission. */
  spendToken: string;
  /** The spender address for spend permission. */
  spendSpender: string;
  /** The allowance amount in atomic USDC. */
  spendAllowanceAtomic: bigint;
  /** The period in seconds for the spend permission. */
  spendPeriodSeconds: number;
}

/**
 * Generates a human-readable explanation for a copy permission.
 *
 * This function takes a `CopyPermission` and an optional `CopyExecutionContext`
 * to provide context-aware feedback. It ensures that all sensitive fields are
 * handled explicitly and that the explanation is clear and contract-backed.
 *
 * @param permission - The copy permission to explain.
 * @param context - Optional execution context for dynamic feedback.
 * @returns A `CopyPermissionExplanation` object with detailed feedback.
 */
export function explainCopyPermission(
  permission: CopyPermission,
  context?: CopyExecutionContext
): CopyPermissionExplanation {
  const now = context?.now ?? Date.now();
  let status: "active" | "revoked" | "paused" | "expired" = permission.status;
  let reason = "Permission is active and valid.";

  if (permission.status === "revoked") {
    status = "revoked";
    reason = "This permission has been revoked by the owner.";
  } else if (permission.status === "paused") {
    status = "paused";
    reason = "This permission is currently paused by the owner.";
  } else if (now >= permission.expiresAt) {
    status = "expired";
    reason = "This permission has expired.";
  } else if (context?.globalPaused) {
    status = "paused";
    reason = "Copy trading is globally paused.";
  }

  return {
    permissionId: permission.permissionId,
    ownerWallet: permission.ownerWallet,
    status,
    reason,
    isValid: status === "active" && !context?.globalPaused,
    maxPerPositionUsdc: permission.maxPerPositionUsdc,
    dailyCapUsdc: permission.dailyCapUsdc,
    weeklyCapUsdc: permission.weeklyCapUsdc,
    totalOpenExposureUsdc: permission.totalOpenExposureUsdc,
    maxRealizedLossAtomic: permission.maxRealizedLossAtomic,
    allowedCategories: permission.allowedCategories,
    allowedModes: permission.allowedModes,
    minConfidenceBps: permission.minConfidenceBps,
    minPayoutBps: permission.minPayoutBps,
    expiresAt: permission.expiresAt,
    spendToken: permission.spendPermission.token,
    spendSpender: permission.spendPermission.spender,
    spendAllowanceAtomic: permission.spendPermission.allowanceAtomic,
    spendPeriodSeconds: permission.spendPermission.periodSeconds,
  };
}

/**
 * Generates a human-readable explanation for a copy skip reason.
 *
 * This function maps a `CopySkipReason` to a user-friendly message.
 *
 * @param reason - The skip reason to explain.
 * @returns A human-readable string explaining the skip reason.
 */
export function explainCopySkipReason(reason: CopySkipReason): string {
  switch (reason) {
    case "global_paused":
      return "Copy trading is currently paused globally.";
    case "permission_revoked":
      return "The copy permission has been revoked.";
    case "permission_paused":
      return "The copy permission is currently paused.";
    case "permission_expired":
      return "The copy permission has expired.";
    case "self_copy":
      return "You cannot copy your own signals.";
    case "copy_depth":
      return "Copy depth limit reached.";
    case "cycle":
      return "Copying this signal would create a cycle.";
    case "duplicate_position":
      return "This position has already been copied.";
    case "stale_signal":
      return "The signal has expired.";
    case "market_full":
      return "The market is full.";
    case "liquidity_exhausted":
      return "Insufficient liquidity available.";
    case "category_blocked":
      return "This category is not allowed by your permission.";
    case "mode_blocked":
      return "This mode is not allowed by your permission.";
    case "confidence_below_floor":
      return "The signal confidence is below the minimum required.";
    case "payout_below_floor":
      return "The signal payout is below the minimum required.";
    case "position_cap":
      return "The stake exceeds the maximum per position limit.";
    case "daily_cap":
      return "The stake exceeds the daily spending cap.";
    case "weekly_cap":
      return "The stake exceeds the weekly spending cap.";
    case "open_exposure_cap":
      return "The stake exceeds the maximum open exposure limit.";
    case "spend_permission_mismatch":
      return "The spend permission does not match the required token or spender.";
    case "loss_limit":
      return "The stake would exceed the maximum realized loss limit.";
    case "simulation_failed":
      return "The pre-flight simulation failed.";
    case "policy_hash_mismatch":
      return "The policy no longer matches the signed policy.";
    default:
      return "Unknown skip reason.";
  }
}
// ── Copy execution recovery (#885) ──────────────────────────────────────────
//
// After a submission whose result is unknown (timeout, crash, dropped
// connection), the executor must not resubmit the same stake. Instead it
// records a durable intent, reconciles it against on-chain position identity,
// and holds it until the outcome is known. A `pending` or `unknown` intent for
// the same `(policyId, member, stakeAtomic)` blocks a new submission; the same
// intent's stake counts toward the caller's `spentThisPeriodAtomic` exactly
// once, before and after it reconciles.

/** Lifecycle of a copy execution intent. */
export type CopyExecutionIntentStatus = "pending" | "confirmed" | "unknown";

/**
 * A durable record of a copy stake the executor has decided to submit.
 *
 * Written **before** the submission so a crash or timeout leaves a recoverable
 * record rather than a lost one. `idempotencyKey` is the executor's stable key
 * for "this stake of this policy for this member"; `stakeAtomic` is 7-decimal
 * USDC, matching every other atomic figure in this module.
 */
export interface CopyExecutionIntent {
  id: string;
  policyId: string;
  member: string;
  /** 7-decimal atomic USDC. */
  stakeAtomic: bigint;
  idempotencyKey: string;
  status: CopyExecutionIntentStatus;
  /** Populated once the executor sees a transaction hash. */
  txHash?: string;
  /** Populated once a chain position is matched. */
  positionId?: string;
  /** Epoch ms when the intent was first persisted. */
  createdAt: number;
  /** Epoch ms of the submission attempt (when one was made). */
  submittedAt?: number;
  /** Epoch ms when the intent became `confirmed` or was held past the window. */
  resolvedAt?: number;
  /** Last error observed during submission, bounded upstream by `safeErrorMessage`. */
  lastError?: string;
}

/** One on-chain position as the reconciler sees it. */
export interface CopyChainPosition {
  txHash: string;
  positionId: string;
  /** 7-decimal atomic USDC actually staked. */
  stakeAtomic: bigint;
}

/** Outcome of reconciling one batch of intents against one batch of positions. */
export interface CopyIntentReconcileResult {
  /** Intents whose on-chain position matched; already marked `confirmed`. */
  confirmed: CopyExecutionIntent[];
  /** Intents still inside the reconcile window with no match yet. */
  stillUnknown: CopyExecutionIntent[];
  /** Intents past the window with no match; held forever, never resubmitted. */
  held: CopyExecutionIntent[];
}

/** Default reconcile window before an unmatched intent is held. */
export const COPY_INTENT_RECONCILE_WINDOW_MS = 15 * 60 * 1000;

function indexByTxHash(positions: readonly CopyChainPosition[]): Map<string, CopyChainPosition> {
  const byTx = new Map<string, CopyChainPosition>();
  for (const p of positions) {
    if (!p || typeof p.txHash !== "string" || !p.txHash) continue;
    if (typeof p.positionId !== "string" || !p.positionId) continue;
    if (typeof p.stakeAtomic !== "bigint" || p.stakeAtomic <= 0n) continue;
    byTx.set(p.txHash, p);
  }
  return byTx;
}

/**
 * Reconcile `unknown` intents against on-chain positions.
 *
 * - A match on `txHash` (or an already-recorded `positionId`) marks the intent
 *   `confirmed` and copies the position id + stake onto it.
 * - No match, inside the window: returned as `stillUnknown` (status unchanged)
 *   so a later pass can reconcile again.
 * - No match, past the window: returned as `held` (status stays `unknown`) so
 *   the caller can surface the record without ever resubmitting.
 *
 * `pending` and `confirmed` intents are not returned; this is a no-op for them.
 */
export function reconcileUnknownIntents(
  intents: readonly CopyExecutionIntent[],
  chainPositions: readonly CopyChainPosition[],
  now: number,
  windowMs: number = COPY_INTENT_RECONCILE_WINDOW_MS,
): CopyIntentReconcileResult {
  const byTx = indexByTxHash(chainPositions);
  const confirmed: CopyExecutionIntent[] = [];
  const stillUnknown: CopyExecutionIntent[] = [];
  const held: CopyExecutionIntent[] = [];
  const window = Number.isFinite(windowMs) && windowMs > 0 ? windowMs : COPY_INTENT_RECONCILE_WINDOW_MS;

  for (const intent of intents) {
    if (!intent || intent.status !== "unknown") continue;
    const match = intent.txHash ? byTx.get(intent.txHash) : undefined;
    if (match) {
      confirmed.push({
        ...intent,
        status: "confirmed",
        positionId: match.positionId,
        stakeAtomic: match.stakeAtomic,
        resolvedAt: now,
      });
      continue;
    }
    const submitted = typeof intent.submittedAt === "number" ? intent.submittedAt : intent.createdAt;
    const past = now - submitted >= window;
    if (past) {
      held.push({ ...intent, resolvedAt: now });
    } else {
      stillUnknown.push(intent);
    }
  }

  return { confirmed, stillUnknown, held };
}

/** Result of checking whether a new submission should be allowed. */
export type CopyResubmissionDecision =
  | { allowed: true }
  | { allowed: false; reason: "pending_intent" | "unknown_intent"; existing: CopyExecutionIntent };

/**
 * Decide whether a new submission for `(policyId, member, stakeAtomic)` may
 * proceed. Any existing intent in `pending` or `unknown` state for that exact
 * triple blocks the new submission — this is the "no automatic repeated stakes
 * for an unknown result" rule.
 *
 * Matching is on `policyId`, `member` and `stakeAtomic`. A different stake, a
 * different policy, or a different member is a different intent.
 */
export function gateResubmission(
  candidate: Pick<CopyExecutionIntent, "policyId" | "member" | "stakeAtomic">,
  existingIntents: readonly CopyExecutionIntent[],
  _now: number,
): CopyResubmissionDecision {
  for (const intent of existingIntents) {
    if (!intent) continue;
    if (intent.status === "confirmed") continue;
    if (intent.policyId !== candidate.policyId) continue;
    if (intent.member !== candidate.member) continue;
    if (intent.stakeAtomic !== candidate.stakeAtomic) continue;
    if (intent.status === "pending") {
      return { allowed: false, reason: "pending_intent", existing: intent };
    }
    if (intent.status === "unknown") {
      return { allowed: false, reason: "unknown_intent", existing: intent };
    }
  }
  return { allowed: true };
}

/**
 * Sum of stakes across `pending` and `unknown` intents — the amount the caller
 * must add to `spentThisPeriodAtomic` before calling `evaluateSpend`, so a held
 * intent is counted exactly once while it is in flight, and not again after it
 * confirms (the caller drops it from the reserved set on `confirmed`).
 */
export function reservedSpendAtomic(intents: readonly CopyExecutionIntent[]): bigint {
  let total = 0n;
  for (const intent of intents) {
    if (!intent || typeof intent.stakeAtomic !== "bigint" || intent.stakeAtomic <= 0n) continue;
    if (intent.status === "pending" || intent.status === "unknown") total += intent.stakeAtomic;
  }
  return total;
}


// ── Copy exposure reservations ──────────────────────────────────────────────

export interface CopyExposureReservation {
  reservationId: string;
  permissionId: string;
  permissionRevision: string;
  ownerWallet: string;
  sourcePositionId: string;
  stakeAtomic: bigint;
  status: "held" | "settled" | "released";
  createdAt: number;
}

export type CopyExposureReservationDecision =
  | { ok: true }
  | {
      ok: false;
      reason:
        | "permission_revision_mismatch"
        | "permission_revoked"
        | "permission_paused"
        | "permission_expired"
        | "daily_cap"
        | "weekly_cap"
        | "open_exposure_cap";
    };

export function evaluateCopyExposureReservation(args: {
  permission: CopyPermission;
  permissionRevision: string;
  stakeAtomic: bigint;
  usage: { dailyUsedAtomic: bigint; weeklyUsedAtomic: bigint; openExposureAtomic: bigint };
  nowMs: number;
}): CopyExposureReservationDecision {
  const { permission, permissionRevision, stakeAtomic, usage, nowMs } = args;
  if (permissionRevision !== copyPermissionRevision(permission)) return { ok: false, reason: "permission_revision_mismatch" };
  if (permission.status === "revoked") return { ok: false, reason: "permission_revoked" };
  if (permission.status === "paused") return { ok: false, reason: "permission_paused" };
  if (!Number.isSafeInteger(nowMs) || nowMs >= permission.expiresAt) return { ok: false, reason: "permission_expired" };
  if (stakeAtomic <= 0n) return { ok: false, reason: "daily_cap" };
  if (usage.dailyUsedAtomic + stakeAtomic > parseUsdcAtomic(permission.dailyCapUsdc)) return { ok: false, reason: "daily_cap" };
  if (usage.weeklyUsedAtomic + stakeAtomic > parseUsdcAtomic(permission.weeklyCapUsdc)) return { ok: false, reason: "weekly_cap" };
  if (usage.openExposureAtomic + stakeAtomic > parseUsdcAtomic(permission.totalOpenExposureUsdc)) return { ok: false, reason: "open_exposure_cap" };
  return { ok: true };
}

/** One owner-visible step in a copy execution timeline. */
export interface CopyExecutionTimelineEntry {
  executionId: string;
  createdAt: number;
  status: CopyAuditRecord["status"];
  sourcePositionId: string;
  signalAgentId: string;
  sourceAttributionId: string;
  stakeUsdc: number;
  /** Ledger sequence the pre-flight simulation ran against. */
  simulationLedger: string;
  /** Chain outcome reference; absent when no transaction was submitted. */
  txHash?: string;
  skipReason?: CopySkipReason;
  summary: string;
}

/**
 * Builds an owner-readable timeline of copy executions for one permission,
 * newest first. Only references (ids, hashes, ledgers) and outcome text are
 * emitted; no signing material or agent reasoning is included.
 */
export function explainCopyExecutionTimeline(
  records: readonly CopyAuditRecord[],
  permissionId: string,
): CopyExecutionTimelineEntry[] {
  return records
    .filter((record) => record.permissionId === permissionId)
    .slice()
    .sort((a, b) => b.createdAt - a.createdAt)
    .map((record) => {
      const stakeUsdc = atomicToDisplayUsdc(record.stakeAtomic);
      const summary =
        record.status === "executed"
          ? `Copied ${stakeUsdc} USDC from ${record.sourceAttributionId}.`
          : record.status === "skipped" && record.skipReason
            ? explainCopySkipReason(record.skipReason)
            : `Execution ${record.status}.`;
      return {
        executionId: record.executionId,
        createdAt: record.createdAt,
        status: record.status,
        sourcePositionId: record.sourcePositionId,
        signalAgentId: record.signalAgentId,
        sourceAttributionId: record.sourceAttributionId,
        stakeUsdc,
        simulationLedger: record.simulationBlock.toString(),
        txHash: record.txHash,
        skipReason: record.skipReason,
        summary,
      };
    });
}
