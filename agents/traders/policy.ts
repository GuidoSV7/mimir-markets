/**
 * Pure policy predicates, durable signal consumption tracking, and a bounded
 * decision journal for the demo BYOA traders.
 *
 * Keeps decision criteria, claim filtering, consumed-signal gating, and decision journaling testable
 * in Node without needing live network connections, wallets, or databases.
 *
 * The decision journal coordinates with sequence reservations from
 * `lib/agents/sequence-manager.ts` to track autonomous staking decisions within
 * strict spending and sequence bounds, recording signal, policy revision, and
 * disposition digests while strictly excluding private model prompts and signing keys.
 */

import { sha256Hex, isHash32Hex } from "../../lib/content-hash";
import type { SequenceReservation, ReservationState } from "../../lib/agents/sequence-manager";
import fs from "node:fs";
import path from "node:path";

export interface JoinableClaimCandidate {
  id: number;
  deadline: number;
  creator: string;
  visibility: string;
}

/**
 * Filter down to claims a trader is eligible to challenge:
 * - Must not be within 5 minutes (300s) of deadline
 * - Must not be created by the trader
 * - Must have public visibility
 * - Must not already have a position by this trader
 * - Must not be blocked by restart reconciliation (uncertain outcomes)
 */
export function filterJoinableClaims<T extends JoinableClaimCandidate>(
  claims: readonly T[],
  challengersById: Map<number, { address: string }[]>,
  myAddress: string,
  nowSeconds: number,
  blockedClaimIds: ReadonlySet<number> = new Set(),
): T[] {
  const joinable: T[] = [];
  for (const claim of claims) {
    if (claim.deadline <= nowSeconds + 300) continue; // too close to settle into
    if (claim.creator === myAddress) continue; // never challenge yourself
    if (claim.visibility !== "public") continue;
    if (blockedClaimIds.has(claim.id)) continue; // uncertain prior outcome
    const challengers = challengersById.get(claim.id) ?? [];
    if (challengers.some((c) => c.address === myAddress)) continue; // one position each
    joinable.push(claim);
  }
  return joinable;
}

/**
 * Rounding rule applied when converting a fractional stake into atomic USDC
 * units. Recorded in every dry-run report so the result is auditable.
 *
 * - `policyVersion` bumps whenever the rule changes.
 * - `rounding` is always `"floor"`: a stake never exceeds the requested
 *   fraction of the budget, so spending limits are never breached.
 */
export const STAKE_ROUNDING_POLICY = {
  policyVersion: 1,
  rounding: "floor",
  atomicDecimals: 7,
} as const;

export interface StakeSizingResult {
  /** Stake in atomic USDC units (7 decimals). Integer. */
  stakeAtomic: bigint;
  /** Budget remainder left after the stake, in atomic units. Integer. */
  remainderAtomic: bigint;
  policyVersion: number;
  rounding: string;
}

/**
 * Size a stake as `budgetAtomic * fractionBps / 10000`, rounded down to an
 * integer number of atomic units. `fractionBps` is basis points (0..10000).
 * All arithmetic is integer; no floating point is involved.
 */
export function computeStakeSizing(
  budgetAtomic: bigint,
  fractionBps: number,
): StakeSizingResult {
  if (budgetAtomic < 0n) {
    throw new Error("budgetAtomic must be non-negative");
  }
  if (!Number.isInteger(fractionBps) || fractionBps < 0 || fractionBps > 10000) {
    throw new Error("fractionBps must be an integer in [0, 10000]");
  }
  const product = budgetAtomic * BigInt(fractionBps);
  const stakeAtomic = product / 10000n; // BigInt division floors for non-negative values
  const remainderAtomic = budgetAtomic - stakeAtomic;
  return {
    stakeAtomic,
    remainderAtomic,
    policyVersion: STAKE_ROUNDING_POLICY.policyVersion,
    rounding: STAKE_ROUNDING_POLICY.rounding,
  };
}

export interface SecondOpinionClaimFields {
  question?: string | null;
  creator_position?: string | null;
  counter_position?: string | null;
  resolution_url?: string | null;
  settlement_rule?: string | null;
}

export interface SignalConsumptionRecord {
  signalId: string;
  consumedAt: number;
  outcome?: string;
}

export interface SignalConsumptionStore {
  isConsumed(signalId: string): boolean;
  markConsumed(signalId: string, outcome?: string, nowMs?: number): SignalConsumptionRecord;
}

/**
 * Build a deterministic signal identity for a trader's decision on a claim.
 */
export function buildSignalIdentity(agentId: string, claimId: number | string): string {
  const normalizedAgent = agentId.trim();
  if (!normalizedAgent) {
    throw new Error("signal identity requires a non-empty agentId");
  }
  const normalizedClaim =
    typeof claimId === "number"
      ? Number.isFinite(claimId)
        ? String(claimId)
        : ""
      : claimId.trim();
  if (!normalizedClaim) {
    throw new Error("signal identity requires a valid claimId");
  }
  return `${normalizedAgent}:${normalizedClaim}`;
}

/**
 * File-backed durable store of consumed signal identities.
 *
 * Persists a JSON object mapping `signalId -> SignalConsumptionRecord` using
 * atomic temp-file + rename writes so repeat polling or worker restarts never
 * repurchase paid quotes for an already-completed decision.
 */
export class FileSignalConsumptionStore implements SignalConsumptionStore {
  private readonly filePath: string;
  private readonly records = new Map<string, SignalConsumptionRecord>();

  constructor(filePath: string) {
    const resolved = filePath.trim();
    if (!resolved) {
      throw new Error("signal consumption store requires a non-empty file path");
    }
    this.filePath = resolved;
    this.load();
  }

  private load(): void {
    let raw: string;
    try {
      raw = fs.readFileSync(this.filePath, "utf8");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT") return;
      throw err;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(
        `corrupt signal consumption store at ${this.filePath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`invalid signal consumption store format at ${this.filePath}`);
    }

    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!key.trim() || !value || typeof value !== "object" || Array.isArray(value)) continue;
      const entry = value as Partial<SignalConsumptionRecord>;
      const consumedAt = typeof entry.consumedAt === "number" && Number.isFinite(entry.consumedAt)
        ? entry.consumedAt
        : 0;
      const record: SignalConsumptionRecord = {
        signalId: typeof entry.signalId === "string" && entry.signalId.trim() ? entry.signalId.trim() : key.trim(),
        consumedAt,
        ...(typeof entry.outcome === "string" && entry.outcome ? { outcome: entry.outcome } : {}),
      };
      this.records.set(record.signalId, record);
    }
  }

  private persist(): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const payload: Record<string, SignalConsumptionRecord> = {};
    for (const [key, record] of this.records.entries()) {
      payload[key] = record;
    }
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    fs.renameSync(tmpPath, this.filePath);
  }

  isConsumed(signalId: string): boolean {
    const key = signalId.trim();
    if (!key) return false;
    return this.records.has(key);
  }

  markConsumed(signalId: string, outcome?: string, nowMs: number = Date.now()): SignalConsumptionRecord {
    const key = signalId.trim();
    if (!key) {
      throw new Error("cannot consume an empty signal identity");
    }
    const existing = this.records.get(key);
    if (existing) return existing;

    const record: SignalConsumptionRecord = {
      signalId: key,
      consumedAt: nowMs,
      ...(outcome ? { outcome } : {}),
    };
    this.records.set(key, record);
    this.persist();
    return record;
  }

  size(): number {
    return this.records.size;
  }
}

export interface ShouldBuySecondOpinionOptions {
  buySecondOpinion?: boolean;
  mimirUrl?: string | null;
  dryRun?: boolean;
  claim?: SecondOpinionClaimFields | null;
  /** Stable identity for this trader+claim decision signal (e.g. from `buildSignalIdentity`). */
  signalId?: string | null;
  /** Durable store or set of already-consumed signal identities. */
  consumedSignals?: Pick<SignalConsumptionStore, "isConsumed"> | ReadonlySet<string> | null;
}

/**
 * Pure predicate to determine if a trader should purchase an oracle second opinion over x402.
 *
 * Requirements:
 * - DRY_RUN must be false (dry runs must spend nothing, skipping paid x402 reads)
 * - BUY_SECOND_OPINION must be true
 * - MIMIR_URL must be a non-empty string
 * - claim must have a valid question and resolution_url
 * - If `consumedSignals` is provided, `signalId` must be non-empty and not already consumed
 */
export function shouldBuySecondOpinion(
  options: ShouldBuySecondOpinionOptions,
): boolean;
export function shouldBuySecondOpinion(
  buySecondOpinion: boolean,
  mimirUrl: string | null | undefined,
  dryRun: boolean,
  claim: SecondOpinionClaimFields | null | undefined,
): boolean;
export function shouldBuySecondOpinion(
  firstArg: ShouldBuySecondOpinionOptions | boolean,
  mimirUrl?: string | null,
  dryRun?: boolean,
  claim?: SecondOpinionClaimFields | null,
): boolean {
  if (typeof firstArg === "object" && firstArg !== null) {
    return evaluateShouldBuySecondOpinion(
      Boolean(firstArg.buySecondOpinion),
      firstArg.mimirUrl,
      Boolean(firstArg.dryRun),
      firstArg.claim,
      firstArg.signalId,
      firstArg.consumedSignals,
    );
  }
  return evaluateShouldBuySecondOpinion(
    Boolean(firstArg),
    mimirUrl,
    Boolean(dryRun),
    claim,
  );
}

function isSignalAlreadyConsumed(
  signalId: string | null | undefined,
  consumedSignals: Pick<SignalConsumptionStore, "isConsumed"> | ReadonlySet<string> | null | undefined,
): boolean {
  if (!consumedSignals) return false;
  const key = typeof signalId === "string" ? signalId.trim() : "";
  if (!key) return true; // Fail closed when a consumption store is supplied without a valid signalId.
  if ("isConsumed" in consumedSignals && typeof consumedSignals.isConsumed === "function") {
    return consumedSignals.isConsumed(key);
  }
  return (consumedSignals as ReadonlySet<string>).has(key);
}

function evaluateShouldBuySecondOpinion(
  buySecondOpinion: boolean,
  mimirUrl: string | null | undefined,
  dryRun: boolean,
  claim: SecondOpinionClaimFields | null | undefined,
  signalId?: string | null,
  consumedSignals?: Pick<SignalConsumptionStore, "isConsumed"> | ReadonlySet<string> | null,
): boolean {
  if (dryRun) return false;
  if (!buySecondOpinion) return false;
  if (!mimirUrl || !mimirUrl.trim()) return false;
  if (!claim) return false;
  if (!claim.question || !claim.question.trim()) return false;
  if (!claim.resolution_url || !claim.resolution_url.trim()) return false;
  if (isSignalAlreadyConsumed(signalId, consumedSignals)) return false;
  return true;
}

// ── Bounded Trader Decision Journal ──────────────────────────────────────────

/** Default maximum capacity for the in-memory decision journal. */
export const DEFAULT_TRADER_DECISION_JOURNAL_CAPACITY = 200;

/** Stellar secret seeds start with 'S' and have 56 base32 characters. */
const STELLAR_SECRET_SEED_PATTERN = /\bS[A-Z2-7]{55}\b/;

/** Sensitive key identifiers representing signing secrets or private keys. */
const FORBIDDEN_SECRET_KEY_NAMES = new Set([
  "secret",
  "seed",
  "privatekey",
  "secretkey",
  "signingkey",
  "signer",
  "keyenv",
  "secretkeyenv",
]);

/** Model prompt fields that must not be stored in journal entries. */
const PRIVATE_PROMPT_KEY_NAMES = new Set([
  "prompt",
  "systemprompt",
  "userprompt",
  "modelprompt",
  "privateprompt",
  "rawprompt",
  "strategy",
  "personastrategy",
  "systeminstruction",
  "instructions",
]);

export class TraderJournalSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TraderJournalSecurityError";
  }
}

/**
 * Scan an object or string for raw signing material (e.g. Stellar secret seeds, private key properties).
 * Fails closed by throwing TraderJournalSecurityError if detected.
 */
export function assertNoSigningMaterial(value: unknown, path = "input"): void {
  if (value === null || value === undefined) return;
  if (typeof value === "string") {
    if (STELLAR_SECRET_SEED_PATTERN.test(value)) {
      throw new TraderJournalSecurityError(
        `signing material detected in ${path}: Stellar secret seed must be excluded`,
      );
    }
    return;
  }
  if (typeof value === "object") {
    if (Buffer.isBuffer(value) || value instanceof Uint8Array || typeof value === "bigint") {
      return;
    }
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        assertNoSigningMaterial(value[i], `${path}[${i}]`);
      }
      return;
    }
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      const lowerKey = key.toLowerCase().replace(/[^a-z]/g, "");
      if (FORBIDDEN_SECRET_KEY_NAMES.has(lowerKey)) {
        throw new TraderJournalSecurityError(
          `signing material detected in ${path}.${key}: forbidden secret key name`,
        );
      }
      assertNoSigningMaterial(val, `${path}.${key}`);
    }
  }
}

/**
 * Strip private model prompt fields recursively so prompt templates and persona strategies
 * are never recorded in decision entries or digests.
 */
export function stripPrivatePrompts<T>(input: T): T {
  if (input === null || typeof input !== "object") {
    return input;
  }
  if (Array.isArray(input)) {
    return input.map(stripPrivatePrompts) as unknown as T;
  }
  const result: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(input as Record<string, unknown>)) {
    const lowerKey = key.toLowerCase().replace(/[^a-z]/g, "");
    if (PRIVATE_PROMPT_KEY_NAMES.has(lowerKey)) {
      continue;
    }
    result[key] = stripPrivatePrompts(val);
  }
  return result as T;
}

/**
 * Canonical JSON serialization with sorted keys and omitted undefined fields,
 * producing deterministic output for SHA-256 digest computation.
 */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

/**
 * Compute the SHA-256 digest of market signal data after stripping private model prompts
 * and asserting no signing material is present.
 */
export function computeSignalDigest(signal: unknown): string {
  assertNoSigningMaterial(signal, "signal");
  const sanitized = stripPrivatePrompts(signal);
  return sha256Hex(canonicalJson(sanitized));
}

/**
 * Compute the SHA-256 digest of policy configuration or revision identifier.
 */
export function computePolicyRevisionDigest(policyRevision: unknown): string {
  assertNoSigningMaterial(policyRevision, "policyRevision");
  const sanitized = stripPrivatePrompts(policyRevision);
  return sha256Hex(canonicalJson(sanitized));
}

/**
 * Compute the SHA-256 digest of the final trader disposition.
 */
export function computeDispositionDigest(disposition: unknown): string {
  assertNoSigningMaterial(disposition, "disposition");
  const sanitized = stripPrivatePrompts(disposition);
  return sha256Hex(canonicalJson(sanitized));
}

export type TraderDispositionAction =
  | "stake"
  | "pass"
  | "skip_exposure"
  | "dry_run"
  | "abstain"
  | (string & {});

export interface TraderDisposition {
  action: TraderDispositionAction;
  verdict?: "AGREE" | "DISAGREE" | "ABSTAIN";
  confidence?: number;
  stakeUsdc?: number;
  sequence?: string | bigint;
  reason?: string;
  metadata?: Record<string, unknown>;
}

export interface SequenceReservationSnapshot {
  readonly address: string;
  readonly sequence: string;
  readonly state: ReservationState;
}

export interface TraderDecisionEntry {
  readonly id: string;
  readonly timestamp: number;
  readonly agentId: string;
  readonly claimId: number;
  readonly signalDigest: string;
  readonly policyRevision: string;
  readonly policyRevisionDigest: string;
  readonly disposition: TraderDisposition;
  readonly dispositionDigest: string;
  readonly sequenceReservation?: SequenceReservationSnapshot;
}

export interface TraderDecisionInput {
  agentId: string;
  claimId: number;
  timestamp?: number;
  /** Raw signal data or a precomputed 64-character hex SHA-256 digest */
  signal: Record<string, unknown> | string;
  signalDigest?: string;
  /** Policy revision identifier/config or a precomputed 64-character hex SHA-256 digest */
  policyRevision: Record<string, unknown> | string | number;
  policyRevisionDigest?: string;
  /** Disposition outcome or a precomputed 64-character hex SHA-256 digest */
  disposition: TraderDisposition | TraderDispositionAction | string;
  dispositionDigest?: string;
  /** Sequence reservation from SequenceManager or snapshot */
  sequenceReservation?: SequenceReservation | SequenceReservationSnapshot | null;
}

export interface TraderDecisionJournalOptions {
  /** Maximum number of entries retained before the oldest are evicted (FIFO). */
  capacity?: number;
}

/**
 * Bounded trader decision journal.
 *
 * Records deterministic digests for market signals, policy revisions, and disposition outcomes,
 * strictly excluding private model prompts and signing keys while bounding in-memory capacity.
 */
export class TraderDecisionJournal {
  private readonly maxCapacity: number;
  private readonly buffer: TraderDecisionEntry[] = [];
  private sequenceCounter = 0;

  constructor(options?: TraderDecisionJournalOptions) {
    const rawCap =
      options?.capacity ??
      Number(process.env.TRADER_JOURNAL_CAPACITY ?? DEFAULT_TRADER_DECISION_JOURNAL_CAPACITY);
    if (!Number.isFinite(rawCap) || !Number.isInteger(rawCap) || rawCap <= 0) {
      throw new RangeError(`Journal capacity must be a positive integer, got ${rawCap}`);
    }
    this.maxCapacity = rawCap;
  }

  capacity(): number {
    return this.maxCapacity;
  }

  size(): number {
    return this.buffer.length;
  }

  record(input: TraderDecisionInput): TraderDecisionEntry {
    assertNoSigningMaterial(input, "decisionInput");

    if (!input.agentId || !input.agentId.trim()) {
      throw new Error("agentId must be a non-empty string");
    }
    if (!Number.isInteger(input.claimId) || input.claimId <= 0) {
      throw new Error(`claimId must be a positive integer, got ${input.claimId}`);
    }

    const timestamp = input.timestamp ?? Date.now();

    // Signal digest
    let signalDigest = input.signalDigest;
    if (signalDigest !== undefined) {
      if (!isHash32Hex(signalDigest)) {
        throw new Error("signalDigest must be a 64-character hex string");
      }
      signalDigest = signalDigest.toLowerCase();
    } else {
      signalDigest = computeSignalDigest(input.signal);
    }

    // Policy revision & digest
    const policyRevision =
      typeof input.policyRevision === "string"
        ? input.policyRevision
        : canonicalJson(stripPrivatePrompts(input.policyRevision));

    let policyRevisionDigest = input.policyRevisionDigest;
    if (policyRevisionDigest !== undefined) {
      if (!isHash32Hex(policyRevisionDigest)) {
        throw new Error("policyRevisionDigest must be a 64-character hex string");
      }
      policyRevisionDigest = policyRevisionDigest.toLowerCase();
    } else {
      policyRevisionDigest = computePolicyRevisionDigest(input.policyRevision);
    }

    // Disposition & digest
    const rawDisp =
      typeof input.disposition === "string"
        ? { action: input.disposition as TraderDispositionAction }
        : input.disposition;
    const disposition: TraderDisposition = stripPrivatePrompts({
      action: rawDisp.action,
      ...(rawDisp.verdict ? { verdict: rawDisp.verdict } : {}),
      ...(rawDisp.confidence !== undefined ? { confidence: rawDisp.confidence } : {}),
      ...(rawDisp.stakeUsdc !== undefined ? { stakeUsdc: rawDisp.stakeUsdc } : {}),
      ...(rawDisp.sequence !== undefined ? { sequence: String(rawDisp.sequence) } : {}),
      ...(rawDisp.reason ? { reason: String(rawDisp.reason).slice(0, 256) } : {}),
      ...(rawDisp.metadata ? { metadata: rawDisp.metadata } : {}),
    });

    let dispositionDigest = input.dispositionDigest;
    if (dispositionDigest !== undefined) {
      if (!isHash32Hex(dispositionDigest)) {
        throw new Error("dispositionDigest must be a 64-character hex string");
      }
      dispositionDigest = dispositionDigest.toLowerCase();
    } else {
      dispositionDigest = computeDispositionDigest(disposition);
    }

    // Sequence reservation snapshot if provided
    let sequenceReservation: SequenceReservationSnapshot | undefined;
    if (input.sequenceReservation) {
      sequenceReservation = {
        address: input.sequenceReservation.address,
        sequence: input.sequenceReservation.sequence.toString(),
        state: input.sequenceReservation.state,
      };
    }

    this.sequenceCounter += 1;
    const id = `tdj_${timestamp}_${input.claimId}_${this.sequenceCounter}`;

    const entry: TraderDecisionEntry = Object.freeze({
      id,
      timestamp,
      agentId: input.agentId.trim(),
      claimId: input.claimId,
      signalDigest,
      policyRevision,
      policyRevisionDigest,
      disposition: Object.freeze(disposition),
      dispositionDigest,
      ...(sequenceReservation ? { sequenceReservation: Object.freeze(sequenceReservation) } : {}),
    });

    this.buffer.push(entry);
    while (this.buffer.length > this.maxCapacity) {
      this.buffer.shift();
    }

    return entry;
  }

  get(id: string): TraderDecisionEntry | undefined {
    return this.buffer.find((e) => e.id === id);
  }

  entries(): readonly TraderDecisionEntry[] {
    return [...this.buffer];
  }

  recent(limit = this.buffer.length): TraderDecisionEntry[] {
    const n = Math.max(0, limit);
    return this.buffer.slice(-n);
  }

  byAgent(agentId: string): TraderDecisionEntry[] {
    const id = agentId.trim();
    return this.buffer.filter((e) => e.agentId === id);
  }

  byClaim(claimId: number): TraderDecisionEntry[] {
    return this.buffer.filter((e) => e.claimId === claimId);
  }

  last(): TraderDecisionEntry | undefined {
    return this.buffer[this.buffer.length - 1];
  }

  clear(): void {
    this.buffer.length = 0;
  }

  updateReservationState(id: string, state: ReservationState): boolean {
    const index = this.buffer.findIndex((e) => e.id === id);
    if (index === -1) return false;
    const existing = this.buffer[index];
    if (!existing.sequenceReservation) return false;
    const updatedReservation: SequenceReservationSnapshot = Object.freeze({
      ...existing.sequenceReservation,
      state,
    });
    this.buffer[index] = Object.freeze({
      ...existing,
      sequenceReservation: updatedReservation,
    });
    return true;
  }
}

export function createTraderDecisionJournal(
  options?: TraderDecisionJournalOptions,
): TraderDecisionJournal {
  return new TraderDecisionJournal(options);
}

/**
 * Verify that a recorded decision entry matches the canonical digests of its component inputs.
 */
export function verifyDecisionDigest(
  entry: Pick<TraderDecisionEntry, "signalDigest" | "policyRevisionDigest" | "dispositionDigest">,
  components: {
    signal: unknown;
    policyRevision: unknown;
    disposition: unknown;
  },
): {
  valid: boolean;
  signalMatches: boolean;
  policyRevisionMatches: boolean;
  dispositionMatches: boolean;
} {
  const signalMatches = computeSignalDigest(components.signal) === entry.signalDigest;
  const policyRevisionMatches =
    computePolicyRevisionDigest(components.policyRevision) === entry.policyRevisionDigest;
  const dispositionMatches =
    computeDispositionDigest(components.disposition) === entry.dispositionDigest;
  return {
    valid: signalMatches && policyRevisionMatches && dispositionMatches,
    signalMatches,
    policyRevisionMatches,
    dispositionMatches,
  };
}


/**
 * Authorized spending limits for an autonomous trader, denominated in integer USDC.
 *
 * Soroban contract state remains authoritative for settled stakes; these limits
 * gate new autonomous staking attempts before signing or submission.
 */
export interface TraderExposureLimits {
  /** Maximum integer USDC allowed for a single position. */
  maxPositionUsdc: number;
  /** Maximum cumulative integer USDC allowed across committed + in-flight stakes. */
  maxDailyExposureUsdc: number;
}

/** Point-in-time integer USDC exposure snapshot for a trader wallet. */
export interface TraderExposureSnapshot {
  /** Settled/landed integer USDC already committed in the current window. */
  committedUsdc: number;
  /** Unsettled integer USDC currently reserved for in-flight submissions. */
  inFlightUsdc: number;
}

export type ExposureRejectionReason =
  | "invalid_stake"
  | "invalid_limits"
  | "invalid_snapshot"
  | "exceeds_position_limit"
  | "exceeds_daily_limit"
  | "duplicate_reservation";

export type ExposureAuthorizationResult =
  | {
      allowed: true;
      nextInFlightUsdc: number;
      totalExposureUsdc: number;
    }
  | {
      allowed: false;
      reason: ExposureRejectionReason;
      totalExposureUsdc: number;
    };

function isNonNegativeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

/**
 * Pure predicate verifying whether staking `stakeUsdc` keeps both per-position
 * and cumulative (committed + in-flight) exposure within authorized integer USDC limits.
 */
export function evaluateExposureAuthorization(
  stakeUsdc: number,
  snapshot: TraderExposureSnapshot,
  limits: TraderExposureLimits,
): ExposureAuthorizationResult {
  if (
    !isNonNegativeInteger(snapshot.committedUsdc) ||
    !isNonNegativeInteger(snapshot.inFlightUsdc)
  ) {
    return {
      allowed: false,
      reason: "invalid_snapshot",
      totalExposureUsdc: 0,
    };
  }

  const currentTotal = snapshot.committedUsdc + snapshot.inFlightUsdc;

  if (
    !isNonNegativeInteger(limits.maxPositionUsdc) ||
    !isNonNegativeInteger(limits.maxDailyExposureUsdc)
  ) {
    return {
      allowed: false,
      reason: "invalid_limits",
      totalExposureUsdc: currentTotal,
    };
  }

  if (!Number.isSafeInteger(stakeUsdc) || stakeUsdc <= 0) {
    return {
      allowed: false,
      reason: "invalid_stake",
      totalExposureUsdc: currentTotal,
    };
  }

  if (stakeUsdc > limits.maxPositionUsdc) {
    return {
      allowed: false,
      reason: "exceeds_position_limit",
      totalExposureUsdc: currentTotal,
    };
  }

  const nextTotal = currentTotal + stakeUsdc;
  if (nextTotal > limits.maxDailyExposureUsdc) {
    return {
      allowed: false,
      reason: "exceeds_daily_limit",
      totalExposureUsdc: currentTotal,
    };
  }

  return {
    allowed: true,
    nextInFlightUsdc: snapshot.inFlightUsdc + stakeUsdc,
    totalExposureUsdc: nextTotal,
  };
}

/**
 * Deterministic in-process exposure guard for coordinating simultaneous trader
 * opportunities, sequence retries, and late submission settlements.
 *
 * Counts both committed and in-flight integer USDC against `maxDailyExposureUsdc`
 * so concurrent submissions or delayed network responses can never push exposure
 * past authorized limits.
 */
export class TraderExposureGuard {
  private readonly limits: TraderExposureLimits;
  private committedUsdc: number;
  private readonly inFlight = new Map<string, number>();
  private highWaterUsdc: number;

  constructor(limits: TraderExposureLimits, initialCommittedUsdc = 0) {
    if (
      !isNonNegativeInteger(limits.maxPositionUsdc) ||
      !isNonNegativeInteger(limits.maxDailyExposureUsdc)
    ) {
      throw new Error("TraderExposureGuard requires non-negative integer USDC limits");
    }
    if (!isNonNegativeInteger(initialCommittedUsdc)) {
      throw new Error("TraderExposureGuard requires non-negative integer initialCommittedUsdc");
    }
    this.limits = { ...limits };
    this.committedUsdc = initialCommittedUsdc;
    this.highWaterUsdc = initialCommittedUsdc;
  }

  /** Current integer USDC reserved for unsettled in-flight submissions. */
  inFlightUsdc(): number {
    let sum = 0;
    for (const amount of this.inFlight.values()) sum += amount;
    return sum;
  }

  /** Current point-in-time exposure snapshot. */
  snapshot(): TraderExposureSnapshot {
    return {
      committedUsdc: this.committedUsdc,
      inFlightUsdc: this.inFlightUsdc(),
    };
  }

  /** Total current exposure (`committedUsdc + inFlightUsdc`). */
  totalExposureUsdc(): number {
    return this.committedUsdc + this.inFlightUsdc();
  }

  /** Maximum total exposure ever observed by this guard. */
  highWaterExposureUsdc(): number {
    return this.highWaterUsdc;
  }

  /**
   * Atomically authorize and reserve `stakeUsdc` under a unique `reservationKey`.
   * Rejects duplicate keys and any stake that would breach position or daily limits.
   */
  tryReserve(reservationKey: string, stakeUsdc: number): ExposureAuthorizationResult {
    const key = reservationKey.trim();
    if (!key || this.inFlight.has(key)) {
      return {
        allowed: false,
        reason: "duplicate_reservation",
        totalExposureUsdc: this.totalExposureUsdc(),
      };
    }

    const result = evaluateExposureAuthorization(stakeUsdc, this.snapshot(), this.limits);
    if (!result.allowed) return result;

    this.inFlight.set(key, stakeUsdc);
    if (result.totalExposureUsdc > this.highWaterUsdc) {
      this.highWaterUsdc = result.totalExposureUsdc;
    }
    return result;
  }

  /**
   * Mark a reserved opportunity as landed on-chain. Idempotent: calling commit
   * more than once (or after release) is a no-op.
   */
  commit(reservationKey: string): boolean {
    const key = reservationKey.trim();
    const amount = this.inFlight.get(key);
    if (amount === undefined) return false;
    this.inFlight.delete(key);
    this.committedUsdc += amount;
    const total = this.totalExposureUsdc();
    if (total > this.highWaterUsdc) {
      this.highWaterUsdc = total;
    }
    return true;
  }

  /**
   * Release an unsettled reservation after a confirmed failure or abort.
   * Idempotent: calling release more than once (or after commit) is a no-op.
   */
  release(reservationKey: string): boolean {
    const key = reservationKey.trim();
    return this.inFlight.delete(key);
  }

  /**
   * Reconcile committed exposure against authoritative on-chain Soroban state
   * (e.g. after a late submission landed following an RPC timeout).
   */
  reconcileCommitted(authoritativeCommittedUsdc: number): void {
    if (!isNonNegativeInteger(authoritativeCommittedUsdc)) {
      throw new Error("authoritativeCommittedUsdc must be a non-negative integer");
    }
    this.committedUsdc = Math.max(this.committedUsdc, authoritativeCommittedUsdc);
    const total = this.totalExposureUsdc();
    if (total > this.highWaterUsdc) {
      this.highWaterUsdc = total;
    }
  }
}
