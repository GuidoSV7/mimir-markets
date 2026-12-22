/**
 * GET /api/challenge-opportunities `limit` validation against a fake read index.
 *
 * The fake pool records every query and always answers with one valid row, so
 * the route never falls through to the seed refresh (which reads the network).
 */
import assert from "node:assert/strict";
import test, { after, beforeEach } from "node:test";

import { GET } from "../../app/api/challenge-opportunities/route";

type Query = { sql: string; args: unknown[] };

const ROW = {
  locale: "en",
  id: "seed-1",
  source_url: "https://example.com/source",
  source_type: "html",
  source_summary: "Summary",
  category: "crypto",
  claim_text: "Will it settle?",
  side_a: "Yes",
  side_b: "No",
  deadline_at: "2030-01-01T00:00:00.000Z",
  timezone: "UTC",
  primary_resolution_source: "https://example.com/source",
  settlement_rule: "Rule",
  ambiguity_flags_json: "[]",
  confidence_score: 80,
  claim_strength_score: 70,
  claim_strength_tier: "strong",
  action: "create",
  existing_claim_id: null,
  generated_at: 1_760_000_000_000,
  expires_at: 4_000_000_000_000,
};

const queries: Query[] = [];
const query = async (sql: string, args: unknown[] = []) => {
  queries.push({ sql, args });
  return { rows: [ROW], rowCount: 1 };
};
const pool = { query, connect: async () => ({ query, release: () => {} }) };

const globals = globalThis as Record<string, unknown>;
const saved = {
  flag: process.env.NEXT_PUBLIC_FEATURE_SOURCE_DRAFTS,
  databaseUrl: process.env.DATABASE_URL,
  pool: globals.__mimirDbPool,
  ready: globals.__mimirDbReady,
};

function restoreEnv(name: string, value: string | undefined) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

process.env.DATABASE_URL = "postgres://fake/mimir";
globals.__mimirDbPool = pool;
globals.__mimirDbReady = Promise.resolve(pool);

beforeEach(() => {
  queries.length = 0;
  process.env.NEXT_PUBLIC_FEATURE_SOURCE_DRAFTS = "1";
});

after(() => {
  restoreEnv("NEXT_PUBLIC_FEATURE_SOURCE_DRAFTS", saved.flag);
  restoreEnv("DATABASE_URL", saved.databaseUrl);
  globals.__mimirDbPool = saved.pool;
  globals.__mimirDbReady = saved.ready;
});

function callRoute(search: string) {
  return GET(new Request(`http://localhost/api/challenge-opportunities${search}`));
}

function opportunityQueries() {
  return queries.filter((q) => /FROM challenge_opportunities/.test(q.sql));
}

function lastLimitArg() {
  const selects = opportunityQueries();
  assert.equal(selects.length, 1);
  return selects[0].args.at(-1);
}

for (const value of ["8", "1", "100"]) {
  test(`limit=${value} is passed to the read index`, async () => {
    const res = await callRoute(`?limit=${value}`);
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { count: number }).count, 1);
    assert.equal(lastLimitArg(), Number(value));
  });
}

for (const search of ["", "?limit="]) {
  test(`${search || "no limit"} keeps the default of 6`, async () => {
    const res = await callRoute(search);
    assert.equal(res.status, 200);
    assert.equal(lastLimitArg(), 6);
  });
}

const INVALID = [
  "0",
  "-3",
  "101",
  "99999",
  "1".repeat(30),
  "5abc",
  "1.5",
  "08",
  "+8",
  "8.0",
  "1e1",
  "0x8",
  " 8 ",
  "   ",
];

for (const value of INVALID) {
  test(`limit=${JSON.stringify(value)} is rejected before any query`, async () => {
    const res = await callRoute(`?limit=${encodeURIComponent(value)}`);
    assert.equal(res.status, 400);
    const { error } = (await res.json()) as { error: Record<string, unknown> };
    assert.equal(error.code, "invalid_request");
    assert.equal(error.field, "limit");
    assert.equal(error.message, "limit must be between 1 and 100");
    assert.equal(queries.length, 0);
  });
}

test("the disabled feature still answers 404 before validating limit", async () => {
  delete process.env.NEXT_PUBLIC_FEATURE_SOURCE_DRAFTS;
  const res = await callRoute("?limit=0");
  assert.equal(res.status, 404);
  const { error } = (await res.json()) as { error: Record<string, unknown> };
  assert.equal(error.code, "not_found");
  assert.equal(queries.length, 0);
});
