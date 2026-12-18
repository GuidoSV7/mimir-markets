import assert from "node:assert/strict";
import test from "node:test";

import { classifyClaimsForOracle } from "../../lib/oracle/classify-claims";

test("splits claims into due-for-settlement and still-challengeable", () => {
  const now = 1_000;
  const claims = [
    { id: 1, state: "active", deadline: 1_000 },
    { id: 2, state: "active", deadline: 1_001 },
    { id: 3, state: "open", deadline: 2_000 },
    { id: 4, state: "open", deadline: 500 },
    { id: 5, state: "resolved", deadline: 500 },
    { id: 6, state: "cancelled", deadline: 5_000 },
  ];
  const { expiredActive, challengeable } = classifyClaimsForOracle(claims, now);
  assert.deepEqual(expiredActive.map((c) => c.id), [1]);
  assert.deepEqual(challengeable.map((c) => c.id), [2, 3]);
});
