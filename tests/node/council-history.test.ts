import assert from "node:assert/strict";
import test from "node:test";

import { MAX_HISTORY_RAW_CHARS, parseHistory } from "../../lib/council/history";

test("parses, filters and caps prior juror reports", () => {
  assert.deepEqual(parseHistory(JSON.stringify(["a", 1, "b"])), ["a", "b"]);
  assert.equal(parseHistory(JSON.stringify(Array(20).fill("x"))).length, 8);
  assert.equal(parseHistory(JSON.stringify(["y".repeat(900)]))[0].length, 300);
});

test("malformed or oversized input degrades to an empty history", () => {
  assert.deepEqual(parseHistory(null), []);
  assert.deepEqual(parseHistory("{not json"), []);
  assert.deepEqual(parseHistory('{"a":1}'), []);
  assert.deepEqual(parseHistory(JSON.stringify(["z".repeat(MAX_HISTORY_RAW_CHARS)])), []);
});
