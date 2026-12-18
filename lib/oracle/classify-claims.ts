/**
 * Pure classification of a poll's claims for the oracle worker (#649).
 *
 * Same rules the per-id loop applied: an ACTIVE claim past its deadline is
 * due for settlement; an OPEN or ACTIVE claim before its deadline can still be
 * challenged. Everything else (resolved, cancelled, …) is neither.
 */

export interface OracleClassifiableClaim {
  state: string;
  /** Unix seconds, same unit as `now`. */
  deadline: number;
}

export function classifyClaimsForOracle<T extends OracleClassifiableClaim>(
  claims: readonly T[],
  now: number,
): { expiredActive: T[]; challengeable: T[] } {
  const expiredActive: T[] = [];
  const challengeable: T[] = [];
  for (const claim of claims) {
    if (claim.state === "active" && claim.deadline <= now) {
      expiredActive.push(claim);
    } else if ((claim.state === "open" || claim.state === "active") && claim.deadline > now) {
      challengeable.push(claim);
    }
  }
  return { expiredActive, challengeable };
}
