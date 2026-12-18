import { test } from "node:test";
import assert from "node:assert/strict";
import { consumeRetry, createClaimRetryBudget } from "../../agents/oracle/sports-finality";
import { createOracleRetryBudget } from "../../lib/oracle/unresolvable-policy";

test("evidence and settlement retries draw from independent counters", () => {
  let budget = createClaimRetryBudget("7", { evidenceBudget: 1, settlementBudget: 2 });
  const first = consumeRetry(budget, "evidence");
  assert.equal(first.allowed, true);
  budget = first.budget;
  const second = consumeRetry(budget, "evidence");
  assert.deepEqual(second.allowed ? null : second.reason, "evidence");
  assert.equal(consumeRetry(budget, "settlement").allowed, true);
});

test("oracle retry budget is bounded per claim and resets", () => {
  const budget = createOracleRetryBudget({ maxAttempts: 2 });
  budget.recordFailure("a");
  assert.equal(budget.canRetry("a"), true);
  budget.recordFailure("a");
  assert.equal(budget.canRetry("a"), false);
  assert.equal(budget.canRetry("b"), true);
  budget.reset("a");
  assert.equal(budget.attempts("a"), 0);
  assert.throws(() => createOracleRetryBudget({ maxAttempts: 0 }));
});
