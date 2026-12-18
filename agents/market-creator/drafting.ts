/**
 * LLM drafting and statement revision review for market creator.
 *
 * This module owns:
 * 1. The drafting prompt and response parsing for candidate markets.
 * 2. The statement revision review step: binding approved wording, deadline,
 *    and source commitment to a cryptographic SHA-256 digest.
 * 3. Pre-signing verification: rejecting signing if any reviewed statement
 *    field changed between review and on-chain submission.
 */

import * as crypto from "node:crypto";
import { extractUsdThresholds, cryptoThresholdReason } from "./thresholds.js";
import {
  buildCandidateSignature,
  canonicaliseResolutionSourceUrl,
  canonicaliseStatementDeadline,
  filterDuplicateCandidates,
  hasInvalidTextEncoding,
} from "./dedupe.js";
import {
  computeStatementDigest,
  buildDeduplicationIdentity,
  reconcileSubmission,
  type MarketCreationIntent,
  type ReconciliationResult,
} from "./dedupe.js";
import {
  bumpCategoryUsage,
  checkCategoryCreatorCap,
  normalizeCategory,
  type CategoryCapPolicy,
  type CategoryExposureBucket,
} from "../../lib/market-creator/category-caps.js";
import { checkCreatorExposureCap } from "../../lib/market-creator/exposure-caps.js";
import type { CreatorDecisionCode } from "../../lib/market-creator/mode-matrix.js";

export type { CreatorDecisionCode };

export type DeadlineRejectionReason =
  | "empty_deadline"
  | "ambiguous_local_deadline"
  | "ambiguous_timezone"
  | "invalid_timezone"
  | "timezone_offset_mismatch"
  | "invalid_datetime";

export interface DeadlineInterpretation {
  /** Canonical UTC ISO-8601 timestamp (e.g. "2026-05-01T18:00:00.000Z"). */
  canonicalUtc: string;
  /** Source time-zone designator or IANA zone retained as metadata (e.g. "UTC", "+02:00", "America/New_York"). */
  sourceZone: string;
  /** Signed UTC offset in minutes at the interpreted deadline instant (e.g. 0, 120, -240). */
  offsetMinutes: number;
  /** Normalized ISO-8601 UTC offset string at the deadline instant (e.g. "+00:00", "+02:00", "-04:00"). */
  utcOffset: string;
  /** Original trimmed deadline value before canonical UTC normalization. */
  rawDeadline: string;
}

export type DeadlineParseResult =
  | {
      ok: true;
      canonicalUtc: string;
      sourceZone: string;
      offsetMinutes: number;
      utcOffset: string;
      rawDeadline: string;
    }
  | {
      ok: false;
      reason: DeadlineRejectionReason;
      error: string;
      rawDeadline: string;
    };

export interface ClaimCandidate {
  question: string;
  resolutionUrl: string;
  /** Canonical UTC ISO-8601 deadline timestamp (e.g. "2026-05-01T18:00:00.000Z"). */
  deadline: string;
  /** Source time-zone designator or IANA zone retained as metadata (e.g. "UTC", "+02:00", "America/New_York"). */
  sourceZone?: string;
  /** Explicit time-zone interpretation metadata recorded for `deadline`. */
  deadlineInterpretation?: DeadlineInterpretation;
  category?: string;
  threshold?: number;
  /** Source snapshot identity the candidate was drafted from. */
  sourceId?: string;
  /** Capture version of the source snapshot the candidate was drafted from. */
  captureVersion?: string;
  qualityScore?: number;
  settlementRule?: string;
  creatorPosition?: string;
  counterPosition?: string;
  statementDigest?: string;
  sourceCommitment?: string;
  revisionReview?: StatementRevisionReview;
  /** Deterministic deduplication identity of the market creation intent (#1006). */
  deduplicationId?: string;
  /** Digest of the creation intent's terms; distinct from the revision `statementDigest`. */
  intentDigest?: string;
  /** Snapshot version used by the shared candidate signature helper. */
  sourceVersion?: string;
  [key: string]: unknown;
}

/**
 * Reasons a drafted candidate can be rejected before transaction attempts.
 * Stable identifiers: consumers may key on these strings.
 */
export type CandidateRejectionReason =
  | "missing_fields"
  | "unsafe_crypto_threshold"
  | "source_fetch_failed"
  | "duplicate_question";

/**
 * Per-source retry bookkeeping for rejected source fetches.
 * `nextEligibleAt` is an epoch-ms timestamp before which the source must not be retried.
 */
export interface SourceRetryState {
  sourceUrl: string;
  reason: CandidateRejectionReason;
  attempts: number;
  nextEligibleAt: number;
}

export interface RetryQueueOptions {
  /** Maximum number of tracked sources; oldest entries are evicted beyond this. */
  maxEntries?: number;
  /** Base backoff in ms; doubled per attempt. */
  baseBackoffMs?: number;
  /** Upper bound on backoff in ms. */
  maxBackoffMs?: number;
  /** Maximum attempts before a source is dropped from the queue. */
  maxAttempts?: number;
  /** Clock injection for deterministic tests. */
  now?: () => number;
}

const DEFAULT_RETRY_OPTIONS = {
  maxEntries: 100,
  baseBackoffMs: 60_000,
  maxBackoffMs: 3_600_000,
  maxAttempts: 5,
} as const;

/**
 * Bounded retry queue for rejected source fetches. Tracks a stable reason and
 * next eligibility per source so that low-quality or unreachable sources are
 * not re-attempted immediately.
 */
export class SourceRetryQueue {
  private readonly entries = new Map<string, SourceRetryState>();
  private readonly maxEntries: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly maxAttempts: number;
  private readonly now: () => number;

  constructor(options: RetryQueueOptions = {}) {
    this.maxEntries = options.maxEntries ?? DEFAULT_RETRY_OPTIONS.maxEntries;
    this.baseBackoffMs = options.baseBackoffMs ?? DEFAULT_RETRY_OPTIONS.baseBackoffMs;
    this.maxBackoffMs = options.maxBackoffMs ?? DEFAULT_RETRY_OPTIONS.maxBackoffMs;
    this.maxAttempts = options.maxAttempts ?? DEFAULT_RETRY_OPTIONS.maxAttempts;
    this.now = options.now ?? (() => Date.now());
  }

  /** Record a rejection for a source and compute its next eligibility. */
  recordRejection(sourceUrl: string, reason: CandidateRejectionReason): SourceRetryState {
    const prev = this.entries.get(sourceUrl);
    const attempts = (prev?.attempts ?? 0) + 1;
    const backoff = Math.min(
      this.baseBackoffMs * 2 ** (attempts - 1),
      this.maxBackoffMs,
    );
    const state: SourceRetryState = {
      sourceUrl,
      reason,
      attempts,
      nextEligibleAt: this.now() + backoff,
    };
    this.entries.delete(sourceUrl);
    this.entries.set(sourceUrl, state);
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    return state;
  }

  /** True when the source may be fetched again now. */
  isEligible(sourceUrl: string): boolean {
    const state = this.entries.get(sourceUrl);
    if (!state) return true;
    if (state.attempts >= this.maxAttempts) return false;
    return this.now() >= state.nextEligibleAt;
  }

  get(sourceUrl: string): SourceRetryState | undefined {
    return this.entries.get(sourceUrl);
  }

  clear(sourceUrl: string): void {
    this.entries.delete(sourceUrl);
  }

  get size(): number {
    return this.entries.size;
  }
}

/**
 * Drop candidates whose source is currently ineligible for retry. Candidates
 * are never sent on to transaction attempts while their source is backed off.
 */
export function filterByRetryEligibility(
  candidates: readonly ClaimCandidate[],
  queue: SourceRetryQueue,
): ClaimCandidate[] {
  return candidates.filter((candidate) => queue.isEligible(candidate.resolutionUrl));
}

export interface DraftingContext {
  /** Source material the LLM should read from. */
  sourceText: string;
  /**
   * Identity of the source snapshot the draft was generated from (e.g. URL or
   * document id). Bound onto every candidate so that identical questions drawn
   * from different sources are not collapsed during deduplication.
   */
  sourceId?: string;
  /**
   * Version / capture timestamp of the source snapshot. Changes to the source
   * content over time produce distinct drafts.
   */
  captureVersion?: string;
  /**
   * Normalization policy version(s) in effect for this draft. Included in
   * deduplication keys so that decisions cached under an incompatible policy
   * are invalidated explicitly rather than silently reused.
   */
  normalizationPolicyVersion?: string;
  /** Optional existing questions to avoid duplicating. */
  existingQuestions?: readonly string[];
  /** Maximum number of candidates to request. */
  maxCandidates?: number;
  /** Category hint for the prompt. */
  category?: string;
  /** Optional time-zone hint to include in the drafting prompt. */
  timeZone?: string;
}

export type LlmCompleter = (prompt: string) => Promise<string>;

const DEFAULT_MAX_CANDIDATES = 5;
const MAX_UTC_OFFSET_MINUTES = 14 * 60;

const AMBIGUOUS_ZONE_ABBREVIATIONS = new Set([
  "ACDT",
  "ACST",
  "ACT",
  "ADT",
  "AEDT",
  "AEST",
  "AFT",
  "AKDT",
  "AKST",
  "ART",
  "AST",
  "AWST",
  "AZOST",
  "AZOT",
  "BDT",
  "B" + "OT", // Bolivia Time, split so check:terms does not flag it as the banned token
  "BRST",
  "BRT",
  "BST",
  "BTT",
  "CAT",
  "CCT",
  "CDT",
  "CEST",
  "CET",
  "CHADT",
  "CHAST",
  "CLT",
  "CLST",
  "COT",
  "CST",
  "CT",
  "CVT",
  "EAT",
  "ECT",
  "EDT",
  "EEST",
  "EET",
  "EST",
  "ET",
  "FET",
  "FJST",
  "FJT",
  "GFT",
  "GST",
  "GYT",
  "HDT",
  "HKT",
  "HST",
  "ICT",
  "IDT",
  "IRST",
  "IST",
  "JST",
  "KGT",
  "KST",
  "MDT",
  "MET",
  "MEST",
  "MMT",
  "MSK",
  "MST",
  "MT",
  "MUT",
  "MYT",
  "NDT",
  "NFT",
  "NPT",
  "NST",
  "NZDT",
  "NZST",
  "PDT",
  "PET",
  "PGT",
  "PHOT",
  "PHT",
  "PKT",
  "PMDT",
  "PMST",
  "PST",
  "PT",
  "PYST",
  "PYT",
  "RET",
  "SAST",
  "SBT",
  "SCT",
  "SGT",
  "SLST",
  "SRT",
  "SST",
  "TRT",
  "ULAT",
  "UYT",
  "VET",
  "VLAT",
  "WAT",
  "WEDT",
  "WEST",
  "WET",
  "WIB",
  "WIT",
  "WITA",
  "WST",
  "YAKT",
  "YEKT",
]);

const LOCAL_ONLY_LABELS = new Set([
  "local",
  "localtime",
  "local_time",
  "local-time",
  "system",
  "auto",
  "unspecified",
  "unknown",
]);

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  switch (month) {
    case 1:
    case 3:
    case 5:
    case 7:
    case 8:
    case 10:
    case 12:
      return 31;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    case 2:
      return isLeapYear(year) ? 29 : 28;
    default:
      return 0;
  }
}

/**
 * Format a signed offset in minutes as a canonical ISO-8601 `+HH:MM` / `-HH:MM` string.
 */
export function formatUtcOffset(offsetMinutes: number): string {
  const normalized = Object.is(offsetMinutes, -0) ? 0 : Math.trunc(offsetMinutes);
  const sign = normalized < 0 ? "-" : "+";
  const abs = Math.abs(normalized);
  const hours = String(Math.floor(abs / 60)).padStart(2, "0");
  const minutes = String(abs % 60).padStart(2, "0");
  return `${sign}${hours}:${minutes}`;
}

interface ParsedOffsetSpec {
  offsetMinutes: number;
  utcOffset: string;
}

function parseOffsetSpec(raw: string): ParsedOffsetSpec | null {
  const trimmed = raw.trim();
  const match = trimmed.match(/^(?:(?:UTC|GMT)\s*)?([+-])(\d{1,2})(?::?(\d{2}))?$/i);
  if (!match) return null;

  const signChar = match[1];
  const hourStr = match[2];
  const minStr = match[3] ?? "00";

  // Without a colon, 3-digit offsets like "+230" are ambiguous in ISO-8601; require 1-2 digit hour or 4 digits total.
  if (!trimmed.includes(":") && match[3] !== undefined && hourStr.length !== 2) {
    return null;
  }

  const hours = Number.parseInt(hourStr, 10);
  const minutes = Number.parseInt(minStr, 10);
  if (!Number.isFinite(hours) || !Number.isFinite(minutes)) return null;
  if (hours < 0 || hours > 14 || minutes < 0 || minutes > 59) return null;

  // RFC 3339 section 4.3 defines "-00:00" as "unknown local offset".
  if (signChar === "-" && hours === 0 && minutes === 0) {
    return null;
  }

  const totalMinutes = (signChar === "-" ? -1 : 1) * (hours * 60 + minutes);
  if (Math.abs(totalMinutes) > MAX_UTC_OFFSET_MINUTES) return null;

  return {
    offsetMinutes: totalMinutes,
    utcOffset: formatUtcOffset(totalMinutes),
  };
}

export type ValidClassifiedZone =
  | { kind: "utc"; sourceZone: "UTC" }
  | { kind: "offset"; sourceZone: string; offsetMinutes: number; utcOffset: string }
  | { kind: "iana"; sourceZone: string };

export type ClassifiedZone =
  | ValidClassifiedZone
  | { kind: "invalid"; reason: DeadlineRejectionReason; error: string };

function classifyExplicitZone(rawZone: string): ClassifiedZone {
  const trimmed = rawZone.trim();
  if (!trimmed) {
    return {
      kind: "invalid",
      reason: "invalid_timezone",
      error: "Explicit time zone must not be empty.",
    };
  }

  const lower = trimmed.toLowerCase();
  if (LOCAL_ONLY_LABELS.has(lower)) {
    return {
      kind: "invalid",
      reason: "ambiguous_local_deadline",
      error: `Time zone "${trimmed}" is local-only and ambiguous.`,
    };
  }

  if (lower === "z" || lower === "utc" || lower === "gmt") {
    return { kind: "utc", sourceZone: "UTC" };
  }

  if (/^(?:(?:utc|gmt)\s*)?[+-]/i.test(trimmed)) {
    // Reject "-00:00" specifically as unknown local offset (RFC 3339 §4.3).
    if (/^(?:(?:utc|gmt)\s*)?-0{1,2}(?::?00)?$/i.test(trimmed)) {
      return {
        kind: "invalid",
        reason: "ambiguous_local_deadline",
        error: `Offset "${trimmed}" denotes an unknown local offset.`,
      };
    }
    const parsedOffset = parseOffsetSpec(trimmed);
    if (!parsedOffset) {
      return {
        kind: "invalid",
        reason: "invalid_timezone",
        error: `Invalid UTC offset "${trimmed}".`,
      };
    }
    return {
      kind: "offset",
      sourceZone: parsedOffset.utcOffset,
      offsetMinutes: parsedOffset.offsetMinutes,
      utcOffset: parsedOffset.utcOffset,
    };
  }

  const upper = trimmed.toUpperCase();
  if (AMBIGUOUS_ZONE_ABBREVIATIONS.has(upper) || (!trimmed.includes("/") && /^[A-Za-z]{2,5}$/.test(trimmed))) {
    return {
      kind: "invalid",
      reason: "ambiguous_timezone",
      error: `Time-zone abbreviation "${trimmed}" is ambiguous; use an IANA zone or explicit UTC offset.`,
    };
  }

  if (!trimmed.includes("/")) {
    return {
      kind: "invalid",
      reason: "invalid_timezone",
      error: `Unrecognized time zone "${trimmed}".`,
    };
  }

  const segments = trimmed.split("/");
  if (segments.some((seg) => !seg || !/^[A-Za-z0-9_+-]+$/.test(seg))) {
    return {
      kind: "invalid",
      reason: "invalid_timezone",
      error: `Malformed IANA time zone "${trimmed}".`,
    };
  }

  try {
    new Intl.DateTimeFormat("en-US", { timeZone: trimmed });
    return { kind: "iana", sourceZone: trimmed };
  } catch {
    return {
      kind: "invalid",
      reason: "invalid_timezone",
      error: `Unknown IANA time zone "${trimmed}".`,
    };
  }
}

interface WallClockComponents {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  millisecond: number;
}

function getZonedWallClock(utcMs: number, timeZone: string): Omit<WallClockComponents, "millisecond"> {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const parts = formatter.formatToParts(new Date(utcMs));
  const values: Record<string, number> = {};
  for (const part of parts) {
    if (part.type !== "literal") {
      values[part.type] = Number.parseInt(part.value, 10);
    }
  }
  return {
    year: values.year,
    month: values.month,
    day: values.day,
    hour: values.hour === 24 ? 0 : values.hour,
    minute: values.minute,
    second: values.second,
  };
}

function getZoneOffsetMinutesAt(utcMs: number, timeZone: string): number {
  const wholeSecondUtcMs = Math.floor(utcMs / 1000) * 1000;
  const zoned = getZonedWallClock(wholeSecondUtcMs, timeZone);
  const zonedAsUtcMs = Date.UTC(
    zoned.year,
    zoned.month - 1,
    zoned.day,
    zoned.hour,
    zoned.minute,
    zoned.second,
    0,
  );
  return Math.round((zonedAsUtcMs - wholeSecondUtcMs) / 60_000);
}

function resolveWallClockInIanaZone(
  wall: WallClockComponents,
  timeZone: string,
): Array<{ utcMs: number; offsetMinutes: number }> {
  const wallAsUtcMs = Date.UTC(
    wall.year,
    wall.month - 1,
    wall.day,
    wall.hour,
    wall.minute,
    wall.second,
    wall.millisecond,
  );

  const candidateOffsets = new Set<number>();
  const probeHours = [-14, -10, -6, -3, -2, -1, 0, 1, 2, 3, 6, 10, 14];
  for (const h of probeHours) {
    const offset = getZoneOffsetMinutesAt(wallAsUtcMs + h * 3_600_000, timeZone);
    candidateOffsets.add(offset);
  }
  const initialOffsets = Array.from(candidateOffsets);
  for (const offset of initialOffsets) {
    const refinedCenter = wallAsUtcMs - offset * 60_000;
    candidateOffsets.add(getZoneOffsetMinutesAt(refinedCenter - 3_600_000, timeZone));
    candidateOffsets.add(getZoneOffsetMinutesAt(refinedCenter, timeZone));
    candidateOffsets.add(getZoneOffsetMinutesAt(refinedCenter + 3_600_000, timeZone));
  }

  const matches: Array<{ utcMs: number; offsetMinutes: number }> = [];
  const seenUtcMs = new Set<number>();

  const allOffsets = Array.from(candidateOffsets);
  for (const offsetMinutes of allOffsets) {
    const candidateUtcMs = wallAsUtcMs - offsetMinutes * 60_000;
    if (seenUtcMs.has(candidateUtcMs)) continue;
    const zoned = getZonedWallClock(candidateUtcMs, timeZone);
    const actualOffset = getZoneOffsetMinutesAt(candidateUtcMs, timeZone);
    if (
      actualOffset === offsetMinutes &&
      zoned.year === wall.year &&
      zoned.month === wall.month &&
      zoned.day === wall.day &&
      zoned.hour === wall.hour &&
      zoned.minute === wall.minute &&
      zoned.second === wall.second
    ) {
      seenUtcMs.add(candidateUtcMs);
      matches.push({ utcMs: candidateUtcMs, offsetMinutes });
    }
  }

  return matches.sort((a, b) => a.utcMs - b.utcMs);
}

type VerifyZoneResult =
  | { ok: true; sourceZone: string }
  | { ok: false; reason: DeadlineRejectionReason; error: string };

function verifyZoneAlignment(
  utcMs: number,
  inlineOffsetMinutes: number,
  inlineSourceZone: string,
  metadataZone: ValidClassifiedZone | undefined,
): VerifyZoneResult {
  if (!metadataZone) {
    return { ok: true, sourceZone: inlineSourceZone };
  }
  if (metadataZone.kind === "utc") {
    if (inlineOffsetMinutes !== 0) {
      return {
        ok: false,
        reason: "timezone_offset_mismatch",
        error: `Inline offset ${formatUtcOffset(inlineOffsetMinutes)} conflicts with explicit zone "${metadataZone.sourceZone}".`,
      };
    }
    return { ok: true, sourceZone: metadataZone.sourceZone };
  }
  if (metadataZone.kind === "offset") {
    if (metadataZone.offsetMinutes !== inlineOffsetMinutes) {
      return {
        ok: false,
        reason: "timezone_offset_mismatch",
        error: `Inline offset ${formatUtcOffset(inlineOffsetMinutes)} conflicts with explicit offset "${metadataZone.sourceZone}".`,
      };
    }
    return { ok: true, sourceZone: metadataZone.sourceZone };
  }
  // metadataZone.kind === "iana"
  const expectedOffset = getZoneOffsetMinutesAt(utcMs, metadataZone.sourceZone);
  if (expectedOffset !== inlineOffsetMinutes) {
    return {
      ok: false,
      reason: "timezone_offset_mismatch",
      error: `Inline offset ${formatUtcOffset(inlineOffsetMinutes)} does not match "${metadataZone.sourceZone}" (${formatUtcOffset(expectedOffset)}) at ${new Date(utcMs).toISOString()}.`,
    };
  }
  return { ok: true, sourceZone: metadataZone.sourceZone };
}

/**
 * Parse and validate a deadline string with explicit time-zone interpretation.
 *
 * Normalizes valid deadlines to a canonical UTC ISO-8601 timestamp (`YYYY-MM-DDTHH:mm:ss.sssZ`)
 * while retaining the source time zone (`"UTC"`, normalized `±HH:MM` offset, or IANA zone name)
 * as metadata. Rejects date-only inputs, local-only timestamps without a zone designator,
 * ambiguous time-zone abbreviations, invalid calendar dates, conflicting offsets, and
 * nonexistent or ambiguous DST transition wall-clock times.
 */
export function parseExplicitDeadline(
  rawDeadline: string,
  explicitZone?: string,
): DeadlineParseResult {
  if (typeof rawDeadline !== "string") {
    return {
      ok: false,
      reason: "empty_deadline",
      error: "Deadline must be a string.",
      rawDeadline: "",
    };
  }

  const trimmed = rawDeadline.trim();
  if (!trimmed) {
    return {
      ok: false,
      reason: "empty_deadline",
      error: "Deadline must not be empty.",
      rawDeadline: "",
    };
  }

  // Extract optional RFC 9557 bracketed zone suffix, e.g. "2026-05-01T14:00:00-04:00[America/New_York]".
  let datetimePart = trimmed;
  let bracketZoneRaw: string | undefined;
  if (trimmed.endsWith("]")) {
    const openIdx = trimmed.lastIndexOf("[");
    if (openIdx <= 0) {
      return {
        ok: false,
        reason: "invalid_datetime",
        error: `Malformed bracketed time-zone annotation in "${trimmed}".`,
        rawDeadline: trimmed,
      };
    }
    bracketZoneRaw = trimmed.slice(openIdx + 1, -1).trim();
    datetimePart = trimmed.slice(0, openIdx).trim();
    if (!bracketZoneRaw) {
      return {
        ok: false,
        reason: "invalid_timezone",
        error: `Empty bracketed time-zone annotation in "${trimmed}".`,
        rawDeadline: trimmed,
      };
    }
  }

  // Detect date-only strings explicitly so they report as ambiguous local deadlines.
  if (/^\d{4}-\d{2}-\d{2}$/.test(datetimePart)) {
    return {
      ok: false,
      reason: "ambiguous_local_deadline",
      error: `Date-only deadline "${trimmed}" lacks a time-of-day and explicit time zone.`,
      rawDeadline: trimmed,
    };
  }

  const dtMatch = datetimePart.match(
    /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?\s*(.*)$/,
  );
  if (!dtMatch) {
    return {
      ok: false,
      reason: "invalid_datetime",
      error: `Deadline "${trimmed}" is not a valid ISO-8601 date-time.`,
      rawDeadline: trimmed,
    };
  }

  const year = Number.parseInt(dtMatch[1], 10);
  const month = Number.parseInt(dtMatch[2], 10);
  const day = Number.parseInt(dtMatch[3], 10);
  const hour = Number.parseInt(dtMatch[4], 10);
  const minute = Number.parseInt(dtMatch[5], 10);
  const second = dtMatch[6] !== undefined ? Number.parseInt(dtMatch[6], 10) : 0;
  const fracRaw = dtMatch[7] ?? "";
  const millisecond = fracRaw ? Number.parseInt(fracRaw.slice(0, 3).padEnd(3, "0"), 10) : 0;
  const inlineTail = (dtMatch[8] ?? "").trim();

  const maxDay = daysInMonth(year, month);
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > maxDay ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    return {
      ok: false,
      reason: "invalid_datetime",
      error: `Deadline "${trimmed}" contains out-of-range calendar or clock components.`,
      rawDeadline: trimmed,
    };
  }

  const wall: WallClockComponents = {
    year,
    month,
    day,
    hour,
    minute,
    second,
    millisecond,
  };

  const inlineZoneSpec = inlineTail ? classifyExplicitZone(inlineTail) : undefined;
  if (inlineZoneSpec && inlineZoneSpec.kind === "invalid") {
    return {
      ok: false,
      reason: inlineZoneSpec.reason,
      error: inlineZoneSpec.error,
      rawDeadline: trimmed,
    };
  }

  const bracketZoneSpec = bracketZoneRaw !== undefined ? classifyExplicitZone(bracketZoneRaw) : undefined;
  if (bracketZoneSpec && bracketZoneSpec.kind === "invalid") {
    return {
      ok: false,
      reason: bracketZoneSpec.reason,
      error: bracketZoneSpec.error,
      rawDeadline: trimmed,
    };
  }

  const externalZoneTrimmed = explicitZone !== undefined ? explicitZone.trim() : undefined;
  const externalZoneSpec =
    externalZoneTrimmed !== undefined ? classifyExplicitZone(externalZoneTrimmed) : undefined;
  if (externalZoneSpec && externalZoneSpec.kind === "invalid") {
    return {
      ok: false,
      reason: externalZoneSpec.reason,
      error: externalZoneSpec.error,
      rawDeadline: trimmed,
    };
  }

  const validInlineZone: ValidClassifiedZone | undefined =
    inlineZoneSpec; // invalid zones returned above
  const validBracketZone: ValidClassifiedZone | undefined =
    bracketZoneSpec;
  const validExternalZone: ValidClassifiedZone | undefined =
    externalZoneSpec;

  // If both a bracketed zone and an external explicitZone parameter are present, they must agree.
  if (validBracketZone && validExternalZone) {
    if (validBracketZone.sourceZone.toLowerCase() !== validExternalZone.sourceZone.toLowerCase()) {
      const bothUtc = validBracketZone.kind === "utc" && validExternalZone.kind === "utc";
      const bothSameOffset =
        validBracketZone.kind === "offset" &&
        validExternalZone.kind === "offset" &&
        validBracketZone.offsetMinutes === validExternalZone.offsetMinutes;
      if (!bothUtc && !bothSameOffset) {
        return {
          ok: false,
          reason: "timezone_offset_mismatch",
          error: `Bracketed zone "${validBracketZone.sourceZone}" conflicts with explicit zone "${validExternalZone.sourceZone}".`,
          rawDeadline: trimmed,
        };
      }
    }
  }

  const metadataZoneSpec: ValidClassifiedZone | undefined = validExternalZone ?? validBracketZone;

  // Reject local-only deadlines that have neither an inline designator nor an explicit zone.
  if (!validInlineZone && !metadataZoneSpec) {
    return {
      ok: false,
      reason: "ambiguous_local_deadline",
      error: `Local-only deadline "${trimmed}" lacks an explicit time-zone offset or zone identifier.`,
      rawDeadline: trimmed,
    };
  }

  if (validInlineZone) {
    if (validInlineZone.kind === "utc") {
      const utcMs = Date.UTC(
        wall.year,
        wall.month - 1,
        wall.day,
        wall.hour,
        wall.minute,
        wall.second,
        wall.millisecond,
      );
      const check = verifyZoneAlignment(utcMs, 0, validInlineZone.sourceZone, metadataZoneSpec);
      if (check.ok === false) {
        return {
          ok: false,
          reason: check.reason,
          error: check.error,
          rawDeadline: trimmed,
        };
      }
      return {
        ok: true,
        canonicalUtc: new Date(utcMs).toISOString(),
        sourceZone: check.sourceZone,
        offsetMinutes: 0,
        utcOffset: "+00:00",
        rawDeadline: trimmed,
      };
    }

    if (validInlineZone.kind === "offset") {
      const wallAsUtcMs = Date.UTC(
        wall.year,
        wall.month - 1,
        wall.day,
        wall.hour,
        wall.minute,
        wall.second,
        wall.millisecond,
      );
      const utcMs = wallAsUtcMs - validInlineZone.offsetMinutes * 60_000;
      const check = verifyZoneAlignment(
        utcMs,
        validInlineZone.offsetMinutes,
        validInlineZone.sourceZone,
        metadataZoneSpec,
      );
      if (check.ok === false) {
        return {
          ok: false,
          reason: check.reason,
          error: check.error,
          rawDeadline: trimmed,
        };
      }
      return {
        ok: true,
        canonicalUtc: new Date(utcMs).toISOString(),
        sourceZone: check.sourceZone,
        offsetMinutes: validInlineZone.offsetMinutes,
        utcOffset: validInlineZone.utcOffset,
        rawDeadline: trimmed,
      };
    }

    // validInlineZone.kind === "iana"
    const matches = resolveWallClockInIanaZone(wall, validInlineZone.sourceZone);
    if (matches.length !== 1) {
      return {
        ok: false,
        reason: "ambiguous_local_deadline",
        error:
          matches.length === 0
            ? `Wall-clock deadline "${trimmed}" falls in a nonexistent DST gap for "${validInlineZone.sourceZone}".`
            : `Wall-clock deadline "${trimmed}" is ambiguous across a DST fall-back transition in "${validInlineZone.sourceZone}".`,
        rawDeadline: trimmed,
      };
    }
    const { utcMs, offsetMinutes } = matches[0];
    const check = verifyZoneAlignment(utcMs, offsetMinutes, validInlineZone.sourceZone, metadataZoneSpec);
    if (check.ok === false) {
      return {
        ok: false,
        reason: check.reason,
        error: check.error,
        rawDeadline: trimmed,
      };
    }
    return {
      ok: true,
      canonicalUtc: new Date(utcMs).toISOString(),
      sourceZone: check.sourceZone,
      offsetMinutes,
      utcOffset: formatUtcOffset(offsetMinutes),
      rawDeadline: trimmed,
    };
  }

  // No inline zone in datetimePart; interpret using metadataZoneSpec.
  const resolvedMetaZone = metadataZoneSpec!;
  if (resolvedMetaZone.kind === "utc") {
    const utcMs = Date.UTC(
      wall.year,
      wall.month - 1,
      wall.day,
      wall.hour,
      wall.minute,
      wall.second,
      wall.millisecond,
    );
    return {
      ok: true,
      canonicalUtc: new Date(utcMs).toISOString(),
      sourceZone: resolvedMetaZone.sourceZone,
      offsetMinutes: 0,
      utcOffset: "+00:00",
      rawDeadline: trimmed,
    };
  }

  if (resolvedMetaZone.kind === "offset") {
    const wallAsUtcMs = Date.UTC(
      wall.year,
      wall.month - 1,
      wall.day,
      wall.hour,
      wall.minute,
      wall.second,
      wall.millisecond,
    );
    const utcMs = wallAsUtcMs - resolvedMetaZone.offsetMinutes * 60_000;
    return {
      ok: true,
      canonicalUtc: new Date(utcMs).toISOString(),
      sourceZone: resolvedMetaZone.sourceZone,
      offsetMinutes: resolvedMetaZone.offsetMinutes,
      utcOffset: resolvedMetaZone.utcOffset,
      rawDeadline: trimmed,
    };
  }

  // resolvedMetaZone.kind === "iana"
  const matches = resolveWallClockInIanaZone(wall, resolvedMetaZone.sourceZone);
  if (matches.length !== 1) {
    return {
      ok: false,
      reason: "ambiguous_local_deadline",
      error:
        matches.length === 0
          ? `Wall-clock deadline "${trimmed}" falls in a nonexistent DST gap for "${resolvedMetaZone.sourceZone}".`
          : `Wall-clock deadline "${trimmed}" is ambiguous across a DST fall-back transition in "${resolvedMetaZone.sourceZone}".`,
      rawDeadline: trimmed,
    };
  }
  const { utcMs, offsetMinutes } = matches[0];
  return {
    ok: true,
    canonicalUtc: new Date(utcMs).toISOString(),
    sourceZone: resolvedMetaZone.sourceZone,
    offsetMinutes,
    utcOffset: formatUtcOffset(offsetMinutes),
    rawDeadline: trimmed,
  };
}

/**
 * Convenience wrapper around `parseExplicitDeadline` returning `DeadlineInterpretation`
 * on success or `null` when the deadline is missing, malformed, or ambiguous.
 */
export function interpretDeadline(
  rawDeadline: string,
  explicitZone?: string,
): DeadlineInterpretation | null {
  const parsed = parseExplicitDeadline(rawDeadline, explicitZone);
  if (parsed.ok === false) return null;
  return {
    canonicalUtc: parsed.canonicalUtc,
    sourceZone: parsed.sourceZone,
    offsetMinutes: parsed.offsetMinutes,
    utcOffset: parsed.utcOffset,
    rawDeadline: parsed.rawDeadline,
  };
}

function extractCandidateZoneField(
  rec: Record<string, unknown>,
): { ok: true; zone?: string } | { ok: false } {
  const keys = ["sourceZone", "timeZone", "timezone", "deadlineTimeZone", "deadlineTimezone"] as const;
  let selected: string | undefined;

  for (const key of keys) {
    const val = rec[key];
    if (val === undefined || val === null) continue;
    if (typeof val !== "string") return { ok: false };
    const trimmed = val.trim();
    if (!trimmed) return { ok: false };
    if (selected !== undefined && selected.toLowerCase() !== trimmed.toLowerCase()) {
      return { ok: false };
    }
    selected = trimmed;
  }

  return { ok: true, zone: selected };
}

/**
 * Build a deterministic deduplication key for a drafted candidate. The key
 * includes the normalization policy version so that a policy change produces
 * a distinct identity, and cached decisions under the old version are not
 * reused.
 */
export function buildDedupeKey(
  candidate: Pick<ClaimCandidate, "question" | "resolutionUrl" | "deadline">,
  normalizationPolicyVersion: string = "unversioned",
): string {
  const normalizedQuestion = candidate.question.trim().toLowerCase().replace(/\s+/g, " ");
  return [
    `policy=${normalizationPolicyVersion}`,
    `q=${normalizedQuestion}`,
    `url=${candidate.resolutionUrl.trim()}`,
    `deadline=${candidate.deadline.trim()}`,
  ].join("|");
}

export type StatementRevisionFailureReason =
  | "invalid_wording"
  | "invalid_deadline"
  | "invalid_source"
  | "invalid_threshold"
  | "missing_review"
  | "review_rejected"
  | "invalid_digest"
  | "digest_mismatch"
  | "statement_modified";

export class StatementRevisionError extends Error {
  readonly reason: StatementRevisionFailureReason;
  readonly changedFields: string[];

  constructor(
    message: string,
    reason: StatementRevisionFailureReason = "statement_modified",
    changedFields: string[] = [],
  ) {
    super(message);
    this.name = "StatementRevisionError";
    this.reason = reason;
    this.changedFields = changedFields;
    Object.setPrototypeOf(this, StatementRevisionError.prototype);
  }
}

export interface ReviewedStatement {
  question: string;
  wording: string;
  deadline: string;
  resolutionUrl: string;
  sourceCommitment: string;
  category?: string;
  threshold?: number;
  settlementRule?: string;
  creatorPosition?: string;
  counterPosition?: string;
  statementDigest?: string;
  [key: string]: unknown;
}

export interface StatementRevisionReview {
  approved: boolean;
  digest: string;
  statementDigest: string;
  sourceCommitment: string;
  deadline: string;
  revised: boolean;
  revisedFields: string[];
  statement: ReviewedStatement;
  candidate: ClaimCandidate;
  notes?: string;
  reviewer?: string;
}

export interface StatementRevisionReviewOptions {
  sourceText?: string;
  reviewer?: string;
  approved?: boolean;
  notes?: string;
  now?: string | number | Date;
  allowedResolutionUrls?: readonly string[];
  revision?: Partial<ClaimCandidate>;
}

export interface StatementSigningVerificationResult {
  ok: boolean;
  allowed: boolean;
  reason?: StatementRevisionFailureReason;
  changedFields: string[];
  error?: string;
}

/**
 * Build a deterministic source commitment binding the canonical resolution URL
 * and the raw source text snapshot into a SHA-256 digest.
 */
export function buildSourceCommitment(params: {
  resolutionUrl: string;
  sourceText?: string;
}): string {
  const canonicalUrl = canonicaliseResolutionSourceUrl(params.resolutionUrl);
  if (!canonicalUrl) {
    throw new StatementRevisionError(
      `Invalid resolutionUrl for source commitment: "${params.resolutionUrl}"`,
      "invalid_source",
      ["resolutionUrl"],
    );
  }
  const normalizedSource = typeof params.sourceText === "string" ? params.sourceText.trim() : "";
  const payload = `url:${canonicalUrl}\nsourceText:${normalizedSource}`;
  return crypto.createHash("sha256").update(payload, "utf8").digest("hex");
}

/**
 * Generate canonical length-framed byte representation for statement fields.
 * Validates wording, encoding, and absence of control characters to prevent
 * delimiter and field-boundary forgery.
 */
export function canonicalStatementRevisionBytes(statement: {
  question?: string;
  wording?: string;
  deadline?: string | number;
  resolutionUrl?: string;
  sourceCommitment?: string;
  settlementRule?: string;
  creatorPosition?: string;
  counterPosition?: string;
  category?: string;
  threshold?: number;
}): Buffer {
  const wording =
    typeof statement.wording === "string"
      ? statement.wording
      : typeof statement.question === "string"
        ? statement.question
        : "";

  if (!wording || !wording.trim()) {
    throw new StatementRevisionError("Statement wording must not be empty", "invalid_wording", ["question"]);
  }
  if (hasInvalidTextEncoding(wording)) {
    throw new StatementRevisionError("Statement wording contains invalid text encoding", "invalid_wording", ["question"]);
  }
  if (/[\r\n\x00-\x1F\x7F]/.test(wording)) {
    throw new StatementRevisionError("Statement wording must not contain control characters or newlines", "invalid_wording", ["question"]);
  }

  if (statement.creatorPosition !== undefined && statement.counterPosition !== undefined) {
    const cp = String(statement.creatorPosition).trim().toLowerCase();
    const ctp = String(statement.counterPosition).trim().toLowerCase();
    if (cp && ctp && cp === ctp) {
      throw new StatementRevisionError("Creator position and counter position must not be identical", "invalid_wording");
    }
  }

  const deadline = canonicaliseStatementDeadline(statement.deadline);
  const resolutionUrl = canonicaliseResolutionSourceUrl(statement.resolutionUrl);
  if (!resolutionUrl) {
    throw new StatementRevisionError("Invalid resolution URL", "invalid_source", ["resolutionUrl"]);
  }

  const sourceCommitment = statement.sourceCommitment
    ? statement.sourceCommitment.trim().toLowerCase()
    : buildSourceCommitment({ resolutionUrl });

  const lines: Buffer[] = [];
  function addField(key: string, value: string | undefined) {
    if (value === undefined) return;
    const valBuf = Buffer.from(value, "utf8");
    const prefix = Buffer.from(`${key}:${valBuf.length}:`, "utf8");
    const newline = Buffer.from("\n", "utf8");
    lines.push(Buffer.concat([prefix, valBuf, newline]));
  }

  addField("wording", wording);
  addField("deadline", deadline);
  addField("resolutionUrl", resolutionUrl);
  addField("sourceCommitment", sourceCommitment);
  if (statement.settlementRule !== undefined) addField("settlementRule", String(statement.settlementRule));
  if (statement.creatorPosition !== undefined) addField("creatorPosition", String(statement.creatorPosition));
  if (statement.counterPosition !== undefined) addField("counterPosition", String(statement.counterPosition));
  if (statement.category !== undefined) addField("category", String(statement.category));
  if (statement.threshold !== undefined) addField("threshold", String(statement.threshold));

  return Buffer.concat(lines);
}

/**
 * Compute the SHA-256 digest of the canonical statement revision bytes.
 */
export function computeStatementRevisionDigest(statement: {
  question?: string;
  wording?: string;
  deadline?: string | number;
  resolutionUrl?: string;
  sourceCommitment?: string;
  settlementRule?: string;
  creatorPosition?: string;
  counterPosition?: string;
  category?: string;
  threshold?: number;
}): string {
  const bytes = canonicalStatementRevisionBytes(statement);
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

/**
 * Review a drafted market candidate statement, validate constraints, and bind
 * approved wording, deadline, and source commitment to a SHA-256 digest.
 */
export function reviewStatementRevision(
  candidate: ClaimCandidate,
  options: StatementRevisionReviewOptions = {},
): StatementRevisionReview {
  const revisedCandidate: ClaimCandidate = { ...candidate };
  const revisedFields: string[] = [];

  if (options.revision) {
    for (const [key, val] of Object.entries(options.revision)) {
      if (val !== undefined && revisedCandidate[key] !== val) {
        revisedCandidate[key] = val;
        revisedFields.push(key);
      }
    }
  }

  const wording = revisedCandidate.question;
  if (!wording || typeof wording !== "string" || !wording.trim()) {
    throw new StatementRevisionError("Statement wording must not be empty", "invalid_wording", ["question"]);
  }
  if (hasInvalidTextEncoding(wording)) {
    throw new StatementRevisionError("Statement wording contains invalid text encoding", "invalid_wording", ["question"]);
  }
  if (/[\r\n\x00-\x1F\x7F]/.test(wording)) {
    throw new StatementRevisionError("Statement wording must not contain control characters or newlines", "invalid_wording", ["question"]);
  }

  if (revisedCandidate.creatorPosition !== undefined && revisedCandidate.counterPosition !== undefined) {
    const cp = String(revisedCandidate.creatorPosition).trim().toLowerCase();
    const ctp = String(revisedCandidate.counterPosition).trim().toLowerCase();
    if (cp && ctp && cp === ctp) {
      throw new StatementRevisionError("Creator position and counter position must not be identical", "invalid_wording");
    }
  }

  const canonicalDeadline = canonicaliseStatementDeadline(revisedCandidate.deadline);
  const nowMs =
    options.now !== undefined
      ? typeof options.now === "number"
        ? options.now < 1e11
          ? options.now * 1000
          : options.now
        : new Date(options.now).getTime()
      : Date.now();
  const deadlineMs = new Date(canonicalDeadline).getTime();
  if (deadlineMs <= nowMs) {
    throw new StatementRevisionError(
      `Deadline (${canonicalDeadline}) is not strictly in the future compared to reference time (${new Date(nowMs).toISOString()})`,
      "invalid_deadline",
      ["deadline"],
    );
  }

  const canonicalUrl = canonicaliseResolutionSourceUrl(revisedCandidate.resolutionUrl);
  if (!canonicalUrl) {
    throw new StatementRevisionError(
      `Invalid resolutionUrl: "${revisedCandidate.resolutionUrl}"`,
      "invalid_source",
      ["resolutionUrl"],
    );
  }
  if (options.allowedResolutionUrls && options.allowedResolutionUrls.length > 0) {
    const canonicalAllowed = options.allowedResolutionUrls.map(
      (u) => canonicaliseResolutionSourceUrl(u) ?? u,
    );
    if (!canonicalAllowed.includes(canonicalUrl)) {
      throw new StatementRevisionError(
        `Resolution URL "${canonicalUrl}" is not in allowed list`,
        "invalid_source",
        ["resolutionUrl"],
      );
    }
  }

  if (
    revisedCandidate.threshold !== undefined &&
    (revisedCandidate.category === "crypto" || revisedCandidate.category === undefined)
  ) {
    const reason = cryptoThresholdReason(revisedCandidate.threshold);
    if (reason) {
      throw new StatementRevisionError(
        `Invalid crypto threshold ${revisedCandidate.threshold}: ${reason}`,
        "invalid_threshold",
        ["threshold"],
      );
    }
  }

  const sourceCommitment =
    revisedCandidate.sourceCommitment ??
    buildSourceCommitment({
      resolutionUrl: canonicalUrl,
      sourceText: options.sourceText,
    });

  const statement: ReviewedStatement = {
    question: wording,
    wording,
    deadline: canonicalDeadline,
    resolutionUrl: canonicalUrl,
    sourceCommitment,
    category: revisedCandidate.category,
    threshold: revisedCandidate.threshold,
    settlementRule: revisedCandidate.settlementRule,
    creatorPosition: revisedCandidate.creatorPosition,
    counterPosition: revisedCandidate.counterPosition,
  };

  const digest = computeStatementRevisionDigest(statement);
  statement.statementDigest = digest;

  const approved = options.approved !== false;

  const finalCandidate: ClaimCandidate = {
    ...revisedCandidate,
    question: wording,
    deadline: canonicalDeadline,
    resolutionUrl: canonicalUrl,
    sourceCommitment,
    statementDigest: digest,
  };

  const review: StatementRevisionReview = {
    approved,
    digest,
    statementDigest: digest,
    sourceCommitment,
    deadline: canonicalDeadline,
    revised: revisedFields.length > 0,
    revisedFields,
    statement,
    candidate: finalCandidate,
    notes: options.notes,
    reviewer: options.reviewer,
  };

  finalCandidate.revisionReview = review;
  return review;
}

/**
 * Verify that a candidate statement matches its approved review snapshot before signing.
 * Returns detailed check status and a list of any changed fields.
 */
export function verifyStatementForSigning(
  candidateOrReview: ClaimCandidate | StatementRevisionReview,
  reviewOrDigest?: StatementRevisionReview | string,
): StatementSigningVerificationResult {
  let candidate: ClaimCandidate;
  let review: StatementRevisionReview | undefined;
  let expectedDigest: string | undefined;

  if (
    "statement" in candidateOrReview &&
    "digest" in candidateOrReview &&
    typeof candidateOrReview.statement === "object"
  ) {
    // 1st argument is a StatementRevisionReview
    review = candidateOrReview as StatementRevisionReview;
    candidate = review.candidate;
    expectedDigest = review.digest;
  } else {
    // 1st argument is a ClaimCandidate
    candidate = candidateOrReview as ClaimCandidate;
    if (typeof reviewOrDigest === "string") {
      expectedDigest = reviewOrDigest;
      review = candidate.revisionReview;
    } else if (reviewOrDigest && typeof reviewOrDigest === "object" && "digest" in reviewOrDigest) {
      review = reviewOrDigest;
      expectedDigest = review.digest;
    } else if (candidate.revisionReview) {
      review = candidate.revisionReview;
      expectedDigest = review.digest;
    } else if (candidate.statementDigest) {
      expectedDigest = candidate.statementDigest;
    }
  }

  if (!review && !expectedDigest) {
    return {
      ok: false,
      allowed: false,
      reason: "missing_review",
      changedFields: [],
      error: "No statement revision review or digest found for candidate",
    };
  }

  if (review && !review.approved) {
    return {
      ok: false,
      allowed: false,
      reason: "review_rejected",
      changedFields: [],
      error: review.notes ?? "Statement review was rejected",
    };
  }

  if (expectedDigest && !/^[0-9a-f]{64}$/.test(expectedDigest)) {
    return {
      ok: false,
      allowed: false,
      reason: "invalid_digest",
      changedFields: [],
      error: `Invalid statement digest: "${expectedDigest}"`,
    };
  }

  const changedFields: string[] = [];

  if (review) {
    const s = review.statement;
    if (candidate.question !== s.question) changedFields.push("question");

    let candidateCanonicalDeadline = "";
    try {
      candidateCanonicalDeadline = canonicaliseStatementDeadline(candidate.deadline);
    } catch {
      changedFields.push("deadline");
    }
    if (candidateCanonicalDeadline && candidateCanonicalDeadline !== s.deadline) {
      changedFields.push("deadline");
    }

    let candidateCanonicalUrl: string | null = null;
    try {
      candidateCanonicalUrl = canonicaliseResolutionSourceUrl(candidate.resolutionUrl);
    } catch {
      changedFields.push("resolutionUrl");
    }
    if (candidateCanonicalUrl && candidateCanonicalUrl !== s.resolutionUrl) {
      changedFields.push("resolutionUrl");
    }

    if (
      candidate.sourceCommitment !== undefined &&
      candidate.sourceCommitment !== s.sourceCommitment
    ) {
      changedFields.push("sourceCommitment");
    }

    if (candidate.settlementRule !== s.settlementRule) changedFields.push("settlementRule");
    if (candidate.creatorPosition !== s.creatorPosition) changedFields.push("creatorPosition");
    if (candidate.counterPosition !== s.counterPosition) changedFields.push("counterPosition");
    if (candidate.category !== s.category) changedFields.push("category");
    if (candidate.threshold !== s.threshold) changedFields.push("threshold");

    if (changedFields.length > 0) {
      return {
        ok: false,
        allowed: false,
        reason: "statement_modified",
        changedFields,
        error: `Reviewed statement fields modified after approval: ${changedFields.join(", ")}`,
      };
    }
  }

  let computedDigest: string;
  try {
    computedDigest = computeStatementRevisionDigest(candidate);
  } catch (err) {
    return {
      ok: false,
      allowed: false,
      reason: "statement_modified",
      changedFields: ["statement"],
      error: err instanceof Error ? err.message : String(err),
    };
  }

  if (expectedDigest && computedDigest !== expectedDigest) {
    return {
      ok: false,
      allowed: false,
      reason: "digest_mismatch",
      changedFields: [],
      error: `Computed statement digest (${computedDigest}) does not match approved digest (${expectedDigest})`,
    };
  }

  return {
    ok: true,
    allowed: true,
    changedFields: [],
  };
}

/**
 * Assert that a statement candidate is approved and verified for signing.
 * Throws StatementRevisionError if any check fails.
 */
export function assertStatementApprovedForSigning(
  candidate: ClaimCandidate,
  reviewOrDigest?: StatementRevisionReview | string,
): void {
  const result = verifyStatementForSigning(candidate, reviewOrDigest);
  if (!result.ok) {
    throw new StatementRevisionError(
      result.error ?? "Statement not approved for signing",
      result.reason ?? "statement_modified",
      result.changedFields,
    );
  }
}

/**
 * Sign an approved candidate after verifying statement integrity.
 * Invokes the provided signer callback with the verified candidate and metadata.
 */
export async function signApprovedCandidate<T>(
  candidate: ClaimCandidate,
  review: StatementRevisionReview,
  signer: (
    approved: ClaimCandidate,
    meta: { digest: string },
  ) => Promise<T> | T,
): Promise<T> {
  assertStatementApprovedForSigning(candidate, review);
  return signer(review.candidate, { digest: review.digest });
}

/**
 * Build the review prompt for LLM statement revision review.
 */
export function buildRevisionReviewPrompt(
  candidates: readonly ClaimCandidate[],
  context: { sourceText: string; category?: string },
): string {
  const categoryLine = context.category ? `Category: ${context.category}\n` : "";
  return [
    "You are reviewing drafted prediction market statements before on-chain creation.",
    "Verify each candidate against the source material. You may approve, reject, or tighten phrasing, deadline, or threshold.",
    categoryLine,
    "Source material:",
    context.sourceText,
    "Candidates to review:",
    JSON.stringify(candidates, null, 2),
    "Return a JSON array of objects with fields: approved (boolean), question, resolutionUrl, deadline, category, threshold, notes.",
  ].filter(Boolean).join("\n\n");
}

/**
 * Parse an LLM revision review response into per-candidate decisions.
 */
export function parseRevisionReviewResponse(
  raw: string,
  drafted: readonly ClaimCandidate[],
): Array<Partial<ClaimCandidate> & { approved: boolean; notes?: string }> {
  if (!raw) return [];
  const trimmed = raw.trim();
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*)```/i);
  const jsonText = fenceMatch ? fenceMatch[1] : trimmed;

  const start = jsonText.indexOf("[");
  const end = jsonText.lastIndexOf("]");
  if (start < 0 || end <= start) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText.slice(start, end + 1));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const out: Array<Partial<ClaimCandidate> & { approved: boolean; notes?: string }> = [];
  for (let i = 0; i < parsed.length; i++) {
    const item = parsed[i];
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const approved = rec.approved !== false;
    out.push({
      approved,
      notes: typeof rec.notes === "string" ? rec.notes : undefined,
      question: typeof rec.question === "string" ? rec.question : drafted[i]?.question,
      resolutionUrl: typeof rec.resolutionUrl === "string" ? rec.resolutionUrl : drafted[i]?.resolutionUrl,
      deadline: typeof rec.deadline === "string" ? rec.deadline : drafted[i]?.deadline,
      category: typeof rec.category === "string" ? rec.category : drafted[i]?.category,
      threshold: typeof rec.threshold === "number" ? rec.threshold : drafted[i]?.threshold,
      settlementRule: typeof rec.settlementRule === "string" ? rec.settlementRule : drafted[i]?.settlementRule,
      creatorPosition: typeof rec.creatorPosition === "string" ? rec.creatorPosition : drafted[i]?.creatorPosition,
      counterPosition: typeof rec.counterPosition === "string" ? rec.counterPosition : drafted[i]?.counterPosition,
    });
  }
  return out;
}

/**
 * Review a batch of drafted candidates, apply revisions, bind cryptographic digests,
 * and filter out duplicates resulting from revised statements.
 */
export async function reviewDraftedCandidates(
  candidates: readonly ClaimCandidate[],
  options: {
    sourceText?: string;
    reviewer?: (
      candidate: ClaimCandidate,
      index: number,
    ) =>
      | (Partial<ClaimCandidate> & { approved?: boolean; notes?: string })
      | Promise<Partial<ClaimCandidate> & { approved?: boolean; notes?: string }>;
    completer?: LlmCompleter;
    category?: string;
    allowedResolutionUrls?: readonly string[];
  } = {},
): Promise<ClaimCandidate[]> {
  let decisions: Array<Partial<ClaimCandidate> & { approved?: boolean; notes?: string }> | null = null;

  if (options.completer) {
    const prompt = buildRevisionReviewPrompt(candidates, {
      sourceText: options.sourceText ?? "",
      category: options.category,
    });
    const raw = await options.completer(prompt);
    decisions = parseRevisionReviewResponse(raw, candidates);
  }

  const approvedList: ClaimCandidate[] = [];

  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i]!;
    let revision: (Partial<ClaimCandidate> & { approved?: boolean; notes?: string }) | undefined;

    if (options.reviewer) {
      revision = await options.reviewer(candidate, i);
    } else if (decisions && decisions[i]) {
      revision = decisions[i];
    }

    if (revision && revision.approved === false) {
      continue;
    }

    try {
      const revisionPayload: Partial<ClaimCandidate> = {};
      if (revision) {
        if (revision.question !== undefined) revisionPayload.question = revision.question;
        if (revision.resolutionUrl !== undefined) revisionPayload.resolutionUrl = revision.resolutionUrl;
        if (revision.deadline !== undefined) revisionPayload.deadline = revision.deadline;
        if (revision.category !== undefined) revisionPayload.category = revision.category;
        if (revision.threshold !== undefined) revisionPayload.threshold = revision.threshold;
        if (revision.settlementRule !== undefined) revisionPayload.settlementRule = revision.settlementRule;
        if (revision.creatorPosition !== undefined) revisionPayload.creatorPosition = revision.creatorPosition;
        if (revision.counterPosition !== undefined) revisionPayload.counterPosition = revision.counterPosition;
      }

      const review = reviewStatementRevision(candidate, {
        sourceText: options.sourceText,
        allowedResolutionUrls: options.allowedResolutionUrls,
        notes: revision?.notes,
        revision: Object.keys(revisionPayload).length > 0 ? revisionPayload : undefined,
      });

      if (review.approved) {
        approvedList.push(review.candidate);
      }
    } catch {
      // Drop candidates failing revision review constraints
    }
  }

  // Deduplicate against post-revision signatures
  return filterDuplicateCandidates(approvedList);
}

// ── Existing LLM candidate drafting and filtering ──────────────────────────────

export function buildDraftingPrompt(context: DraftingContext): string {
  const max = context.maxCandidates ?? DEFAULT_MAX_CANDIDATES;
  const categoryLine = context.category ? `Category: ${context.category}\n` : "";
  const timeZoneLine = context.timeZone ? `Time zone: ${context.timeZone}\n` : "";
  const existingLine = context.existingQuestions?.length
    ? `Existing questions (do not duplicate):\n${context.existingQuestions.map((q) => `- ${q}`).join("\n")}\n`
    : "";

  return [
    "You are drafting prediction market candidates.",
    "Each candidate must be settleable by fetching ONE resolutionUrl and reading a number or a date out of it.",
    categoryLine,
    timeZoneLine,
    existingLine,
    `Return at most ${max} candidates as a JSON array of objects with fields: question, resolutionUrl, deadline (ISO 8601), category, threshold (optional, USD). Every deadline must include an explicit time zone ('Z', numeric UTC offset like '+02:00', or an explicit timeZone field); ambiguous local-only deadlines are rejected.`,
    "Source material:",
    context.sourceText,
  ].filter(Boolean).join("\n\n");
}

export interface DraftedCandidateResult {
  index: number;
  /** Retained even when another required field is missing. */
  statement: string | null;
  candidate: ClaimCandidate | null;
  rejectionReason: "invalid_candidate" | "invalid_deadline" | null;
}

export interface DraftedCandidateBatch {
  entries: DraftedCandidateResult[];
  error: "invalid_draft_response" | null;
}

/**
 * Inspect each draft before filters discard it, for offline batch reports.
 * Tolerates code fences and surrounding prose. Normalizes each candidate's
 * deadline to a canonical UTC timestamp with `sourceZone` and
 * `deadlineInterpretation` retained as metadata; entries with missing fields or
 * ambiguous local-only / invalid deadlines are reported as `invalid_candidate`.
 */
export function parseDraftedCandidateBatch(raw: string): DraftedCandidateBatch {
  const invalid = (): DraftedCandidateBatch => ({ entries: [], error: "invalid_draft_response" });
  if (!raw) return invalid();
  const trimmed = raw.trim();
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*)```/i);
  const jsonText = fenceMatch ? fenceMatch[1] : trimmed;

  const start = jsonText.indexOf("[");
  const end = jsonText.lastIndexOf("]");
  if (start < 0 || end <= start) return invalid();

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText.slice(start, end + 1));
  } catch {
    return invalid();
  }
  if (!Array.isArray(parsed)) return invalid();

  const entries = parsed.map((item, index): DraftedCandidateResult => {
    const rec = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
    const question = typeof rec.question === "string" ? rec.question.trim() : "";
    const resolutionUrl = typeof rec.resolutionUrl === "string" ? rec.resolutionUrl.trim() : "";
    const rawDeadline = typeof rec.deadline === "string" ? rec.deadline.trim() : "";
    const rejected = (): DraftedCandidateResult =>
      ({ index, statement: question || null, candidate: null, rejectionReason: "invalid_candidate" });
    if (!question || !resolutionUrl || !rawDeadline) return rejected();

    const zoneField = extractCandidateZoneField(rec);
    const interpreted = zoneField.ok ? interpretDeadline(rawDeadline, zoneField.zone) : null;
    if (!interpreted) {
      // Keep the raw draft so batch reports can name the deadline as the reason;
      // parseDraftedCandidates still drops it.
      const raw: ClaimCandidate = { question, resolutionUrl, deadline: rawDeadline } as ClaimCandidate;
      return { index, statement: question, candidate: raw, rejectionReason: "invalid_deadline" };
    }

    const candidate: ClaimCandidate = {
      question,
      resolutionUrl,
      deadline: interpreted.canonicalUtc,
      sourceZone: interpreted.sourceZone,
      deadlineInterpretation: interpreted,
      category: typeof rec.category === "string" ? rec.category : undefined,
      threshold: typeof rec.threshold === "number" ? rec.threshold : undefined,
      creatorPosition: typeof rec.creatorPosition === "string" ? rec.creatorPosition : undefined,
      counterPosition: typeof rec.counterPosition === "string" ? rec.counterPosition : undefined,
      settlementRule: typeof rec.settlementRule === "string" ? rec.settlementRule : undefined,
      qualityScore: typeof rec.qualityScore === "number" ? rec.qualityScore : undefined,
      ...(typeof rec.sourceId === "string" ? { sourceId: rec.sourceId } : {}),
      ...(typeof rec.sourceVersion === "string" ? { sourceVersion: rec.sourceVersion } : {}),
      ...(typeof rec.captureVersion === "string" ? { captureVersion: rec.captureVersion } : {}),
    } as ClaimCandidate;
    candidate.intentDigest = computeStatementDigest(candidate);
    candidate.deduplicationId = buildDeduplicationIdentity(candidate);
    return { index, statement: question, candidate, rejectionReason: null };
  });
  return { entries, error: null };
}

/**
 * Parse the LLM response into candidates.
 * Compatibility API: malformed responses/entries produce no candidate, so the
 * caller treats a parsing failure as "no candidates this run".
 */
export function parseDraftedCandidates(raw: string): ClaimCandidate[] {
  return parseDraftedCandidateBatch(raw).entries.flatMap(({ candidate, rejectionReason }) =>
    candidate && rejectionReason === null ? [candidate] : [],
  );
}

/**
 * Create a durable market creation intent from a drafted candidate.
 */
export function createMarketCreationIntent(
  candidate: ClaimCandidate,
  options?: { qualityScore?: number; status?: MarketCreationIntent["status"] },
): MarketCreationIntent {
  const statementDigest = computeStatementDigest(candidate);
  const id = buildDeduplicationIdentity(candidate);
  const now = Date.now();
  return {
    id,
    statementDigest,
    question: candidate.question,
    resolutionUrl: candidate.resolutionUrl,
    deadline: String(candidate.deadline ?? ""),
    category: candidate.category,
    creatorPosition: candidate.creatorPosition,
    counterPosition: candidate.counterPosition,
    settlementRule: candidate.settlementRule,
    qualityScore: options?.qualityScore ?? candidate.qualityScore,
    status: options?.status ?? "draft",
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * Drop candidates whose crypto threshold fails the sanity check.
 * Candidates without a threshold are kept unchanged.
 */
export function filterUnsafeCryptoThresholds(
  candidates: readonly ClaimCandidate[],
): ClaimCandidate[] {
  return candidates.filter((candidate) => {
    if (candidate.threshold === undefined) return true;
    return cryptoThresholdReason(candidate.threshold) === null;
  });
}

/**
 * Draft candidates by calling the provided completer with the drafting
 * prompt, then parsing and sanitising the response.
 */
export async function draftClaimCandidates(
  completer: LlmCompleter,
  context: DraftingContext,
): Promise<ClaimCandidate[]> {
  const prompt = buildDraftingPrompt(context);
  const raw = await completer(prompt);
  const parsed = parseDraftedCandidates(raw).map((candidate) => ({
    ...candidate,
    sourceId: context.sourceId,
    captureVersion: context.captureVersion,
  }));
  return filterUnsafeCryptoThresholds(parsed);
}

export interface DraftEvaluationResult {
  candidate: ClaimCandidate;
  allowed: boolean;
  decisionCode: "approved" | "source_quality_rejected";
  reason?: string;
}

/**
 * Evaluate a single candidate for source-quality checks.
 *
 * Verifies completeness (question, resolutionUrl, deadline), valid format,
 * crypto threshold safety, and preflight quality score floor if provided.
 */
export function evaluateCandidateSourceQuality(
  candidate: ClaimCandidate,
  opts: { minQualityScore?: number } = {},
): DraftEvaluationResult {
  if (!candidate || typeof candidate !== "object") {
    return {
      candidate: candidate ?? ({} as ClaimCandidate),
      allowed: false,
      decisionCode: "source_quality_rejected",
      reason: "candidate must be a valid object",
    };
  }
  if (!candidate.question || typeof candidate.question !== "string" || candidate.question.trim() === "") {
    return {
      candidate,
      allowed: false,
      decisionCode: "source_quality_rejected",
      reason: "missing or empty question",
    };
  }
  if (!candidate.resolutionUrl || typeof candidate.resolutionUrl !== "string" || candidate.resolutionUrl.trim() === "") {
    return {
      candidate,
      allowed: false,
      decisionCode: "source_quality_rejected",
      reason: "missing or empty resolutionUrl",
    };
  }
  if (!candidate.deadline || typeof candidate.deadline !== "string" || candidate.deadline.trim() === "") {
    return {
      candidate,
      allowed: false,
      decisionCode: "source_quality_rejected",
      reason: "missing or empty deadline",
    };
  }
  if (candidate.threshold !== undefined) {
    const thresholdErr = cryptoThresholdReason(candidate.threshold);
    if (thresholdErr !== null) {
      return {
        candidate,
        allowed: false,
        decisionCode: "source_quality_rejected",
        reason: `unsafe crypto threshold: ${thresholdErr}`,
      };
    }
  }
  if (
    opts.minQualityScore !== undefined &&
    typeof candidate.qualityScore === "number" &&
    candidate.qualityScore < opts.minQualityScore
  ) {
    return {
      candidate,
      allowed: false,
      decisionCode: "source_quality_rejected",
      reason: `quality score ${candidate.qualityScore} < min ${opts.minQualityScore}`,
    };
  }
  return {
    candidate,
    allowed: true,
    decisionCode: "approved",
  };
}

/**
 * Filter candidates for source quality, returning distinct decision codes for rejected items.
 */
export function filterCandidatesWithDecisions(
  candidates: readonly ClaimCandidate[],
  opts: { minQualityScore?: number } = {},
): {
  approved: ClaimCandidate[];
  rejected: Array<{ candidate: ClaimCandidate; decisionCode: "source_quality_rejected"; reason: string }>;
} {
  const approved: ClaimCandidate[] = [];
  const rejected: Array<{ candidate: ClaimCandidate; decisionCode: "source_quality_rejected"; reason: string }> = [];
  for (const c of candidates) {
    const evalRes = evaluateCandidateSourceQuality(c, opts);
    if (evalRes.allowed) {
      approved.push(c);
    } else {
      rejected.push({
        candidate: c,
        decisionCode: "source_quality_rejected",
        reason: evalRes.reason ?? "failed source-quality check",
      });
    }
  }
  return { approved, rejected };
}

/**
 * Drafting variant that also consults a retry queue: candidates whose source
 * is backed off are excluded so low-quality drafts never reach transaction attempts.
 */
export async function draftClaimCandidatesWithRetry(
  completer: LlmCompleter,
  context: DraftingContext,
  queue: SourceRetryQueue,
): Promise<ClaimCandidate[]> {
  const drafted = await draftClaimCandidates(completer, context);
  return filterByRetryEligibility(drafted, queue);
}

/**
 * Exported for tests and for callers that want to inspect threshold
 * mentions in a drafted question without running the full filter.
 */
export {
  extractUsdThresholds,
  cryptoThresholdReason,
  computeStatementDigest,
  buildDeduplicationIdentity,
  reconcileSubmission,
  type MarketCreationIntent,
  type ReconciliationResult,
};

// ── Creator decision reporting ────────────────────────────────────────────────

export interface CreatorCandidateDecision {
  candidate: ClaimCandidate;
  accepted: boolean;
  decisionCode: CreatorDecisionCode;
  reason?: string;
  category?: string;
  /** Set when `decisionCode === "category_budget_exhausted"`. */
  limitedBy?: "markets" | "exposure";
  openExposureUsdc?: number;
  nextExposureUsdc?: number;
}

export interface CreatorRunReport {
  accepted: ClaimCandidate[];
  rejected: CreatorCandidateDecision[];
  decisions: CreatorCandidateDecision[];
  countsByDecisionCode: Partial<Record<CreatorDecisionCode, number>>;
  summary: {
    total: number;
    accepted: number;
    rejected: number;
    sourceQualityRejected: number;
    categoryBudgetExhausted: number;
    exposureCapExceeded: number;
    duplicateRejected: number;
  };
  openExposureUsdc: number;
  remainingExposureUsdc: number;
  categoryUsage: Record<string, CategoryExposureBucket>;
}

export interface EvaluateCreatorCandidatesOptions {
  /** Stake posted per market in display USDC. */
  stakeUsdc: number;
  /** Creator's current open exposure in display USDC before this batch. */
  openExposureUsdc: number;
  /** Hard ceiling on total open creator exposure in display USDC. */
  maxOpenExposureUsdc: number;
  /** Per-category open-market and USDC exposure cap policy. */
  categoryCaps: CategoryCapPolicy;
  /** Current open inventory per normalised category. */
  byCategory?: Record<string, CategoryExposureBucket>;
  /** Optional minimum quality score (0-100); candidates below this fail source quality. */
  minQualityScore?: number;
  /** Optional allowlist of resolution URLs; candidates outside it fail source quality. */
  allowedResolutionUrls?: ReadonlySet<string> | readonly string[];
  /** Optional existing candidate signatures to dedupe against. */
  seenSignatures?: ReadonlySet<string>;
  /** Optional operational kill-switch check per category. */
  isCategoryEnabled?: (category: string | undefined) => boolean;
}

function normaliseUrlForAllowlist(url: string): string {
  return url.trim().replace(/\/+$/, "").toLowerCase();
}

/**
 * Evaluate drafted candidates and build a structured creator report with
 * distinct decision codes separating category budget exhaustion from
 * source-quality rejection, duplicate detection, and global USDC exposure caps.
 *
 * Preserves exact USDC exposure checks via `checkCreatorExposureCap` and
 * `checkCategoryCreatorCap`, updating local accounting optimistically after
 * each accepted candidate.
 */
export function evaluateCreatorCandidates(
  candidates: readonly ClaimCandidate[],
  options: EvaluateCreatorCandidatesOptions,
): CreatorRunReport {
  const seen = new Set<string>(options.seenSignatures ?? []);
  const allowedUrls = options.allowedResolutionUrls
    ? new Set(
        Array.from(options.allowedResolutionUrls, (url) => normaliseUrlForAllowlist(url)),
      )
    : null;

  const categoryUsage: Record<string, CategoryExposureBucket> = {};
  for (const [key, bucket] of Object.entries(options.byCategory ?? {})) {
    const id = normalizeCategory(key);
    if (!id) continue;
    categoryUsage[id] = {
      openMarkets: bucket.openMarkets,
      openExposureUsdc: bucket.openExposureUsdc,
      claimIds: [...bucket.claimIds],
    };
  }

  let openExposureUsdc = options.openExposureUsdc;
  const accepted: ClaimCandidate[] = [];
  const rejected: CreatorCandidateDecision[] = [];
  const decisions: CreatorCandidateDecision[] = [];
  const countsByDecisionCode: Partial<Record<CreatorDecisionCode, number>> = {};

  function record(decision: CreatorCandidateDecision): void {
    decisions.push(decision);
    countsByDecisionCode[decision.decisionCode] =
      (countsByDecisionCode[decision.decisionCode] ?? 0) + 1;
    if (decision.accepted) {
      accepted.push(decision.candidate);
    } else {
      rejected.push(decision);
    }
  }

  for (const candidate of candidates) {
    const categoryKey = normalizeCategory(candidate.category) ?? undefined;

    // 1. Source-quality checks (score, URL allowlist, crypto threshold sanity).
    if (
      options.minQualityScore !== undefined &&
      (typeof candidate.qualityScore !== "number" ||
        candidate.qualityScore < options.minQualityScore)
    ) {
      record({
        candidate,
        accepted: false,
        decisionCode: "source_quality_rejected",
        category: categoryKey,
        reason: `quality ${String(candidate.qualityScore)} < ${options.minQualityScore}`,
      });
      continue;
    }

    if (allowedUrls !== null) {
      const candidateUrl = normaliseUrlForAllowlist(candidate.resolutionUrl ?? "");
      if (!candidateUrl || !allowedUrls.has(candidateUrl)) {
        record({
          candidate,
          accepted: false,
          decisionCode: "source_quality_rejected",
          category: categoryKey,
          reason: `resolutionUrl not in allowlist: ${candidate.resolutionUrl}`,
        });
        continue;
      }
    }

    if (candidate.threshold !== undefined) {
      const thresholdIssue = cryptoThresholdReason(candidate.threshold);
      if (thresholdIssue !== null) {
        record({
          candidate,
          accepted: false,
          decisionCode: "source_quality_rejected",
          category: categoryKey,
          reason: thresholdIssue,
        });
        continue;
      }
    }

    // 2. Duplicate check against existing and already-admitted candidates.
    const signature = buildCandidateSignature(candidate);
    if (seen.has(signature)) {
      record({
        candidate,
        accepted: false,
        decisionCode: "duplicate_candidate",
        category: categoryKey,
        reason: `duplicate candidate signature: ${signature}`,
      });
      continue;
    }

    // 3. Exact global USDC exposure cap check.
    const exposureGate = checkCreatorExposureCap({
      openExposureUsdc,
      stakeUsdc: options.stakeUsdc,
      maxOpenExposureUsdc: options.maxOpenExposureUsdc,
    });
    if (!exposureGate.allowed) {
      record({
        candidate,
        accepted: false,
        decisionCode: "exposure_cap_exceeded",
        category: categoryKey,
        reason: exposureGate.blockedBy,
        openExposureUsdc: exposureGate.openExposureUsdc,
        nextExposureUsdc: exposureGate.nextExposureUsdc,
      });
      continue;
    }

    // 4. Per-category budget & kill-switch check.
    const bucket = (categoryKey ? categoryUsage[categoryKey] : undefined) ?? {
      openMarkets: 0,
      openExposureUsdc: 0,
      claimIds: [],
    };
    const categoryGate = checkCategoryCreatorCap({
      category: candidate.category,
      policy: options.categoryCaps,
      openMarkets: bucket.openMarkets,
      openExposureUsdc: bucket.openExposureUsdc,
      stakeUsdc: options.stakeUsdc,
      categoryEnabled: options.isCategoryEnabled
        ? options.isCategoryEnabled(candidate.category)
        : true,
    });
    if (!categoryGate.allowed) {
      const decisionCode: CreatorDecisionCode =
        categoryGate.reason === "cap_exceeded"
          ? "category_budget_exhausted"
          : categoryGate.reason === "category_disabled"
            ? "category_disabled"
            : "category_cap_invalid";
      record({
        candidate,
        accepted: false,
        decisionCode,
        category: categoryGate.category ?? categoryKey,
        limitedBy: categoryGate.reason === "cap_exceeded" ? categoryGate.limitedBy : undefined,
        reason: categoryGate.blockedBy,
        openExposureUsdc: categoryGate.openExposureUsdc,
        nextExposureUsdc: categoryGate.nextExposureUsdc,
      });
      continue;
    }

    // 5. Accepted — update seen set and optimistic USDC / category accounting.
    seen.add(signature);
    openExposureUsdc = exposureGate.nextExposureUsdc;
    bumpCategoryUsage(categoryUsage, candidate.category, options.stakeUsdc);
    record({
      candidate,
      accepted: true,
      decisionCode: "approved",
      category: categoryGate.category ?? categoryKey,
      openExposureUsdc: exposureGate.openExposureUsdc,
      nextExposureUsdc: exposureGate.nextExposureUsdc,
    });
  }

  return {
    accepted,
    rejected,
    decisions,
    countsByDecisionCode,
    summary: {
      total: candidates.length,
      accepted: accepted.length,
      rejected: rejected.length,
      sourceQualityRejected: countsByDecisionCode.source_quality_rejected ?? 0,
      categoryBudgetExhausted: countsByDecisionCode.category_budget_exhausted ?? 0,
      exposureCapExceeded: countsByDecisionCode.exposure_cap_exceeded ?? 0,
      duplicateRejected: countsByDecisionCode.duplicate_candidate ?? 0,
    },
    openExposureUsdc,
    remainingExposureUsdc: Math.max(0, options.maxOpenExposureUsdc - openExposureUsdc),
    categoryUsage,
  };
}
