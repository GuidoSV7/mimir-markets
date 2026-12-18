"use client";

/**
 * The one setup step between a fresh Stellar wallet and staking: a USDC
 * trustline.
 *
 * ── What this replaces ───────────────────────────────────────────────────────
 *
 * The EVM version of this file created a Base Account **sub account** and held a
 * scoped P256 key in browser storage, purely so `approve(USDC)` and the stake
 * could be sent as one ERC-5792 batch and mirroring did not cost two wallet
 * prompts per position.
 *
 * On Soroban that entire mechanism has nothing to optimise. Authorisation is per
 * invocation: `challenge_claim` carries auth permitting exactly one USDC transfer
 * of exactly the staked amount, so there is no allowance to pre-grant and no
 * second transaction to batch with. **Staking is one signature, for every wallet,
 * with no setup.** The sub account, the browser-held key and the batch are all
 * deleted rather than ported — there is no custody question left to answer.
 *
 * What is left is a genuine first-time step: a Stellar account can only hold USDC
 * once it has a trustline to the issuer. That is a classic `changeTrust`
 * operation.
 *
 * ── Why it is NOT one transaction with the stake ─────────────────────────────
 *
 * The obvious design — one envelope holding `changeTrust` + the contract
 * invocation, one signature — is impossible, and not because of an SDK gap.
 * A Stellar transaction carrying a Soroban operation must carry EXACTLY ONE
 * operation, at the protocol level. Verified against the installed
 * `@stellar/stellar-sdk` 16.2.0 rather than assumed:
 *
 *   node_modules/@stellar/stellar-sdk/lib/esm/rpc/transaction.js
 *     isSorobanTransaction(): `if (tx.operations.length !== 1) return false`
 *     assembleTransaction():  throws TypeError
 *       "unsupported transaction: must contain exactly one invokeHostFunction,
 *        extendFootprintTtl, or restoreFootprint operation"
 *     and, in `assembleTransaction`'s own comment:
 *       "in soroban contract tx, there can only be single operation in the tx"
 *
 * `TransactionBuilder.addOperation()` will happily accept both — the builder does
 * not enforce it — so this fails at simulation, or at stellar-core, not at build
 * time. Which is exactly why it is written down here.
 *
 * So the flow is: add the trustline (one signature, once per account, classic
 * transaction), then stake (one signature, every time, Soroban transaction).
 * Worst case for a brand-new account is two signatures TOTAL, once — better than
 * the EVM path's two per stake, and it needs no key custody at all.
 */

import {
  Account,
  BASE_FEE,
  Operation,
  StrKey,
  TransactionBuilder,
  type Horizon,
} from "@stellar/stellar-sdk";

import {
  NETWORK_PASSPHRASE,
  createHorizonServer,
  isAccountAddress,
  type StellarSigner,
} from "./stellar";
import { USDC_CODE, USDC_ISSUER, usdcAsset } from "./usdc";
import {
  isRejection,
  isTransportUnavailable,
  toWalletError,
  WalletError,
  type WalletErrorCode,
} from "./wallet-errors";

export {
  isRejection,
  isTransportUnavailable,
  toWalletError,
  WalletError,
  type WalletErrorCode,
};

import { isUncertainSubmissionError } from "./wallet-submission-recovery";
import { ObsoleteSigningIntentError, isObsoleteSigningIntentError } from "./wallet-signing-intent";
import {
  getBrowserWalletSigningCoordinator,
  resolveUncoordinatedSignTransaction,
  type WalletSigningCoordinator,
} from "./wallet-signing-coordinator";

/** Safe metadata identifying the USDC asset and issuer. */
export const USDC_TRUSTLINE_DESCRIPTOR = {
  code: USDC_CODE,
  issuer: USDC_ISSUER,
} as const;

/**
 * Redact Stellar secret seeds (S… 56 base32 chars) and sensitive tokens
 * from diagnostic/error strings to avoid leaking credentials.
 * Preserves public keys (G…), contract IDs (C…), and asset identifiers.
 */
export function sanitizeTrustlineDiagnostic(detail: string): string {
  if (!detail) return "";
  return detail
    .replace(/(api[_-]?key|authorization|bearer|private[_-]?key|secret(?:[_-]?seed)?)\s*[:=]\s*S[A-Za-z2-7]{55}/gi, "$1=[redacted-seed]")
    .replace(/(api[_-]?key|authorization|bearer|private[_-]?key)\s*[:=]\s*[^\s,;]+/gi, "$1=[redacted]")
    .replace(/(^|[^A-Za-z0-9])S[A-Za-z2-7]{55}(?![A-Za-z0-9])/gi, "$1[redacted-seed]");
}

/**
 * Format a trustline operation error so that it clearly identifies the target asset
 * and safe issuer metadata, while keeping private connector payloads out of public
 * diagnostics and redacting any accidental secret seeds.
 */
export function formatTrustlineError(cause: unknown): Error {
  let rawMessage = "";
  if (cause instanceof Error) {
    rawMessage = cause.message;
  } else if (cause && typeof cause === "object") {
    // Only extract public error messages; private connector payloads
    // (such as `ext`, `payload`, `data`) are strictly kept out of diagnostics.
    const obj = cause as { message?: unknown; error?: unknown };
    if (typeof obj.message === "string" && obj.message.trim()) {
      rawMessage = obj.message.trim();
    } else if (typeof obj.error === "string" && obj.error.trim()) {
      rawMessage = obj.error.trim();
    }
  } else if (typeof cause === "string" && cause.trim()) {
    rawMessage = cause.trim();
  }

  const sanitized = sanitizeTrustlineDiagnostic(rawMessage);

  // If the message already contains both the asset code and safe issuer metadata,
  // preserve it directly.
  if (sanitized && sanitized.includes(USDC_CODE) && sanitized.includes(USDC_ISSUER)) {
    return new Error(sanitized);
  }

  const detail = sanitized ? `: ${sanitized}` : ".";
  return new Error(
    `Failed to add ${USDC_CODE} trustline (issuer: ${USDC_ISSUER})${detail}`,
  );
}

export type TrustlineStatus =
  /** Trustline present: the account can hold and stake USDC. */
  | "ready"
  /** Account exists and is funded, but holds no USDC trustline yet. */
  | "missing"
  /**
   * No account on the ledger at all. A Stellar account has to be funded with XLM
   * before it can do anything, including adding a trustline — deliberately
   * distinct from "missing", because the fix is different (get XLM, not click a
   * button here).
   */
  | "unfunded"
  /** Horizon could not be reached. Never reported as "missing". */
  | "unknown";

export interface TrustlineState {
  status: TrustlineStatus;
  /** Display USDC held, when a trustline exists. */
  balance: number | null;
}

export interface HorizonBalanceLine {
  asset_type: string;
  asset_code?: string;
  asset_issuer?: string;
  balance: string;
  limit?: string;
  buying_liabilities?: string;
  selling_liabilities?: string;
  last_modified_ledger?: number;
  is_authorized?: boolean;
  is_authorized_to_maintain_liabilities?: boolean;
  is_clawback_enabled?: boolean;
  liquidity_pool_id?: string;
  sponsor?: string;
}

export interface HorizonAccount {
  balances: readonly HorizonBalanceLine[];
}

export type HorizonAccountLoader = (address: string) => Promise<HorizonAccount>;

export interface ReadUsdcTrustlineOptions {
  loadAccount?: HorizonAccountLoader;
  server?: { loadAccount: HorizonAccountLoader };
  /**
   * Wallet session revision. When provided, allows cached read contexts to be
   * invalidated when the wallet session revision increments.
   */
  sessionRevision?: number;
  /**
   * Explicitly enable or bypass caching for synthetic tests or callers.
   */
  useCache?: boolean;
}

/**
 * Cached read context for trustline status.
 * Keyed by exact case-sensitive account address.
 */
export interface TrustlineReadContext {
  readonly address: string;
  readonly state: TrustlineState;
  readonly sessionRevision?: number;
  readonly cachedAt: number;
}

const trustlineReadCache = new Map<string, TrustlineReadContext>();

/**
 * Invalidate trustline read context.
 *
 * Preserves exact case-sensitive account identity: invalidating by address
 * purges only the affected account's read context while preserving other accounts.
 * Calling without arguments clears all cached read contexts (e.g. on network switch).
 *
 * @param target - Optional exact case-sensitive account address or invalidation criteria.
 */
export function invalidateTrustlineRead(
  target?: string | { address?: string; sessionRevision?: number },
): void {
  if (typeof target === "string") {
    trustlineReadCache.delete(target);
    return;
  }
  if (target?.address) {
    trustlineReadCache.delete(target.address);
    return;
  }
  trustlineReadCache.clear();
}

/**
 * Inspect the current size of the trustline read context cache (for tests).
 */
export function getTrustlineReadCacheSize(): number {
  return trustlineReadCache.size;
}

/**
 * Clear the entire trustline read context cache (for tests).
 */
export function clearTrustlineReadCache(): void {
  trustlineReadCache.clear();
}


function resolveAccountLoader(
  options: HorizonAccountLoader | ReadUsdcTrustlineOptions,
): HorizonAccountLoader {
  if (typeof options === "function") return options;
  if (options.loadAccount) return (address) => options.loadAccount!(address);
  if (options.server) return (address) => options.server!.loadAccount(address);
  return (address) => createHorizonServer().loadAccount(address);
}

/**
 * Read the USDC trustline straight from Horizon.
 *
 * Horizon rather than the SAC balance read in `lib/usdc.ts`: that helper folds
 * "no trustline", "no account" and "RPC hiccup" all into `null`, and this is the
 * one place where telling them apart is the whole point.
 *
 * Caches read contexts keyed by exact case-sensitive account address, invalidated
 * when the wallet session revision increments or when invalidateTrustlineRead is called.
 */
export async function readUsdcTrustline(
  address: string,
  options: HorizonAccountLoader | ReadUsdcTrustlineOptions = {},
): Promise<TrustlineState> {
  if (!isAccountAddress(address)) return { status: "unknown", balance: null };

  const opts: ReadUsdcTrustlineOptions =
    typeof options === "function" ? { loadAccount: options } : options;
  const isCustomLoader = Boolean(opts.loadAccount || opts.server?.loadAccount);
  // Opt-in: only session-scoped client reads cache, so server callers and confirmation polling always read fresh.
  const cacheEnabled = opts.useCache ?? (opts.sessionRevision !== undefined && !isCustomLoader);

  if (cacheEnabled) {
    const cached = trustlineReadCache.get(address);
    if (
      cached &&
      (opts.sessionRevision === undefined || cached.sessionRevision === opts.sessionRevision)
    ) {
      return cached.state;
    }
  }

  const loadAccount = resolveAccountLoader(options);
  try {
    const account = await loadAccount(address);
    const line = account.balances.find(
      (balance): balance is Horizon.HorizonApi.BalanceLineAsset =>
        (balance.asset_type === "credit_alphanum4" || balance.asset_type === "credit_alphanum12") &&
        balance.asset_code === USDC_CODE &&
        balance.asset_issuer === USDC_ISSUER,
    );
    const result: TrustlineState = !line
      ? { status: "missing", balance: null }
      : { status: "ready", balance: Number(line.balance) };

    if (cacheEnabled) {
      trustlineReadCache.set(address, {
        address,
        state: result,
        sessionRevision: opts.sessionRevision,
        cachedAt: Date.now(),
      });
    }

    return result;
  } catch (cause) {
    // Horizon answers a missing account with 404. Anything else is a transport
    // problem and must not be reported as a missing trustline — that would show
    // an "add trustline" button to someone who already has one.
    const status = (cause as { response?: { status?: number } })?.response?.status;
    const result: TrustlineState =
      status === 404 ? { status: "unfunded", balance: null } : { status: "unknown", balance: null };

    if (cacheEnabled && status === 404) {
      trustlineReadCache.set(address, {
        address,
        state: result,
        sessionRevision: opts.sessionRevision,
        cachedAt: Date.now(),
      });
    }

    return result;
  }
}

export interface TrustlineHorizonClient {
  loadAccount: (
    address: string,
  ) => Promise<ConstructorParameters<typeof TransactionBuilder>[0] & HorizonAccount>;
  submitTransaction: (
    transaction: ReturnType<typeof TransactionBuilder.fromXDR>,
  ) => Promise<{ hash: string }>;
}

export interface EnsureUsdcTrustlineOptions {
  /**
   * Optional cross-tab coordinator override (for deterministic tests or custom
   * scopes; defaults to the browser singleton in browser contexts and `null`
   * on the server).
   */
  coordinator?: WalletSigningCoordinator | null;
  /** Opt-in retry flag to clear a pending `uncertain_recovery` before prompting. */
  acknowledgeUncertainRecovery?: boolean;
  /** Optional operationId guard paired with {@link acknowledgeUncertainRecovery}. */
  expectedRecoveryOperationId?: string;
  /** Optional Horizon client override for deterministic offline testing. */
  horizon?: TrustlineHorizonClient;
  /** Account loader override for the trustline read and the transaction source account. */
  loadAccount?: HorizonAccountLoader;
  /** Submitter override (tests); defaults to the Horizon client. */
  submitTransaction?: HorizonTransactionSubmitter;
  /** Read/submit server override (tests). */
  server?: {
    loadAccount: HorizonAccountLoader;
    submitTransaction?: HorizonTransactionSubmitter;
  };
  /** Optional trustline reader override for testing. */
  readTrustline?: (address: string) => Promise<TrustlineState>;
  /**
   * Generation of the signing intent. When provided along with
   * getActiveIntentGeneration, ensureUsdcTrustline verifies that the intent
   * remains active after the wallet signs and drops obsolete results.
   */
  intentGeneration?: number;
  /** Accessor returning the active intent generation to guard against stale responses. */
  getActiveIntentGeneration?: () => number;
  /** Accessor returning the active wallet address to guard against account switches. */
  getActiveAddress?: () => string | null;
  /**
   * Maximum automatic retries for transient wallet transport errors raised
   * before anything is submitted. User rejections are never retried, and a
   * submitted transaction is never resubmitted.
   */
  maxRetries?: number;
  /** Delay in milliseconds between retry attempts (default 0). */
  retryDelayMs?: number;
  /** Hook called when an automatic retry is attempted. */
  onRetry?: (attempt: number, error: unknown) => void;
}

/** Read/submit server override accepted by {@link ensureUsdcTrustline}. */
export type HorizonTrustlineServer = NonNullable<EnsureUsdcTrustlineOptions["server"]>;

/**
 * Thrown when a signed USDC trustline transaction was submitted to Horizon,
 * but a transport/timeout error left the on-chain outcome uncertain.
 *
 * Exposes the deterministic transaction `hash` and explicitly sets
 * `canResubmit = false` so wallet flows reconcile instead of prompting the
 * user to resubmit a possibly successful transaction.
 */
export class UncertainTrustlineSubmissionError extends Error {
  readonly hash: string;
  readonly status = "uncertain-submission" as const;
  readonly canResubmit = false as const;

  constructor(hash: string, cause?: unknown) {
    super(
      `USDC trustline transaction ${hash} may have already succeeded on Stellar. Do not resubmit; reconcile status first.`,
      cause !== undefined ? { cause } : undefined,
    );
    this.name = "UncertainTrustlineSubmissionError";
    this.hash = hash;
  }
}

export interface HorizonSubmitResult {
  hash: string;
}

export type HorizonTransactionSubmitter = (
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  transaction: any,
) => Promise<HorizonSubmitResult>;

/**
 * Add the USDC trustline, signed by the connected wallet.
 *
 * One classic `changeTrust` operation, one signature, submitted through Horizon
 * (Soroban RPC does not accept classic-only transactions for submission in a way
 * that gains anything here). Idempotent from the caller's point of view: a
 * trustline that already exists returns immediately without prompting.
 *
 * Diagnostics identify the target asset and safe issuer metadata, keep private
 * connector payloads out of error messages, and redact secret seeds.
 */
/** A trustline error that keeps the USDC asset/issuer message and carries a wallet error code. */
function classifiedTrustlineError(cause: unknown, code: WalletErrorCode): WalletError {
  return new WalletError(formatTrustlineError(cause).message, code, cause instanceof Error ? cause : undefined);
}

export async function ensureUsdcTrustline(
  signer: StellarSigner,
  options: EnsureUsdcTrustlineOptions = {},
): Promise<{ added: boolean; hash?: string }> {
  // Reject secret seeds passed as signer.publicKey without echoing the secret.
  if (
    typeof signer?.publicKey === "string" &&
    (signer.publicKey.startsWith("S") || StrKey.isValidEd25519SecretSeed(signer.publicKey))
  ) {
    throw new Error(
      `Invalid signer public key for ${USDC_CODE} trustline (issuer: ${USDC_ISSUER}): secret seed must not be used as public key.`,
    );
  }

  // If an active address accessor is provided and already mismatched, abort immediately
  if (options.getActiveAddress && options.getActiveAddress() !== signer.publicKey) {
    throw new ObsoleteSigningIntentError({
      generation: options.intentGeneration ?? 0,
      activeGeneration: options.getActiveIntentGeneration?.() ?? 0,
      expectedAddress: signer.publicKey,
      currentAddress: options.getActiveAddress(),
      message: "Trustline signing aborted: wallet account switched before signing.",
    });
  }

  const existing = options.readTrustline
    ? await options.readTrustline(signer.publicKey)
    : await readUsdcTrustline(
        signer.publicKey,
        options.horizon ? { server: options.horizon } : options.loadAccount || options.server ? options : {},
      );
  if (existing.status === "ready") return { added: false };
  if (existing.status === "unfunded") {
    throw new Error(
      `This account does not exist on the Stellar ledger yet. Fund it with XLM first, then add the ${USDC_CODE} trustline (issuer: ${USDC_ISSUER}).`,
    );
  }

  const coordinator =
    options.coordinator !== undefined
      ? options.coordinator
      : typeof window !== "undefined"
        ? getBrowserWalletSigningCoordinator()
        : null;

  const maxRetries = options.maxRetries ?? 0;
  let attempt = 0;
  const execute = async (): Promise<{ added: boolean; hash?: string }> => {
   for (;;) {
    let submittedHash: string | undefined;
    try {
      const horizon = options.horizon ?? (options.server?.submitTransaction || options.submitTransaction ? null : createHorizonServer());
      const rawAccount = horizon
        ? await horizon.loadAccount(signer.publicKey)
        : await (options.server?.loadAccount ?? resolveAccountLoader(options))(signer.publicKey);
      const account =
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        typeof (rawAccount as any)?.sequenceNumber === "function"
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          ? (rawAccount as any)
          : new Account(
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              (rawAccount as any)?.id ?? (rawAccount as any)?.account_id ?? signer.publicKey,
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              String((rawAccount as any)?.sequence ?? "1"),
            );

    const transaction = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: NETWORK_PASSPHRASE,
    })
      .addOperation(Operation.changeTrust({ asset: usdcAsset() }))
      // 180s rather than the 30s used for simulation-only envelopes: this one is
      // actually submitted, and a hardware wallet confirmation can take a while.
      .setTimeout(180)
      .build();

    const signTx = resolveUncoordinatedSignTransaction(signer.signTransaction);
    const { signedTxXdr } = await signTx(transaction.toXDR(), {
      networkPassphrase: NETWORK_PASSPHRASE,
      address: signer.publicKey,
    });

    // Drop late wallet responses from an obsolete intent or a switched account
    // before anything reaches Horizon.
    const activeGen = options.getActiveIntentGeneration?.();
    const activeAddr = options.getActiveAddress?.();
    if (
      (options.intentGeneration !== undefined && activeGen !== undefined && activeGen !== options.intentGeneration) ||
      (options.getActiveAddress && activeAddr !== signer.publicKey)
    ) {
      throw new ObsoleteSigningIntentError({
        generation: options.intentGeneration ?? 0,
        activeGeneration: activeGen ?? (options.intentGeneration ?? 0),
        expectedAddress: signer.publicKey,
        currentAddress: activeAddr ?? null,
      });
    }

    const signed = TransactionBuilder.fromXDR(signedTxXdr, NETWORK_PASSPHRASE);
      submittedHash = signed.hash().toString("hex");
      const submit =
        options.submitTransaction ??
        options.server?.submitTransaction ??
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ((tx: any) => (horizon ?? createHorizonServer()).submitTransaction(tx));
      const result = await submit(signed);
      invalidateTrustlineRead(signer.publicKey);
      return { added: true, hash: result.hash || submittedHash };
    } catch (cause) {
      if (isObsoleteSigningIntentError(cause)) throw cause;
      // Signed and sent but the outcome is unknown: never invite a resubmit.
      if (submittedHash && isUncertainSubmissionError(cause)) {
        throw new UncertainTrustlineSubmissionError(submittedHash, cause);
      }
      // A user rejection is never retried automatically.
      if (isRejection(cause)) throw classifiedTrustlineError(cause, "rejected");
      // Only failures before submission are retried, so nothing is ever resubmitted.
      if (!submittedHash && attempt < maxRetries) {
        attempt += 1;
        options.onRetry?.(attempt, cause);
        if (options.retryDelayMs && options.retryDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, options.retryDelayMs));
        }
        continue;
      }
      if (isTransportUnavailable(cause)) throw classifiedTrustlineError(cause, "unavailable");
      throw formatTrustlineError(cause);
    }
   }
  };

  if (!coordinator) {
    return execute();
  }

  return coordinator.runOperation(
    {
      account: signer.publicKey,
      operationKind: "enable_trustline",
      acknowledgeUncertainRecovery: options.acknowledgeUncertainRecovery,
      expectedRecoveryOperationId: options.expectedRecoveryOperationId,
    },
    execute,
  );
}


// ── Decoupled submit / confirm (#769) ────────────────────────────────────────
//
// `ensureUsdcTrustline` above awaits `horizon.submitTransaction` and returns
// after the tx is already in a ledger. That is fine for a caller that stays
// on the screen, but a *resumable* setup needs the two steps separate: the
// classic trustline transaction must be submittable on its own, and the
// caller must be able to leave and come back before we treat it as ready.
//
// The two functions below provide that split without changing
// `ensureUsdcTrustline` — its behaviour and return shape are byte-identical.

/** Terminal or in-flight state of a decoupled trustline submission. */
export type TrustlineTransactionOutcome =
  | { status: "submitted"; hash: string }
  | { status: "confirmed"; hash: string }
  | { status: "failed"; reason: string };

/**
 * Build, sign and submit the classic USDC changeTrust — and stop there.
 *
 * The returned `hash` identifies the submission so the caller can persist
 * `pendingTrustlineIntent` and await confirmation later. No polling, no
 * confirmation wait: the caller decides when to call
 * {@link awaitUsdcTrustlineConfirmation}.
 *
 * An account that already holds the trustline is a no-op that returns the
 * "submitted" state with a synthetic hash so callers have one shape to
 * handle. The intent behind this (#769) is idempotency, not a real ledger
 * write, so no signature is prompted.
 */
export async function submitUsdcTrustline(
  signer: StellarSigner,
): Promise<TrustlineTransactionOutcome> {
  const existing = await readUsdcTrustline(signer.publicKey);
  if (existing.status === "ready") {
    return { status: "submitted", hash: "" };
  }
  if (existing.status === "unfunded") {
    return {
      status: "failed",
      reason:
        "This account does not exist on the Stellar ledger yet. Fund it with XLM first, then add the USDC trustline.",
    };
  }

  const horizon = createHorizonServer();
  const account = await horizon.loadAccount(signer.publicKey);

  const transaction = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(Operation.changeTrust({ asset: usdcAsset() }))
    .setTimeout(180)
    .build();

  const { signedTxXdr } = await signer.signTransaction(transaction.toXDR(), {
    networkPassphrase: NETWORK_PASSPHRASE,
    address: signer.publicKey,
  });

  const signed = TransactionBuilder.fromXDR(signedTxXdr, NETWORK_PASSPHRASE);
  try {
    const result = await horizon.submitTransaction(signed);
    invalidateTrustlineRead(signer.publicKey);
    return { status: "submitted", hash: result.hash };
  } catch (cause) {
    return {
      status: "failed",
      reason:
        cause instanceof Error
          ? cause.message
          : "Trustline submission failed.",
    };
  }
}

/**
 * Wait until the USDC trustline is present on chain, or fail.
 *
 * Polls the same Horizon read used by {@link readUsdcTrustline}; it does not
 * re-read the transaction hash. That is deliberate: the *observable* fact the
 * caller needs is "can this account hold USDC now?", which is exactly what
 * `readUsdcTrustline` answers. A trustline that appeared via another tab,
 * another device, or a wallet's built-in helper is the same outcome and must
 * resume the intent the same way.
 *
 * Bounded by `timeoutMs` (default 60s) so a stalled Horizon cannot hang a
 * resumption forever. Returns `{ status: "confirmed" }` as soon as the line
 * is present, and `{ status: "failed" }` on timeout or an unfunded account.
 */
export async function awaitUsdcTrustlineConfirmation(
  address: string,
  options: { timeoutMs?: number; intervalMs?: number; loadAccount?: HorizonAccountLoader } = {},
): Promise<TrustlineTransactionOutcome> {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const intervalMs = options.intervalMs ?? 2_000;
  const loader = options.loadAccount;
  const started = Date.now();

  while (Date.now() - started < timeoutMs) {
    const state = await readUsdcTrustline(address, loader ? { loadAccount: loader } : {});
    if (state.status === "ready") {
      return { status: "confirmed", hash: "" };
    }
    if (state.status === "unfunded") {
      return {
        status: "failed",
        reason: "Account is not funded on the Stellar ledger.",
      };
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }

  return {
    status: "failed",
    reason: `Trustline did not appear within ${timeoutMs}ms.`,
  };
}

/**
 * Fixture-friendly error classification for trustline submission outcomes.
 * Lets callers and tests distinguish user rejection, account switch,
 * timeout and late confirmation without a browser extension or live wallet.
 */
export type TrustlineSubmissionOutcome =
  | { kind: "confirmed"; hash: string }
  | { kind: "rejected" }
  | { kind: "account_switched"; expected: string; actual: string }
  | { kind: "timeout" }
  | { kind: "late_confirmation"; hash: string };
