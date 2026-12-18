import assert from "node:assert/strict";
import Module from "node:module";
import { beforeEach, describe, it } from "node:test";

import type { BasketDefinition } from "../../lib/server/basket-directory";

// Stub the database, the agent directory and Next.js "server-only" for
// lib/server/basket-directory only, so these tests never touch Postgres.
const state = {
  agents: [] as Array<{ id: string; address: string; track: string }>,
  baskets: [] as Array<Record<string, unknown>>,
};
const stubs: Record<string, unknown> = {
  "server-only": {},
  "@/lib/db": {
    getAgentTradeRows: async () => [],
    listBaskets: async () => state.baskets,
  },
  "./agent-directory": { listDirectoryAgents: async () => state.agents },
};
const loader = Module as unknown as {
  _load: (request: string, parent: { filename?: string } | null, isMain: boolean) => unknown;
};
const originalLoad = loader._load;
loader._load = function stubLoad(request, parent, isMain) {
  const filename = (parent?.filename ?? "").replaceAll("\\", "/");
  if (filename.endsWith("/lib/server/basket-directory.ts") && Object.hasOwn(stubs, request)) {
    return stubs[request];
  }
  return originalLoad.call(this, request, parent, isMain);
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const directory = require("../../lib/server/basket-directory") as typeof import("../../lib/server/basket-directory");
loader._load = originalLoad;

const { BASKET_DEFINITIONS, allBasketDefinitions, buildBasketView, findAnyBasketDefinition, findBasketDefinition } =
  directory;

const FIXED_NOW = Date.UTC(2025, 0, 15, 12, 0, 0);
const agent = (id: string, address: string) => ({ id, address, track: "council" });

beforeEach(() => {
  state.agents = [];
  state.baskets = [];
});

describe("basket directory", () => {
  it("resolves curated basket members and reports no missing ids", async () => {
    state.agents = [agent("optimist", "GA"), agent("pessimist", "GB"), agent("contrarian", "GC"), agent("statistician", "GD")];
    const def = findBasketDefinition("council-core");
    assert.ok(def);
    const view = await buildBasketView(def, "all", FIXED_NOW);
    assert.deepEqual(view.members.map((m) => m.id), ["optimist", "pessimist", "contrarian", "statistician"]);
    assert.deepEqual(view.missing, []);
  });

  it("reports missing members without dropping the resolved ones", async () => {
    state.agents = [agent("optimist", "GA")];
    const def: BasketDefinition = {
      id: "test", name: "Test", emoji: "🧺", thesis: "",
      members: [{ agentId: "optimist", weightBps: 5_000 }, { agentId: "ghost", weightBps: 5_000 }],
    };
    const view = await buildBasketView(def, "all", FIXED_NOW);
    assert.deepEqual(view.members.map((m) => m.id), ["optimist"]);
    assert.deepEqual(view.missing, ["ghost"]);
  });

  it("returns curated definitions and null for unknown ids", () => {
    assert.equal(findBasketDefinition("council-core")?.id, "council-core");
    assert.equal(findBasketDefinition("not-a-basket"), null);
  });

  it("merges user baskets after curated ones", async () => {
    state.baskets = [{
      basketId: "user-1", name: "My Basket", thesis: "",
      membersJson: JSON.stringify([{ agentId: "optimist", weightBps: 10_000 }]),
      creatorWallet: "GCREATOR", subscriberCount: 3, createdAt: 123,
    }];
    const defs = await allBasketDefinitions();
    assert.equal(defs.length, BASKET_DEFINITIONS.length + 1);
    const user = defs.at(-1)!;
    assert.equal(user.id, "user-1");
    assert.equal(user.creatorWallet, "GCREATOR");
    assert.deepEqual(user.members, [{ agentId: "optimist", weightBps: 10_000 }]);
  });

  it("falls back to empty members for malformed members json", async () => {
    state.baskets = [{ basketId: "broken", name: "Broken", thesis: "", membersJson: "not json", creatorWallet: "GC" }];
    const broken = (await allBasketDefinitions()).find((d) => d.id === "broken");
    assert.deepEqual(broken?.members, []);
  });

  it("finds a user basket through findAnyBasketDefinition", async () => {
    state.baskets = [{ basketId: "user-2", name: "User Two", thesis: "", membersJson: "[]", creatorWallet: "GC" }];
    assert.equal((await findAnyBasketDefinition("user-2"))?.id, "user-2");
    assert.equal(await findAnyBasketDefinition("not-a-basket"), null);
  });
});
