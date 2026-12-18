/**
 * Baskets a user composed.
 *
 * GET  lists them. POST creates one, owner-signed.
 *
 * The signature is the whole authorisation: a basket earns its creator a fee, so
 * "who made this" has to be something they proved rather than something they
 * typed. Same reasoning as agent registration.
 *
 * The signed message carries a nonce and an expiry timestamp (the same pattern
 * as ownership transfers), so a captured signature cannot be replayed to create
 * duplicate baskets.
 */

import { randomUUID } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { isStellarAccount, verifyStellarSignedMessage } from "@/lib/stellar-message";

import { apiError } from "@/lib/api/errors";
import { clientIpFrom } from "@/lib/api/origin";
import { authorizeRequest } from "@/lib/api/policy";
import { BASKET_EXPIRY_MS, basketMessage, transferMessage, validateBasket, type BasketAgentWeight } from "@/lib/baskets";
import { DEFAULT_BASKET_POLICY } from "@/lib/server/basket-directory";
import { listDirectoryAgents } from "@/lib/server/agent-directory";
import { consumeNonce } from "@/lib/server/nonce-store";
import { insertBasket, listBaskets } from "@/lib/db";

export const dynamic = "force-dynamic";

// Re-export so callers that import from this route path still resolve them —
// the canonical source is now lib/baskets.ts (importable in tests without the
// Next.js server stack), but nothing outside this file imported these before.
export { basketMessage, transferMessage };

// Bounds on the member list. A basket is a small, hand-composed portfolio; an
// unbounded array would let a single request inflate the signed message and the
// stored JSON, and would make the directory lookup below quadratic.
const MAX_MEMBERS = 50;
// Cap on the total serialized size of the members payload, in bytes.
const MAX_MEMBERS_BYTES = 8 * 1024;

function slugify(name: string): string {
  return name.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-|-+$/g, "").slice(0, 60);
}


export async function GET(req: NextRequest) {
  const gate = await authorizeRequest("public_read", { route: "/api/baskets", ip: clientIpFrom(req.headers) });
  if (!gate.allowed && gate.error) {
    return NextResponse.json(gate.error.body, { status: gate.error.status, headers: gate.error.headers });
  }
  const baskets = await listBaskets().catch(() => []);
  return NextResponse.json({ baskets }, { headers: { "cache-control": "no-store" } });
}

export async function POST(req: NextRequest) {
  const gate = await authorizeRequest("public_read", { route: "/api/baskets", ip: clientIpFrom(req.headers) });
  if (!gate.allowed && gate.error) {
    return NextResponse.json(gate.error.body, { status: gate.error.status, headers: gate.error.headers });
  }

  let body: {
    name?: string; thesis?: string; creator?: string; signature?: string;
    nonce?: string; expiresAt?: number | string;
    members?: Array<{ agentId?: string; weightBps?: number }>;
  };
  try {
    body = await req.json();
  } catch {
    const err = apiError("invalid_request", "invalid JSON");
    return NextResponse.json(err.body, { status: err.status });
  }

  // Bound the raw member array before any per-element work or database access.
  const rawMembers = body.members ?? [];
  if (!Array.isArray(rawMembers)) {
    const err = apiError("invalid_request", "members must be an array");
    return NextResponse.json(err.body, { status: err.status });
  }
  if (rawMembers.length > MAX_MEMBERS) {
    const err = apiError("invalid_request", `members must contain at most ${MAX_MEMBERS} entries`);
    return NextResponse.json(err.body, { status: err.status });
  }
  const membersBytes = new TextEncoder().encode(JSON.stringify(rawMembers)).length;
  if (membersBytes > MAX_MEMBERS_BYTES) {
    const err = apiError("invalid_request", `members payload must be at most ${MAX_MEMBERS_BYTES} bytes`);
    return NextResponse.json(err.body, { status: err.status });
  }

  const name = String(body.name ?? "").trim().slice(0, 60);
  // Trimmed, never lowercased — see basketMessage above.
  const creator = String(body.creator ?? "").trim();
  const members = rawMembers
    .map((m) => ({ agentId: String(m.agentId ?? ""), weightBps: Math.round(Number(m.weightBps ?? 0)) }))
    .filter((m) => m.agentId && Number.isFinite(m.weightBps));

  if (!name || !isStellarAccount(creator) || members.length === 0) {
    const err = apiError("invalid_request", "name, creator and members are required");
    return NextResponse.json(err.body, { status: err.status });
  }

  // Members must exist. A basket naming an agent nobody can find would show a
  // weight that silently does nothing.
  const directory = await listDirectoryAgents().catch(() => []);
  const known = new Set(directory.map((agent) => agent.id));
  const missing = members.filter((m) => !known.has(m.agentId)).map((m) => m.agentId);
  if (missing.length > 0) {
    const err = apiError("invalid_request", `unknown agents: ${missing.join(", ")}`);
    return NextResponse.json(err.body, { status: err.status });
  }

  const weights: BasketAgentWeight[] = members.map((m) => {
    const agent = directory.find((candidate) => candidate.id === m.agentId)!;
    return { agentId: m.agentId, weightBps: m.weightBps, category: agent.track, mode: "pool" };
  });
  const policyErrors = validateBasket(weights, DEFAULT_BASKET_POLICY);
  if (policyErrors.length > 0) {
    const err = apiError("invalid_request", policyErrors.join(", "));
    return NextResponse.json(err.body, { status: err.status });
  }

  // Nonce + expiry: the same pattern as ownership transfers. The nonce is consumed
  // only after the signature verifies, so an invalid signature cannot burn a
  // valid nonce.
  const nonce = String(body.nonce ?? "").trim();
  if (!nonce || nonce.length > 200) {
    const err = apiError("invalid_request", "nonce is required");
    return NextResponse.json(err.body, { status: err.status });
  }
  const expiresAt = typeof body.expiresAt === "string" ? Date.parse(body.expiresAt) : Number(body.expiresAt);
  if (!Number.isFinite(expiresAt)) {
    const err = apiError("invalid_request", "expiresAt is required");
    return NextResponse.json(err.body, { status: err.status });
  }
  const now = Date.now();
  if (expiresAt <= now) {
    const err = apiError("invalid_signature", "signature expired");
    return NextResponse.json(err.body, { status: err.status });
  }
  if (expiresAt - now > BASKET_EXPIRY_MS) {
    const err = apiError("invalid_signature", "expiry too far in the future");
    return NextResponse.json(err.body, { status: err.status });
  }

  const signature = String(body.signature ?? "").trim();
  if (!signature) {
    const err = apiError("invalid_signature", "creator signature is required");
    return NextResponse.json(err.body, { status: err.status });
  }
  const valid = verifyStellarSignedMessage({
    address: creator,
    message: basketMessage({ name, creator, members, nonce, expiresAt }),
    signature,
  });
  if (!valid) {
    const err = apiError("invalid_signature", "creator signature rejected");
    return NextResponse.json(err.body, { status: err.status });
  }

  // Consume the nonce only after the signature checks out. The nonce store is
  // namespaced by creator so two different wallets can never collide.
  const consumed = await consumeNonce(`basket-create:${creator}`, nonce, now).catch(() => false);
  if (!consumed) {
    const err = apiError("conflict", "nonce already used");
    return NextResponse.json(err.body, { status: 409 });
  }

  // Suffixed with a short random tail: two people naming a basket "Momentum" must
  // not collide, and a creator-prefixed id would leak the wallet into the URL.
  const basketId = `${slugify(name) || "basket"}-${randomUUID().slice(0, 6)}`;
  await insertBasket({
    basketId, creatorWallet: creator, name,
    thesis: String(body.thesis ?? "").trim().slice(0, 300),
    membersJson: JSON.stringify(members),
    createdAt: Date.now(),
  });

  return NextResponse.json({ basketId }, { headers: { "cache-control": "no-store" } });
}
