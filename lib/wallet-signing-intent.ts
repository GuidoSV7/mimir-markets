/**
 * Obsolete signing-intent error, kept free of React and "use client" so server
 * modules such as lib/stellar-trustline.ts can throw it without importing the
 * wallet provider.
 */

/**
 * Thrown when an asynchronous wallet signing result arrives after the active
 * signing intent has been superseded or the active wallet account has changed.
 */
export class ObsoleteSigningIntentError extends Error {
  readonly generation: number;
  readonly activeGeneration: number;
  readonly expectedAddress: string;
  readonly currentAddress: string | null;

  constructor(details: {
    generation: number;
    activeGeneration: number;
    expectedAddress: string;
    currentAddress: string | null;
    message?: string;
  }) {
    super(
      details.message ??
        `Wallet signing result ignored: signing intent generation ${details.generation} is obsolete (active generation is ${details.activeGeneration}${
          details.expectedAddress !== details.currentAddress
            ? `, account switched from ${details.expectedAddress} to ${details.currentAddress ?? "disconnected"}`
            : ""
        }).`,
    );
    this.name = "ObsoleteSigningIntentError";
    this.generation = details.generation;
    this.activeGeneration = details.activeGeneration;
    this.expectedAddress = details.expectedAddress;
    this.currentAddress = details.currentAddress;
  }
}

/** Check if an unknown error represents an obsolete signing intent. */
export function isObsoleteSigningIntentError(
  error: unknown,
): error is ObsoleteSigningIntentError {
  return (
    error instanceof ObsoleteSigningIntentError ||
    (error instanceof Error &&
      (error.name === "ObsoleteSigningIntentError" ||
        /obsolete.*intent|stale.*intent|intent.*obsolete/i.test(error.message)))
  );
}
