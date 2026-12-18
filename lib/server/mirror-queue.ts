/**
 * What a basket subscriber has not mirrored yet.
 *
 * Following a basket records an intent; it cannot move money on its own. Soroban
 * has no `msg.sender` for a top-level call, so the staking account is an explicit
 * argument that must itself authorise -- `challenge_claim(challenger, …)` cannot
 * execute without that account's signature, and Mimir holds no key for the
 * subscriber. Delegated signing would need an owner-granted USDC allowance
 * (`lib/agents/spend-permissions.ts`), which a plain basket follower has not given.
 *
 * So the honest middle is this: compute what the subscriber WOULD have mirrored,
 * show it, and let them sign it themselves in one click. No custody, no waiting on
 * infrastructure that is not configured, and the queue is exactly the input the
 * delegated executor will consume once it exists.
 *
 * Positions already taken are excluded, so a mirror is never offered twice and
 * re-following does not duplicate anything.
 */

import "server-only";

import { getChallengersByClaimId, getClaimsByFilter, listBasketSubscriptions } from "@/lib/db";
import { computeMirrorAmountAtomic, formatMirrorAtomicUsdc, toUsdcAtomic } from "@/lib/baskets";
import {
  type BasketPolicy,
  DEFAULT_BASKET_POLICY,
  type FollowerMirrorPreview,
  type FollowerPosition,
  previewFollowerMirrorExposure,
} from "@/lib/baskets";
import { allBasketDefinitions } from "./basket-directory";
import { listDirectoryAgents } from "./agent-directory";
import { parseAddressParam } from "./api-validation";

export interface PendingMirror {
  basketId: string;
  basketName: string;
  claimId: number;
  question: string;
  /** The member whose position is being copied. */
  agentId: string;
  agentName: string;
  /** What that member staked, in exact 7-decimal atomic USDC units (base-10 integer string). */
  memberStakeAtomic: string;
  /** What the subscriber would stake: per-market cap scaled by weight, in exact 7-decimal atomic USDC units. */
  mirrorAmountAtomic: string;
  weightBps: number;
  deadline: number;
  category: string;
  mode: string;
  /** Per-market budget left after this mirror, in exact 7-decimal atomic USDC units. */
  remainingBudgetAtomic: string;
  requiresUserSignature: true;
  delegatedAuthority: false;
}

/** The data sources the queue is built from, injectable for testing. */
export interface MirrorQueueDependencies {
  listSubscriptions: (wallet: string) => Promise<string[]>;
  listDefinitions: () => Promise<Array<{ id: string; name: string; members: Array<{ agentId: string; weightBps: number }> }>>;
  listAgents: () => Promise<Array<{ id: string; displayName: string; address: string }>>;
  listOpenClaims: () => Promise<Array<{
    id: number;
    question?: string | null;
    deadline: number;
    creator?: string | null;
    category?: string | null;
    market_type?: string | null;
  }>>;
  listChallengers: (claimId: number) => Promise<Array<{ address: string; stake: number; stakeAtomic?: string | bigint }>>;
  /**
   * Recently resolved claims, used to explain why a suggestion disappeared
   * (`closed_market`). Optional so existing callers and fixtures keep working.
   */
  listClosedClaims?: () => Promise<Array<{ id: number; question?: string | null; deadline: number; creator?: string | null }>>;
  listFollowerPositions?: (wallet: string) => Promise<FollowerPosition[]>;
}

const defaultDependencies: MirrorQueueDependencies = {
  listSubscriptions: (wallet) => listBasketSubscriptions(wallet),
  listDefinitions: () => allBasketDefinitions(),
  listAgents: () => listDirectoryAgents(),
  listOpenClaims: () =>
    getClaimsByFilter({ states: ["open", "active"], orderBy: "deadline_asc", limit: 50 }),
  listChallengers: (claimId) => getChallengersByClaimId(claimId),
  listClosedClaims: () =>
    getClaimsByFilter({ states: ["resolved", "settled"], orderBy: "deadline_desc", limit: 50 }),
};

/**
 * Why a mirror suggestion is no longer actionable.
 *
 * - `closed_market`     — the claim resolved, or its deadline is too close to stake.
 * - `already_mirrored`  — the subscriber already holds a position on the claim.
 * - `stale_composition` — the basket member behind the signal is no longer in
 *                         the agent directory.
 */
export type MirrorIneligibilityReason = "closed_market" | "already_mirrored" | "stale_composition";

/** A suggestion that is no longer actionable, kept so the UI can say why. */
export interface IneligibleMirror {
  reason: MirrorIneligibilityReason;
  basketId: string;
  basketName: string;
  claimId: number;
  question: string;
  /** The member whose original position this was. Absent for stale_composition. */
  agentId?: string;
  agentName?: string;
  /** The member's original stake in atomic USDC (7 decimals), when known. */
  memberStakeAtomic?: string;
  deadline: number;
}

export interface MirrorEligibilityResult {
  /** Suggestions the subscriber can still act on, sorted by deadline ascending. */
  pending: PendingMirror[];
  /** Suggestions that are no longer actionable, with an explicit reason. */
  ineligible: IneligibleMirror[];
}

function stakeAtomicOf(position: { stake: number; stakeAtomic?: string | bigint }): string | undefined {
  try {
    return position.stakeAtomic !== undefined
      ? toUsdcAtomic(typeof position.stakeAtomic === "bigint" ? position.stakeAtomic : BigInt(position.stakeAtomic)).toString()
      : toUsdcAtomic(position.stake).toString();
  } catch {
    return undefined;
  }
}

/**
 * Mirrors still open to a subscriber.
 *
 * Weighted, not flat: a member at 10% of a basket should pull 10% of the
 * subscriber's per-market budget, or following a basket would just be following
 * whichever member happened to act first.
 */
export async function pendingMirrorsFor(
  subscriber: string,
  perMarketUsdc: Record<string, number> = {},
  dependencies: MirrorQueueDependencies = defaultDependencies,
): Promise<PendingMirror[]> {
  return (await classifyMirrorsFor(subscriber, perMarketUsdc, dependencies)).pending;
}

/**
 * Pending mirrors plus suggestions that are no longer actionable, each with an
 * explicit reason, so a suggestion never silently disappears.
 */
export async function classifyMirrorsFor(
  subscriber: string,
  perMarketUsdc: Record<string, number> = {},
  dependencies: MirrorQueueDependencies = defaultDependencies,
): Promise<MirrorEligibilityResult> {
  // Strkey check, and the address is then used verbatim throughout. The EVM regex
  // this replaced rejected every Stellar address, so the mirror queue was empty
  // for every real user; the `toLowerCase()` beside it would then have failed to
  // match any stored strkey even if the guard had let one through.
  const wallet = parseAddressParam(subscriber);
  if (!wallet) return { pending: [], ineligible: [] };

  const subscribed = await dependencies.listSubscriptions(wallet).catch(() => []);
  if (subscribed.length === 0) return { pending: [], ineligible: [] };

  const [definitions, directory, openClaims, closedClaims] = await Promise.all([
    dependencies.listDefinitions().catch(() => []),
    dependencies.listAgents().catch(() => []),
    dependencies.listOpenClaims().catch(() => []),
    (dependencies.listClosedClaims?.() ?? Promise.resolve([])).catch(() => []),
  ]);
  const agentById = new Map(directory.map((agent) => [agent.id, agent]));
  const nowSeconds = Math.floor(Date.now() / 1000);

  const pending: PendingMirror[] = [];
  const seenClaims = new Set<number>();
  const ineligible: IneligibleMirror[] = [];
  // One ineligible entry per (basket, claim).
  const classified = new Set<string>();

  for (const basketId of subscribed) {
    const definition = definitions.find((candidate) => candidate.id === basketId);
    if (!definition) continue;
    const budget = perMarketUsdc[basketId] ?? 2;

    const markIneligible = (
      reason: MirrorIneligibilityReason,
      claim: { id: number; question?: string | null; deadline: number },
      challengers: ReadonlyArray<{ address: string; stake: number; stakeAtomic?: string | bigint }>,
    ): void => {
      const key = `${basketId}:${claim.id}`;
      if (classified.has(key)) return;
      const base = {
        reason,
        basketId,
        basketName: definition.name,
        claimId: claim.id,
        question: claim.question ?? `Claim #${claim.id}`,
        deadline: claim.deadline,
      };
      if (reason === "stale_composition") {
        classified.add(key);
        ineligible.push(base);
        return;
      }
      for (const member of definition.members) {
        const agent = agentById.get(member.agentId);
        const position = agent ? challengers.find((c) => c.address === agent.address) : undefined;
        if (!agent || !position) continue;
        classified.add(key);
        ineligible.push({ ...base, agentId: agent.id, agentName: agent.displayName, memberStakeAtomic: stakeAtomicOf(position) });
        return;
      }
    };

    for (const claim of closedClaims) {
      if (claim.creator === wallet) continue;
      const challengers = await dependencies.listChallengers(claim.id).catch(() => []);
      markIneligible("closed_market", claim, challengers);
    }

    for (const claim of openClaims) {
      if (seenClaims.has(claim.id)) continue;
      if (claim.creator === wallet) continue;
      // No point offering a mirror that cannot be staked before it settles.
      const tooLate = claim.deadline <= nowSeconds + 300;

      const challengers = await dependencies.listChallengers(claim.id).catch(() => []);
      const taken = new Set(challengers.map((c) => c.address));
      if (taken.has(wallet)) {
        markIneligible("already_mirrored", claim, challengers);
        continue;
      }
      if (tooLate) {
        markIneligible("closed_market", claim, challengers);
        continue;
      }

      let sawMissingMember = false;
      for (const member of definition.members) {
        const agent = agentById.get(member.agentId);
        if (!agent) {
          sawMissingMember = true;
          continue;
        }
        const position = challengers.find((c) => c.address === agent.address);
        if (!position) continue;

        const mirrorAtomic = computeMirrorAmountAtomic(budget, member.weightBps);
        if (mirrorAtomic <= 0n) continue;

        let memberStakeAtomic: string;
        try {
          memberStakeAtomic =
            position.stakeAtomic !== undefined
              ? toUsdcAtomic(
                  typeof position.stakeAtomic === "bigint"
                    ? position.stakeAtomic
                    : BigInt(position.stakeAtomic),
                ).toString()
              : toUsdcAtomic(position.stake).toString();
        } catch {
          continue;
        }

        const category = claim.category ?? "general";
        const mode = claim.market_type ?? "pool";
        const budgetAtomic = toUsdcAtomic(budget);
        const remainingBudgetAtomic = (budgetAtomic > mirrorAtomic ? budgetAtomic - mirrorAtomic : 0n).toString();

        seenClaims.add(claim.id);
        pending.push({
          basketId, basketName: definition.name,
          claimId: claim.id, question: claim.question ?? `Claim #${claim.id}`,
          agentId: agent.id, agentName: agent.displayName,
          memberStakeAtomic, mirrorAmountAtomic: mirrorAtomic.toString(),
          weightBps: member.weightBps, deadline: claim.deadline,
          category,
          mode,
          remainingBudgetAtomic,
          requiresUserSignature: true,
          delegatedAuthority: false,
        });
        break; // one mirror per claim: the basket takes a side, not several
      }
      if (sawMissingMember && !seenClaims.has(claim.id)) markIneligible("stale_composition", claim, challengers);
    }
  }

  return {
    pending: pending.sort((a, b) => a.deadline - b.deadline),
    ineligible: ineligible.sort((a, b) => a.deadline - b.deadline),
  };
}

/**
 * Generate a follower mirror preview with portfolio exposure impact for a single claim.
 */
export async function previewFollowerMirror(args: {
  subscriber: string;
  claimId: number;
  perMarketUsdc?: Record<string, number>;
  policy?: BasketPolicy;
  currentPositions?: FollowerPosition[];
  dependencies?: MirrorQueueDependencies;
}): Promise<FollowerMirrorPreview | null> {
  const {
    subscriber,
    claimId,
    perMarketUsdc = {},
    policy = DEFAULT_BASKET_POLICY,
    dependencies = defaultDependencies,
  } = args;

  const wallet = parseAddressParam(subscriber);
  if (!wallet) return null;

  const [pendingList, definitions, directory, openClaims] = await Promise.all([
    pendingMirrorsFor(wallet, perMarketUsdc, dependencies),
    dependencies.listDefinitions().catch(() => []),
    dependencies.listAgents().catch(() => []),
    dependencies.listOpenClaims().catch(() => []),
  ]);

  let currentPositions = args.currentPositions;
  if (!currentPositions) {
    if (dependencies.listFollowerPositions) {
      currentPositions = await dependencies.listFollowerPositions(wallet).catch(() => []);
    } else {
      const positions: FollowerPosition[] = [];
      for (const openClaim of openClaims) {
        if (openClaim.id === claimId) continue;
        const challengers = await dependencies.listChallengers(openClaim.id).catch(() => []);
        const entry = challengers.find((c) => c.address === wallet);
        if (entry) {
          positions.push({
            claimId: openClaim.id,
            agentId: "self",
            category: openClaim.category ?? "general",
            mode: openClaim.market_type ?? "pool",
            amountUsdc: entry.stake,
          });
        }
      }
      currentPositions = positions;
    }
  }

  const targetMirror = pendingList.find((m) => m.claimId === claimId);
  if (targetMirror) {
    const configuredBudget = perMarketUsdc[targetMirror.basketId] ?? 2;
    return previewFollowerMirrorExposure({
      currentPositions,
      pendingMirror: {
        claimId: targetMirror.claimId,
        agentId: targetMirror.agentId,
        category: targetMirror.category,
        mode: targetMirror.mode,
        // Display-USDC for the read-only exposure preview; the queued amount stays atomic.
        mirrorUsdc: Number(formatMirrorAtomicUsdc(targetMirror.mirrorAmountAtomic)),
      },
      configuredBudgetUsdc: configuredBudget,
      policy,
    });
  }

  // If not in pending list, check if claim exists and is already mirrored
  const claim = openClaims.find((c) => c.id === claimId);
  if (!claim) return null;

  const challengers = await dependencies.listChallengers(claim.id).catch(() => []);
  const taken = challengers.find((c) => c.address === wallet);
  const isAlreadyInPositions = currentPositions.some((p) => p.claimId === claimId);

  if (taken || isAlreadyInPositions) {
    const subscribed = await dependencies.listSubscriptions(wallet).catch((): string[] => []);
    const definition = definitions.find((d) => subscribed.includes(d.id));
    const configuredBudget = definition ? (perMarketUsdc[definition.id] ?? 2) : 2;
    const member = definition?.members[0];
    const agent = member ? directory.find((a) => a.id === member.agentId) : undefined;

    return previewFollowerMirrorExposure({
      currentPositions: isAlreadyInPositions
        ? currentPositions
        : [
            ...currentPositions,
            {
              claimId: claim.id,
              agentId: agent?.id ?? "unknown",
              category: claim.category ?? "general",
              mode: claim.market_type ?? "pool",
              amountUsdc: taken?.stake ?? 0,
            },
          ],
      pendingMirror: {
        claimId: claim.id,
        agentId: agent?.id ?? "unknown",
        category: claim.category ?? "general",
        mode: claim.market_type ?? "pool",
        mirrorUsdc: taken?.stake ?? 1,
      },
      configuredBudgetUsdc: configuredBudget,
      policy,
    });
  }

  return null;
}

/**
 * Generate previews with portfolio exposure impact for all pending mirrors.
 */
export async function previewFollowerMirrors(args: {
  subscriber: string;
  perMarketUsdc?: Record<string, number>;
  policy?: BasketPolicy;
  currentPositions?: FollowerPosition[];
  dependencies?: MirrorQueueDependencies;
}): Promise<FollowerMirrorPreview[]> {
  const {
    subscriber,
    perMarketUsdc = {},
    policy = DEFAULT_BASKET_POLICY,
    dependencies = defaultDependencies,
  } = args;

  const wallet = parseAddressParam(subscriber);
  if (!wallet) return [];

  const pendingList = await pendingMirrorsFor(wallet, perMarketUsdc, dependencies);
  if (pendingList.length === 0) return [];

  let currentPositions = args.currentPositions;
  if (!currentPositions) {
    if (dependencies.listFollowerPositions) {
      currentPositions = await dependencies.listFollowerPositions(wallet).catch(() => []);
    } else {
      const openClaims = await dependencies.listOpenClaims().catch(() => []);
      const positions: FollowerPosition[] = [];
      for (const openClaim of openClaims) {
        const challengers = await dependencies.listChallengers(openClaim.id).catch(() => []);
        const entry = challengers.find((c) => c.address === wallet);
        if (entry) {
          positions.push({
            claimId: openClaim.id,
            agentId: "self",
            category: openClaim.category ?? "general",
            mode: openClaim.market_type ?? "pool",
            amountUsdc: entry.stake,
          });
        }
      }
      currentPositions = positions;
    }
  }

  return pendingList.map((mirror) => {
    const configuredBudget = perMarketUsdc[mirror.basketId] ?? 2;
    return previewFollowerMirrorExposure({
      currentPositions: currentPositions!,
      pendingMirror: {
        claimId: mirror.claimId,
        agentId: mirror.agentId,
        category: mirror.category,
        mode: mirror.mode,
        mirrorUsdc: Number(formatMirrorAtomicUsdc(mirror.mirrorAmountAtomic)),
      },
      configuredBudgetUsdc: configuredBudget,
      policy,
    });
  });
}
