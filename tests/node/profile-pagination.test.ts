import assert from "node:assert/strict";
import Module from "node:module";
import { describe, it } from "node:test";

// Stub Next.js "server-only" before loading lib/server/profile (same pattern as
// profile-ownership.test.ts).
const moduleLoader = Module as unknown as {
  _load: (request: string, parent: { filename?: string } | null, isMain: boolean) => unknown;
};
const originalLoad = moduleLoader._load;
moduleLoader._load = function stubLoad(request, parent, isMain) {
  if (request === "server-only") return {};
  return originalLoad.call(this, request, parent, isMain);
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { paginateByCursor, PROFILE_PAGE_SIZE } = require("../../lib/server/profile") as {
  paginateByCursor: typeof import("../../lib/server/profile").paginateByCursor;
  PROFILE_PAGE_SIZE: typeof import("../../lib/server/profile").PROFILE_PAGE_SIZE;
};
moduleLoader._load = originalLoad;

interface Row {
  claimId: number;
}

const rows: Row[] = Array.from({ length: 45 }, (_, i) => ({ claimId: 45 - i }));
const key = (row: Row) => row.claimId;

describe("paginateByCursor", () => {
  it("returns the first page when no cursor is given", () => {
    const page = paginateByCursor(rows, null, PROFILE_PAGE_SIZE, key);
    assert.equal(page.items.length, 20);
    assert.equal(page.items[0].claimId, 45);
    assert.equal(page.items[19].claimId, 26);
    assert.equal(page.nextCursor, "26");
  });

  it("slices stably from the cursor", () => {
    const page = paginateByCursor(rows, "26", PROFILE_PAGE_SIZE, key);
    assert.equal(page.items.length, 20);
    assert.equal(page.items[0].claimId, 25);
    assert.equal(page.items[19].claimId, 6);
    assert.equal(page.nextCursor, "6");
  });

  it("returns a shorter last page with no next cursor", () => {
    const page = paginateByCursor(rows, "6", PROFILE_PAGE_SIZE, key);
    assert.equal(page.items.length, 5);
    assert.equal(page.items[4].claimId, 1);
    assert.equal(page.nextCursor, null);
  });

  it("returns an empty page past the end", () => {
    const page = paginateByCursor(rows, "1", PROFILE_PAGE_SIZE, key);
    assert.deepEqual(page.items, []);
    assert.equal(page.nextCursor, null);
  });

  it("falls back to the first page on a malformed cursor", () => {
    const page = paginateByCursor(rows, "not-a-number", PROFILE_PAGE_SIZE, key);
    assert.equal(page.items[0].claimId, 45);
    assert.equal(page.nextCursor, "26");
  });

  it("produces the same slice for the same cursor", () => {
    const a = paginateByCursor(rows, "26", PROFILE_PAGE_SIZE, key);
    const b = paginateByCursor(
      [...rows, ...rows.map((row) => ({ claimId: row.claimId - 100 }))],
      "26",
      PROFILE_PAGE_SIZE,
      key,
    );
    assert.deepEqual(a.items, b.items);
    assert.equal(a.nextCursor, b.nextCursor);
  });
});
