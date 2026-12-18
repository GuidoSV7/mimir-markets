import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { parseCouncilConfig } from "../../agents/council/shared/config";

describe("parseCouncilConfig", () => {
  it("returns today's defaults when every variable is unset", () => {
    const result = parseCouncilConfig({});
    assert.equal(result.ok, true);
    if (!result.ok) throw new Error("unreachable");
    assert.deepEqual(result.config, {
      pollIntervalMs: 180_000,
      maxClaimsPerCycle: 1,
      decisionDelayMs: 30_000,
      peerReadsPerPersona: 2,
      peerReadDelayMs: 15_000,
      peerReadCapUsdc: 0.003,
      llmThrottleMs: 8_000,
    });
  });

  it("parses valid overrides", () => {
    const result = parseCouncilConfig({
      COUNCIL_POLL_INTERVAL_MS: "15000",
      COUNCIL_MAX_CLAIMS: "25",
      COUNCIL_DECISION_DELAY_MS: "2000",
      COUNCIL_PEER_READS_PER_PERSONA: "5",
      COUNCIL_PEER_READ_DELAY_MS: "750",
      COUNCIL_PEER_READ_CAP_USDC: "2.5",
      COUNCIL_LLM_THROTTLE_MS: "1000",
    });
    assert.equal(result.ok, true);
    if (!result.ok) throw new Error("unreachable");
    assert.deepEqual(result.config, {
      pollIntervalMs: 15_000,
      maxClaimsPerCycle: 25,
      decisionDelayMs: 2_000,
      peerReadsPerPersona: 5,
      peerReadDelayMs: 750,
      peerReadCapUsdc: 2.5,
      llmThrottleMs: 1_000,
    });
  });

  for (const [name, env, variable] of [
    ["a non-numeric value", { COUNCIL_POLL_INTERVAL_MS: "abc" }, "COUNCIL_POLL_INTERVAL_MS"],
    ["a negative value", { COUNCIL_MAX_CLAIMS: "-1" }, "COUNCIL_MAX_CLAIMS"],
    ["a non-integer where an integer is required", { COUNCIL_MAX_CLAIMS: "2.5" }, "COUNCIL_MAX_CLAIMS"],
    ["a value above the maximum", { COUNCIL_PEER_READ_CAP_USDC: "99999999" }, "COUNCIL_PEER_READ_CAP_USDC"],
  ] as const) {
    it(`reports ${name}`, () => {
      const result = parseCouncilConfig(env);
      assert.equal(result.ok, false);
      if (result.ok) throw new Error("unreachable");
      assert.match(result.errors.join("\n"), new RegExp(variable));
    });
  }

  it("reports multiple errors together", () => {
    const result = parseCouncilConfig({
      COUNCIL_POLL_INTERVAL_MS: "abc",
      COUNCIL_MAX_CLAIMS: "-1",
      COUNCIL_DECISION_DELAY_MS: "2.5",
      COUNCIL_PEER_READS_PER_PERSONA: "x",
      COUNCIL_PEER_READ_DELAY_MS: "-5",
      COUNCIL_PEER_READ_CAP_USDC: "99999999",
      COUNCIL_LLM_THROTTLE_MS: "-1",
    });
    assert.equal(result.ok, false);
    if (result.ok) throw new Error("unreachable");
    const message = result.errors.join("\n");
    for (const name of [
      "COUNCIL_POLL_INTERVAL_MS",
      "COUNCIL_MAX_CLAIMS",
      "COUNCIL_DECISION_DELAY_MS",
      "COUNCIL_PEER_READS_PER_PERSONA",
      "COUNCIL_PEER_READ_DELAY_MS",
      "COUNCIL_PEER_READ_CAP_USDC",
      "COUNCIL_LLM_THROTTLE_MS",
    ]) {
      assert.ok(message.includes(name), name);
    }
  });
});
