/**
 * Dedupe helpers for market-creator candidates.
 *
 * Two layers, both used by the worker:
 *
 *   1. Within a batch: two drafted candidates are duplicates when they share the
 *      same normalised (question, resolutionUrl, deadline, sourceSnapshot)
 *      signature.
 *   2. Against the chain: a drafted candidate is dropped when an OPEN/ACTIVE claim
 *      in the same category already asks the same question, or already reads the
 *      same resolution source. The chain snapshot is the source of truth, so a
 *      create whose result was lost (timeout after submit) is still caught on the
 *      next run instead of producing a second market.
 *
 * Normalisation ignores case, punctuation, filler words and URL fragments, so
 * cosmetic re-drafts of the same market do not slip through.
 *
 * The source snapshot binds a draft to the exact capture of its source
 * material (source identity plus capture version). Two drafts that read the
 * same question but from materially different snapshots are NOT duplicates:
 * a future-outcome question resolved against a different capture of the same
 * URL can have a different answer, so collapsing them would drop a market
 * that is genuinely distinct.
 *
 * The normalization policy version is included in the signature so that when
 * the normalization rules change, previously-seen keys are not silently reused
 * across policy generations. Bumping NORMALIZATION_POLICY_VERSION invalidates
 * all cached dedupe decisions computed under older policies.
 *
 * Deadlines are interpreted with their explicit time-zone designator or
 * metadata and normalized to a canonical UTC timestamp while retaining the
 * source time zone as metadata. Ambiguous local-only deadlines are rejected.
 */

import {
  interpretDeadline,
  parseExplicitDeadline,
  formatUtcOffset,
  type DeadlineInterpretation,
  type DeadlineParseResult,
  type DeadlineRejectionReason,
  StatementRevisionError,
} from "./drafting.js";

/**
 * Version of the normalization policy used to build candidate signatures.
 * Increment whenever normalizeComparableText / normalizeResolutionUrl /
 * normaliseDeadline change behaviour in a way that could alter signatures.
 *
 * v2: question text drops filler words and accents; resolution URLs keep a
 * sorted query string without utm_ params and drop the fragment.
 * v3: deadlines are interpreted with an explicit time zone and keyed by
 * canonical UTC; ambiguous local-only deadlines are keyed as invalid.
 */
export const NORMALIZATION_POLICY_VERSION = "v3";

export interface CandidateLike {
  question?: string;
  resolutionUrl?: string;
  /** Deadline timestamp (normalized to canonical UTC ISO-8601 when valid). */
  deadline?: string;
  /** Retained source time-zone designator or IANA zone metadata (e.g. "UTC", "+02:00", "America/New_York"). */
  sourceZone?: string;
  /** Optional explicit time-zone input field (IANA zone or UTC offset). */
  timeZone?: string;
  /** Optional lowercase alias for explicit time-zone metadata. */
  timezone?: string;
  /** Structured time-zone interpretation metadata for `deadline`. */
  deadlineInterpretation?: DeadlineInterpretation;
  category?: string;
  /** Identity of the source the draft was read from (e.g. feed or API id). */
  sourceId?: string;
  /** Version/capture marker of the source material at drafting time. */
  sourceVersion?: string;
  /** Capture version as set by `draftClaimCandidates`; same role as sourceVersion. */
  captureVersion?: string;
  /** Digest of the reviewed statement revision (set by the revision review step). */
  statementDigest?: string;
  /** Commitment to the resolution source used by the reviewed statement. */
  sourceCommitment?: string;
  // Optional canonical fields that may be present on candidates.
  id?: string;
  title?: string;
  [key: string]: unknown;
}

/**
 * Stable reason codes recorded when a source fetch is rejected. Reasons are
 * short, machine-readable tokens so they can be aggregated and tested.
 */
export type RetryReason =
  | "fetch_failed"
  | "low_quality_draft"
  | "duplicate"
  | "unknown";

export interface RetryEntry {
  sourceKey: string;
  reason: RetryReason;
  attempts: number;
  /** Epoch ms before which the source must not be retried. */
  nextEligibleAt: number;
}

export interface RetryQueueOptions {
  /** Maximum number of tracked sources; oldest entries are evicted first. */
  maxEntries?: number;
  /** Base backoff in ms; grows exponentially with attempts. */
  baseBackoffMs?: number;
  /** Upper bound on backoff in ms. */
  maxBackoffMs?: number;
  /** Maximum attempts before a source is dropped from the queue. */
  maxAttempts?: number;
  /** Clock injection for deterministic tests. */
  now?: () => number;
}

/**
 * Bounded retry queue tracking rejected source fetches, their stable reasons
 * and when each source next becomes eligible for retry.
 */
export class CreatorRetryQueue {
  private readonly entries = new Map<string, RetryEntry>();
  private readonly maxEntries: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly maxAttempts: number;
  private readonly now: () => number;

  constructor(options: RetryQueueOptions = {}) {
    this.maxEntries = options.maxEntries ?? 100;
    this.baseBackoffMs = options.baseBackoffMs ?? 60_000;
    this.maxBackoffMs = options.maxBackoffMs ?? 3_600_000;
    this.maxAttempts = options.maxAttempts ?? 5;
    this.now = options.now ?? (() => Date.now());
  }

  /** Record a rejected fetch for a source and schedule its next eligibility. */
  recordRejection(sourceKey: string, reason: RetryReason): RetryEntry {
    const prev = this.entries.get(sourceKey);
    const attempts = (prev?.attempts ?? 0) + 1;
    const backoff = Math.min(
      this.baseBackoffMs * 2 ** (attempts - 1),
      this.maxBackoffMs,
    );
    const entry: RetryEntry = {
      sourceKey,
      reason,
      attempts,
      nextEligibleAt: this.now() + backoff,
    };
    // Re-insert so Map order reflects recency for eviction.
    this.entries.delete(sourceKey);
    this.entries.set(sourceKey, entry);
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    return entry;
  }

  /** Whether a source may be retried now. Unknown sources are eligible. */
  isEligible(sourceKey: string): boolean {
    const entry = this.entries.get(sourceKey);
    if (!entry) return true;
    if (entry.attempts >= this.maxAttempts) return false;
    return this.now() >= entry.nextEligibleAt;
  }

  get(sourceKey: string): RetryEntry | undefined {
    return this.entries.get(sourceKey);
  }

  /** Clear a source after a successful fetch. */
  clear(sourceKey: string): void {
    this.entries.delete(sourceKey);
  }

  get size(): number {
    return this.entries.size;
  }
}

/**
 * Returns true when a draft is of sufficient quality to be submitted in a
 * transaction. Low-quality drafts are kept out of transaction attempts.
 */
export function isSubmittableCandidate(candidate: CandidateLike): boolean {
  const question = normalizeComparableText(candidate.question ?? candidate.title);
  if (question.length < 10) return false;
  if (!candidate.resolutionUrl || !candidate.resolutionUrl.trim()) return false;
  if (!candidate.deadline || !Number.isFinite(Date.parse(candidate.deadline))) {
    return false;
  }
  return true;
}

/** Comparable identity of a claim that already exists on-chain. */
export interface ExistingClaimSignature {
  id: number;
  category: string;
  questionKey: string;
  resolutionUrlKey: string;
}

/** Comparable question text: lowercase, accent-free, no punctuation or filler words. */
export function normalizeComparableText(value: string | undefined | null): string {
  if (!value) return "";
  return String(value)
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\b(will|does|do|did|the|their|a|an|in|on|at|by|before|after|during)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Comparable resolution source. Drops the fragment and tracking params and sorts
 * the query, but keeps the query itself: sources such as Open-Meteo identify the
 * city only by its query string, so stripping it would merge different markets.
 */
export function normalizeResolutionUrl(value: string | undefined | null): string {
  if (!value) return "";
  const raw = String(value).trim();
  try {
    const url = new URL(raw);
    url.hash = "";
    const params = [...url.searchParams.entries()]
      .filter(([key]) => !key.toLowerCase().startsWith("utm_"))
      .sort(([a, av], [b, bv]) => (a === b ? av.localeCompare(bv) : a.localeCompare(b)));
    url.search = "";
    for (const [key, val] of params) url.searchParams.append(key, val);
    const path = url.pathname.replace(/\/+$/, "");
    return `${url.protocol}//${url.host}${path}${url.search}`.toLowerCase();
  } catch {
    return raw.replace(/\/+$/, "").toLowerCase();
  }
}

function normaliseCategory(category: unknown): string {
  return String(category ?? "").toLowerCase().trim();
}

function extractExplicitZoneFromCandidate(
  candidate: CandidateLike,
): { ok: true; zone?: string; fromSourceZoneOnly: boolean } | { ok: false } {
  const inputKeys = ["timeZone", "timezone", "deadlineTimeZone", "deadlineTimezone"] as const;
  let selectedInput: string | undefined;

  for (const key of inputKeys) {
    const val = candidate[key];
    if (val === undefined || val === null) continue;
    if (typeof val !== "string") return { ok: false };
    const trimmed = val.trim();
    if (!trimmed) return { ok: false };
    if (selectedInput !== undefined && selectedInput.toLowerCase() !== trimmed.toLowerCase()) {
      return { ok: false };
    }
    selectedInput = trimmed;
  }

  if (candidate.sourceZone !== undefined && candidate.sourceZone !== null) {
    if (typeof candidate.sourceZone !== "string") return { ok: false };
    const trimmedSource = candidate.sourceZone.trim();
    if (!trimmedSource) return { ok: false };
    if (selectedInput !== undefined && selectedInput.toLowerCase() !== trimmedSource.toLowerCase()) {
      return { ok: false };
    }
    if (selectedInput === undefined) {
      return { ok: true, zone: trimmedSource, fromSourceZoneOnly: true };
    }
  }

  return { ok: true, zone: selectedInput, fromSourceZoneOnly: false };
}

/**
 * Resolve and validate the deadline on a candidate object, returning the
 * canonical UTC timestamp and retained source time-zone metadata, or `null`
 * if the deadline is missing, malformed, or an ambiguous local-only timestamp.
 */
export function resolveCandidateDeadline(candidate: CandidateLike): DeadlineInterpretation | null {
  if (typeof candidate.deadline !== "string") return null;
  const rawDeadline = candidate.deadline.trim();
  if (!rawDeadline) return null;

  const zoneField = extractExplicitZoneFromCandidate(candidate);
  if (!zoneField.ok) return null;

  // If the candidate already carries a validated deadlineInterpretation matching its canonical UTC deadline,
  // verify it and preserve its original rawDeadline and sourceZone metadata.
  if (
    candidate.deadlineInterpretation &&
    typeof candidate.deadlineInterpretation === "object" &&
    candidate.deadlineInterpretation.canonicalUtc === rawDeadline &&
    typeof candidate.deadlineInterpretation.rawDeadline === "string" &&
    typeof candidate.deadlineInterpretation.sourceZone === "string"
  ) {
    const verified = interpretDeadline(
      candidate.deadlineInterpretation.rawDeadline,
      candidate.deadlineInterpretation.sourceZone,
    );
    if (verified && verified.canonicalUtc === rawDeadline) {
      if (
        zoneField.zone === undefined ||
        zoneField.zone.toLowerCase() === verified.sourceZone.toLowerCase()
      ) {
        return verified;
      }
    }
  }

  const direct = interpretDeadline(rawDeadline, zoneField.zone);
  if (direct) return direct;

  // Handle already-normalized candidates where `deadline` is a canonical UTC `Z` string
  // and `sourceZone` records the original non-UTC source zone as metadata.
  if (zoneField.fromSourceZoneOnly && zoneField.zone && /[Zz]$/.test(rawDeadline)) {
    const utcParsed = interpretDeadline(rawDeadline);
    if (!utcParsed) return null;
    // Validate that `sourceZone` itself is a legitimate explicit zone by probing a sample wall-clock date.
    const zoneProbe = interpretDeadline("2026-01-15T12:00:00", zoneField.zone);
    if (!zoneProbe) return null;
    return {
      canonicalUtc: utcParsed.canonicalUtc,
      sourceZone: zoneProbe.sourceZone,
      offsetMinutes: zoneProbe.offsetMinutes,
      utcOffset: zoneProbe.utcOffset,
      rawDeadline: candidate.deadlineInterpretation?.rawDeadline ?? rawDeadline,
    };
  }

  return null;
}

/**
 * Normalize a deadline string to its canonical UTC ISO-8601 timestamp.
 *
 * Requires an explicit time-zone designator in `deadline` (e.g. `Z` or `±HH:MM`)
 * or an explicit `explicitZone` argument (IANA zone or UTC offset).
 * Returns `""` when `deadline` is empty, malformed, or an ambiguous local-only value.
 */
export function normaliseDeadline(
  deadline: string | undefined,
  explicitZone?: string,
): string {
  if (!deadline) return "";
  const interpreted = interpretDeadline(deadline, explicitZone);
  if (!interpreted) return "";
  return interpreted.canonicalUtc;
}

export const normalizeDeadline = normaliseDeadline;

function normaliseSnapshot(candidate: CandidateLike): string {
  const source = (candidate.sourceId ?? "").trim().toLowerCase();
  const version = (candidate.sourceVersion ?? candidate.captureVersion ?? "").trim().toLowerCase();
  // Encode absent values distinctly so a missing snapshot never equals a real one.
  return `${source}@${version}`;
}

/** Canonical UTC deadline, "" when absent, or an `invalid:` key for ambiguous/malformed input. */
function deadlineSignatureKey(candidate: CandidateLike): string {
  if (candidate.deadline === undefined || candidate.deadline === "") return "";
  const resolved = resolveCandidateDeadline(candidate);
  return resolved ? resolved.canonicalUtc : `invalid:${String(candidate.deadline).trim().toLowerCase()}`;
}

/**
 * Candidates with a deadline must carry an explicit time-zone interpretation.
 * Returns the candidate with its deadline normalized to canonical UTC (source
 * zone retained as metadata), or null for ambiguous or malformed deadlines.
 */
function withResolvedDeadline<T extends CandidateLike>(candidate: T): T | null {
  if (candidate.deadline === undefined) return candidate;
  const resolved = resolveCandidateDeadline(candidate);
  if (!resolved) return null;
  if (
    candidate.deadline === resolved.canonicalUtc &&
    candidate.sourceZone === resolved.sourceZone &&
    candidate.deadlineInterpretation !== undefined
  ) {
    return candidate;
  }
  return { ...candidate, deadline: resolved.canonicalUtc, sourceZone: resolved.sourceZone, deadlineInterpretation: resolved };
}

/**
 * Build a stable signature for a candidate. Used to detect duplicates
 * across the same run and against a caller-supplied `seen` set.
 *
 * The signature is prefixed with the normalization policy version so that
 * keys produced under different policies never compare equal.
 */
export function buildCandidateSignature(
  candidate: CandidateLike,
  policyVersion: string = NORMALIZATION_POLICY_VERSION,
): string {
  const question = normalizeComparableText(candidate.question ?? candidate.title);
  const url = normalizeResolutionUrl(candidate.resolutionUrl);
  const snapshot = normaliseSnapshot(candidate);
  return `${policyVersion}|${question}|${url}|${deadlineSignatureKey(candidate)}|${snapshot}`;
}

/** Signature of an existing on-chain claim, for `filterDuplicateCandidates`. */
export function buildExistingClaimSignature(claim: {
  id: number;
  category?: string;
  question?: string;
  resolution_url?: string;
}): ExistingClaimSignature {
  return {
    id: claim.id,
    category: normaliseCategory(claim.category),
    questionKey: normalizeComparableText(claim.question),
    resolutionUrlKey: normalizeResolutionUrl(claim.resolution_url),
  };
}

/**
 * Filter duplicate candidates while preserving input order.
 *
 * The first occurrence wins; later ones are dropped. The second argument is
 * either:
 *   - a `Set` of signatures from `buildCandidateSignature` (batch-level dedupe).
 *     Keys recorded under a different normalization policy version will not
 *     match and are therefore treated as incompatible rather than reused; or
 *   - the OPEN/ACTIVE claims read from the chain, which additionally drops any
 *     candidate that repeats an existing claim's question or resolution source
 *     in the same category. Within the batch, two drafts that share a question
 *     or source are only collapsed when they come from the same source snapshot.
 */
export function filterDuplicateCandidates<T extends CandidateLike>(
  candidates: readonly T[],
  existing: Set<string> | readonly ExistingClaimSignature[] = new Set(),
  policyVersion: string = NORMALIZATION_POLICY_VERSION,
): T[] {
  if (existing instanceof Set) {
    const out: T[] = [];
    for (const raw of candidates) {
      const candidate = withResolvedDeadline(raw);
      if (!candidate) continue;
      const sig = buildCandidateSignature(candidate, policyVersion);
      if (existing.has(sig)) continue;
      existing.add(sig);
      out.push(candidate);
    }
    return out;
  }

  const existingQuestionKeys = new Map<string, number>();
  const existingSourceKeys = new Map<string, number>();
  for (const claim of existing) {
    if (claim.questionKey) existingQuestionKeys.set(`${claim.category}:${claim.questionKey}`, claim.id);
    if (claim.resolutionUrlKey) existingSourceKeys.set(`${claim.category}:${claim.resolutionUrlKey}`, claim.id);
  }

  const seenQuestionKeys = new Set<string>();
  const seenSourceKeys = new Set<string>();
  const out: T[] = [];

  for (const raw of candidates) {
    const candidate = withResolvedDeadline(raw);
    if (!candidate) continue;
    const category = normaliseCategory(candidate.category);
    const snapshot = normaliseSnapshot(candidate);
    const questionKey = normalizeComparableText(candidate.question ?? candidate.title);
    const sourceKey = normalizeResolutionUrl(candidate.resolutionUrl);

    if (sourceKey && existingSourceKeys.has(`${category}:${sourceKey}`)) continue;
    if (questionKey && existingQuestionKeys.has(`${category}:${questionKey}`)) continue;

    const q = `${category}:${snapshot}:${questionKey}`;
    const s = `${category}:${snapshot}:${sourceKey}`;
    if ((sourceKey && seenSourceKeys.has(s)) || (questionKey && seenQuestionKeys.has(q))) continue;

    if (sourceKey) seenSourceKeys.add(s);
    if (questionKey) seenQuestionKeys.add(q);
    out.push(candidate);
  }
  return out;
}

/**
 * Normalise a statement deadline to canonical ISO-8601 UTC representation (e.g. "2026-11-22T12:00:00.000Z").
 * Accepts ISO-8601 strings, unix timestamps (in seconds or milliseconds), or numeric strings.
 */
export function canonicaliseStatementDeadline(deadline: unknown): string {
  if (deadline === undefined || deadline === null || deadline === "") {
    throw new StatementRevisionError("Missing deadline timestamp", "invalid_deadline", ["deadline"]);
  }

  let ms: number;
  if (typeof deadline === "number") {
    if (!Number.isFinite(deadline) || Number.isNaN(deadline)) {
      throw new StatementRevisionError("Invalid numeric deadline", "invalid_deadline", ["deadline"]);
    }
    // If < 1e11, treat as unix seconds; otherwise milliseconds
    ms = deadline < 1e11 ? Math.floor(deadline * 1000) : Math.floor(deadline);
  } else if (typeof deadline === "string") {
    const trimmed = deadline.trim();
    if (!trimmed) {
      throw new StatementRevisionError("Empty deadline timestamp", "invalid_deadline", ["deadline"]);
    }
    // Check if entire string is numeric (unix seconds or milliseconds)
    if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      if (!Number.isFinite(num)) {
        throw new StatementRevisionError("Invalid numeric deadline string", "invalid_deadline", ["deadline"]);
      }
      ms = num < 1e11 ? Math.floor(num * 1000) : Math.floor(num);
    } else {
      ms = Date.parse(trimmed);
    }
  } else if (deadline instanceof Date) {
    ms = deadline.getTime();
  } else {
    throw new StatementRevisionError("Unsupported deadline type", "invalid_deadline", ["deadline"]);
  }

  if (!Number.isFinite(ms) || Number.isNaN(ms)) {
    throw new StatementRevisionError(`Invalid deadline timestamp: ${String(deadline)}`, "invalid_deadline", ["deadline"]);
  }

  return new Date(ms).toISOString();
}

/**
 * Validate and canonicalise a resolution source URL.
 * Requires http or https protocol and returns normalized URL href (without trailing slash on pathname).
 * Returns null if URL is malformed, empty, or not http(s).
 */
export function canonicaliseResolutionSourceUrl(url: unknown): string | null {
  if (typeof url !== "string") return null;
  const trimmed = url.trim();
  if (!trimmed) return null;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    const origin = parsed.origin.toLowerCase();
    let pathname = parsed.pathname.replace(/\/+$/, "");
    if (pathname === "" && !parsed.search && !parsed.hash) {
      pathname = "";
    }
    const search = parsed.search;
    return `${origin}${pathname}${search}`;
  } catch {
    return null;
  }
}

/**
 * Check whether a string contains invalid UTF-16 text encoding (such as unpaired surrogates).
 */
export function hasInvalidTextEncoding(text: string): boolean {
  try {
    encodeURIComponent(text);
    return false;
  } catch {
    return true;
  }
}


/**
 * Drop cached dedupe keys that were produced under a different normalization
 * policy version. Keys are expected to carry their version as the prefix
 * before the first '|'. Returns the number of keys removed.
 */
export function invalidateIncompatibleKeys(
  seen: Set<string>,
  policyVersion: string = NORMALIZATION_POLICY_VERSION,
): number {
  let removed = 0;
  for (const key of [...seen]) {
    const sep = key.indexOf("|");
    const keyVersion = sep < 0 ? "" : key.slice(0, sep);
    if (keyVersion !== policyVersion) {
      seen.delete(key);
      removed++;
    }
  }
  return removed;
}

export {
  interpretDeadline,
  parseExplicitDeadline,
  formatUtcOffset,
  type DeadlineInterpretation,
  type DeadlineParseResult,
  type DeadlineRejectionReason,
};

export {
  assertStatementApprovedForSigning,
  buildRevisionReviewPrompt,
  buildSourceCommitment,
  canonicalStatementRevisionBytes,
  computeStatementRevisionDigest,
  parseRevisionReviewResponse,
  reviewDraftedCandidates,
  reviewStatementRevision,
  signApprovedCandidate,
  verifyStatementForSigning,
  StatementRevisionError,
  type ClaimCandidate,
  type ReviewedStatement,
  type StatementRevisionReview,
  type StatementSigningVerificationResult,
} from "./drafting.js";
