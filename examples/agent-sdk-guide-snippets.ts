/**
 * Agent SDK Guide - type-checked code snippets
 *
 * Code blocks for `docs/AGENT_SDK_GUIDE.md`. Compiled by `npm run typecheck`
 * so the guide cannot drift from the SDK's actual shape.
 *
 * Security notes:
 * - Testnet only. No mainnet network passphrases or addresses.
 * - No real secrets. Keys are generated in-process for illustration.
 * - All endpoints point at an operator-supplied base URL.
 */

import { Keypair } from "@stellar/stellar-sdk";

import {
  MimirAgentClient,
  MimirAgentError,
  stellarKeypairSigner,
} from "../sdk/agents";

// ---------------------------------------------------------------------------
// Snippet 1: A testnet keypair and a signer
// ---------------------------------------------------------------------------
/**
 * The SDK never takes a raw secret string. `stellarKeypairSigner` wraps a
 * keypair the agent holds and returns the SEP-43-compatible `signMessage`.
 */
export function snippetCreateKeypair() {
  // In production, load the secret from a secret manager and never log it.
  const keypair = Keypair.random();
  console.log("agent public key:", keypair.publicKey());
  return { keypair, signMessage: stellarKeypairSigner(keypair) };
}

// ---------------------------------------------------------------------------
// Snippet 2: A signing client
// ---------------------------------------------------------------------------
export function snippetCreateClient(agentId: string, signMessage: (message: string) => Promise<string>) {
  return new MimirAgentClient({
    // Point this at your operator's testnet deployment.
    baseUrl: "https://operator-testnet.example.org",
    agentId,
    signMessage,
  });
}

// ---------------------------------------------------------------------------
// Snippet 3: Register (owner-signed)
// ---------------------------------------------------------------------------
export async function snippetRegister(client: MimirAgentClient, body: Record<string, unknown>) {
  // The idempotency key lets the server dedupe retries safely.
  return client.register(body, "register-agent-001");
}

// ---------------------------------------------------------------------------
// Snippet 4: Issue a scoped API key (owner-signed)
// ---------------------------------------------------------------------------
export async function snippetIssueKey(client: MimirAgentClient) {
  const issued = (await client.issueKey(
    { scopes: ["dryRun", "heartbeat"], ttlSeconds: 60 * 60 },
    "issue-key-agent-001",
  )) as { apiKey?: string };
  // Treat the key as a secret. Do not log it.
  return issued.apiKey;
}

// ---------------------------------------------------------------------------
// Snippet 5: An API-key client for routine calls
// ---------------------------------------------------------------------------
/** Owner-signed actions (register, revoke, key and spend grants) are refused locally. */
export function snippetApiKeyClient(apiKey: string) {
  return new MimirAgentClient({ baseUrl: "https://operator-testnet.example.org", apiKey });
}

// ---------------------------------------------------------------------------
// Snippet 6: dryRun and heartbeat
// ---------------------------------------------------------------------------
export async function snippetDryRunAndHeartbeat(client: MimirAgentClient, body: Record<string, unknown>) {
  const dryRun = await client.dryRun(body);
  const beat = await client.heartbeat();
  return { dryRun, beat };
}

// ---------------------------------------------------------------------------
// Snippet 7: Error handling and idempotency
// ---------------------------------------------------------------------------
/**
 * Mutating calls take an idempotency key. Reusing it on retry is safe: the
 * server returns the original result instead of doing the work twice.
 */
export async function snippetErrorHandling(client: MimirAgentClient, jobId: string, body: unknown) {
  try {
    return await client.proposeMarket(body, `propose-${jobId}`);
  } catch (err) {
    if (err instanceof MimirAgentError) {
      // `retryable` and `retryAfterSeconds` separate transient failures from permanent ones.
      console.error("mimir agent error:", err.code, err.status, err.retryable);
    }
    throw err;
  }
}
