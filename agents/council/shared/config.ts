/**
 * Council worker numeric settings, parsed and validated once at boot (#740).
 *
 * A malformed value stops the worker with every offending variable named,
 * instead of turning into NaN and silently disabling a loop or a spend cap.
 * Defaults are the values the worker used before this module existed.
 */

export interface CouncilConfig {
  pollIntervalMs: number;
  maxClaimsPerCycle: number;
  decisionDelayMs: number;
  peerReadsPerPersona: number;
  peerReadDelayMs: number;
  /** Per-persona cap on paid peer reads per cycle, in USDC (display unit). */
  peerReadCapUsdc: number;
  llmThrottleMs: number;
}

export type CouncilConfigResult =
  | { ok: true; config: CouncilConfig }
  | { ok: false; errors: string[] };

interface Field {
  key: keyof CouncilConfig;
  env: string;
  fallback: number;
  integer: boolean;
  max: number;
}

const DAY_MS = 86_400_000;

const FIELDS: readonly Field[] = [
  { key: "pollIntervalMs", env: "COUNCIL_POLL_INTERVAL_MS", fallback: 180_000, integer: true, max: DAY_MS },
  { key: "maxClaimsPerCycle", env: "COUNCIL_MAX_CLAIMS", fallback: 1, integer: true, max: 1_000 },
  { key: "decisionDelayMs", env: "COUNCIL_DECISION_DELAY_MS", fallback: 30_000, integer: true, max: DAY_MS },
  { key: "peerReadsPerPersona", env: "COUNCIL_PEER_READS_PER_PERSONA", fallback: 2, integer: true, max: 100 },
  { key: "peerReadDelayMs", env: "COUNCIL_PEER_READ_DELAY_MS", fallback: 15_000, integer: true, max: DAY_MS },
  { key: "peerReadCapUsdc", env: "COUNCIL_PEER_READ_CAP_USDC", fallback: 0.003, integer: false, max: 10 },
  { key: "llmThrottleMs", env: "COUNCIL_LLM_THROTTLE_MS", fallback: 8_000, integer: true, max: DAY_MS },
];

export function parseCouncilConfig(env: Record<string, string | undefined>): CouncilConfigResult {
  const errors: string[] = [];
  const config = {} as CouncilConfig;
  for (const field of FIELDS) {
    const raw = env[field.env]?.trim();
    if (raw === undefined || raw === "") {
      config[field.key] = field.fallback;
      continue;
    }
    const value = Number(raw);
    if (!Number.isFinite(value)) {
      errors.push(`${field.env} must be a number (got "${raw}")`);
    } else if (value < 0) {
      errors.push(`${field.env} must not be negative (got ${raw})`);
    } else if (field.integer && !Number.isInteger(value)) {
      errors.push(`${field.env} must be an integer (got ${raw})`);
    } else if (value > field.max) {
      errors.push(`${field.env} must be at most ${field.max} (got ${raw})`);
    } else {
      config[field.key] = value;
    }
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, config };
}
