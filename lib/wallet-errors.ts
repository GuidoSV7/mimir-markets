/**
 * Wallet error classification shared by the browser wallet provider and the
 * USDC trustline helper. Kept free of React so server and agent code that use
 * `lib/stellar-trustline.ts` do not pull in the client wallet module.
 */

export type WalletErrorCode = "rejected" | "unavailable" | "error";

/**
 * Structured wallet error preserving classification code, original cause,
 * and user-actionable diagnostics.
 */
export class WalletError extends Error {
  readonly code: WalletErrorCode;
  readonly cause?: unknown;

  constructor(message: string, code: WalletErrorCode, cause?: unknown) {
    super(message);
    this.name = "WalletError";
    this.code = code;
    this.cause = cause;
  }
}

/**
 * Returns true if the message or error corresponds to a user cancellation or rejection.
 */
export function isRejection(messageOrError: unknown): boolean {
  if (!messageOrError) return false;
  if (typeof messageOrError === "object" && messageOrError !== null && "code" in messageOrError) {
    if ((messageOrError as { code?: unknown }).code === "rejected") return true;
  }
  const message =
    messageOrError instanceof Error
      ? messageOrError.message
      : typeof messageOrError === "object" && messageOrError !== null && "message" in messageOrError
        ? String((messageOrError as { message?: unknown }).message ?? "")
        : String(messageOrError);
  return /reject|denied|cancel|closed the modal|user declined|declined/i.test(message);
}

/**
 * Returns true if the message or error indicates that the wallet transport
 * or extension is unavailable, not installed, disconnected, or unreachable.
 */
export function isTransportUnavailable(messageOrError: unknown): boolean {
  if (!messageOrError) return false;
  if (typeof messageOrError === "object" && messageOrError !== null && "code" in messageOrError) {
    if ((messageOrError as { code?: unknown }).code === "unavailable") return true;
  }
  const message =
    messageOrError instanceof Error
      ? messageOrError.message
      : typeof messageOrError === "object" && messageOrError !== null && "message" in messageOrError
        ? String((messageOrError as { message?: unknown }).message ?? "")
        : String(messageOrError);

  if (isRejection(message)) return false;

  return /not installed|not available|unavailable|wallet not found|extension not found|module not found|no provider|cannot connect to wallet|transport.*(?:error|closed|unavailable|disconnected|failed)|device.*disconnected|hardware.*disconnected|unreachable|not connected|failed to connect/i.test(
    message,
  );
}

/**
 * Redact Stellar secret seeds (S… 56 base32 chars) and sensitive key patterns
 * from diagnostic/error strings to avoid leaking credentials.
 */
export function sanitizeWalletMessage(message: string): string {
  if (!message) return "";
  return message
    .replace(/(api[_-]?key|authorization|bearer|private[_-]?key|secret(?:[_-]?seed)?)\s*[:=]\s*S[A-Za-z2-7]{55}/gi, "$1=[redacted-seed]")
    .replace(/(api[_-]?key|authorization|bearer|private[_-]?key)\s*[:=]\s*[^\s,;]+/gi, "$1=[redacted]")
    .replace(/(^|[^A-Za-z0-9])S[A-Za-z2-7]{55}(?![A-Za-z0-9])/gi, "$1[redacted-seed]");
}

/**
 * The kit rejects with plain `{ code, message }` objects, not `Error`s, so a
 * `catch (e) { e.message }` at a call site reads `undefined`. Everything crossing
 * out of this module becomes a real `WalletError` with a message worth showing
 * and an explicit error code.
 *
 * Private connector payloads (such as `ext` or `payload` details) are kept out
 * of public diagnostics and error messages, and secret seeds are redacted.
 */
export function toWalletError(cause: unknown, action: string): WalletError {
  if (cause instanceof WalletError) return cause;

  let message = "";
  let kitCode: number | undefined;

  if (cause instanceof Error) {
    message = cause.message;
  } else if (cause && typeof cause === "object") {
    const kitError = cause as {
      code?: number;
      message?: string;
      ext?: unknown;
      payload?: unknown;
      data?: unknown;
    };
    kitCode = kitError.code;
    if (typeof kitError.message === "string" && kitError.message.trim()) {
      message = kitError.message.trim();
    }
    // Private connector payloads (kitError.ext, kitError.payload) are intentionally
    // omitted from public diagnostics and error messages.
  } else if (typeof cause === "string" && cause.trim()) {
    message = cause.trim();
  }

  if (!message) {
    message = `Could not ${action}.`;
  }

  let code: WalletErrorCode = "error";
  if (isRejection(message) || kitCode === 4001) {
    code = "rejected";
  } else if (isTransportUnavailable(message) || kitCode === -32000 || kitCode === -32001) {
    code = "unavailable";
  }

  // Only an Error is kept as `cause`: raw kit objects can carry private connector payloads.
  return new WalletError(sanitizeWalletMessage(message), code, cause instanceof Error ? cause : undefined);
}
