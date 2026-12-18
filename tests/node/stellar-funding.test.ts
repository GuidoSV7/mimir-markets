import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

import { Account, Keypair, type Horizon } from "@stellar/stellar-sdk";

import {
  buyUsdc,
  ensureAccount,
  ensureTrustline,
  provisionAccount,
  quoteXlmCost,
  readAccount,
  setFundingClient,
  type FundingClient,
} from "../../scripts/lib/stellar-funding";
import { FRIENDBOT_URL, USDC_CODE, USDC_ISSUER } from "../../scripts/lib/stellar-env";

// Exercises the testnet funding helpers against a fake Horizon/Friendbot behind
// the module's FundingClient seam. No network access is performed.

type Balance = { asset_type: string; balance: string; asset_code?: string; asset_issuer?: string };

class FakeHorizon implements FundingClient {
  accounts = new Map<string, Balance[]>();
  submitted: unknown[] = [];
  fetched: string[] = [];
  friendbotStatus = 200;
  paths: Array<{ source_amount: string }> = [{ source_amount: "2.0000000" }];

  async loadAccount(publicKey: string): Promise<Horizon.AccountResponse> {
    const balances = this.accounts.get(publicKey);
    if (!balances) throw Object.assign(new Error("Not Found"), { response: { status: 404 } });
    return Object.assign(new Account(publicKey, "100"), { balances }) as unknown as Horizon.AccountResponse;
  }

  async submitTransaction(transaction: unknown): Promise<{ hash: string }> {
    this.submitted.push(transaction);
    return { hash: `hash-${this.submitted.length}` };
  }

  async fetch(input: string | URL): Promise<Response> {
    const url = String(input);
    this.fetched.push(url);
    if (url.startsWith(FRIENDBOT_URL)) {
      if (this.friendbotStatus !== 200) return new Response("friendbot down", { status: this.friendbotStatus });
      const addr = new URL(url).searchParams.get("addr") ?? "";
      this.accounts.set(addr, [{ asset_type: "native", balance: "10000.0000000" }]);
      return Response.json({ hash: "friendbot" });
    }
    if (url.includes("/paths/strict-receive")) return Response.json({ _embedded: { records: this.paths } });
    return new Response("unexpected", { status: 500 });
  }
}

const usdcLine = (balance: string): Balance => ({
  asset_type: "credit_alphanum4",
  asset_code: USDC_CODE,
  asset_issuer: USDC_ISSUER,
  balance,
});

let horizon: FakeHorizon;
const keypair = Keypair.random();
const publicKey = keypair.publicKey();

beforeEach(() => {
  horizon = new FakeHorizon();
  setFundingClient(horizon);
});

afterEach(() => setFundingClient());

describe("readAccount", () => {
  it("reads XLM and the USDC trustline balance", async () => {
    horizon.accounts.set(publicKey, [{ asset_type: "native", balance: "12.5" }, usdcLine("3.25")]);
    assert.deepEqual(await readAccount(publicKey), { exists: true, xlm: 12.5, usdc: 3.25 });
  });

  it("reports a missing account instead of throwing", async () => {
    assert.deepEqual(await readAccount(publicKey), { exists: false, xlm: 0, usdc: null });
  });

  it("ignores a USDC line from a different issuer", async () => {
    horizon.accounts.set(publicKey, [
      { asset_type: "native", balance: "1" },
      { ...usdcLine("9"), asset_issuer: Keypair.random().publicKey() },
    ]);
    assert.equal((await readAccount(publicKey)).usdc, null);
  });
});

describe("ensureAccount", () => {
  it("does not call Friendbot for an existing account", async () => {
    horizon.accounts.set(publicKey, [{ asset_type: "native", balance: "1" }]);
    assert.equal(await ensureAccount(publicKey), "already-exists");
    assert.equal(horizon.fetched.length, 0);
  });

  it("creates a missing account through Friendbot", async () => {
    assert.equal(await ensureAccount(publicKey), "created");
    assert.ok(horizon.fetched[0].startsWith(FRIENDBOT_URL));
    assert.equal((await readAccount(publicKey)).exists, true);
  });

  it("propagates Friendbot failures", async () => {
    horizon.friendbotStatus = 500;
    await assert.rejects(ensureAccount(publicKey), /friendbot 500/);
  });
});

describe("ensureTrustline", () => {
  it("refuses an account that does not exist", async () => {
    await assert.rejects(ensureTrustline(keypair), /does not exist/);
  });

  it("is a no-op when the trustline is present", async () => {
    horizon.accounts.set(publicKey, [{ asset_type: "native", balance: "1" }, usdcLine("0")]);
    assert.equal(await ensureTrustline(keypair), "already-present");
    assert.equal(horizon.submitted.length, 0);
  });

  it("submits one signed changeTrust when missing", async () => {
    horizon.accounts.set(publicKey, [{ asset_type: "native", balance: "1" }]);
    assert.equal(await ensureTrustline(keypair), "created");
    assert.equal(horizon.submitted.length, 1);
  });
});

describe("quoteXlmCost and buyUsdc", () => {
  it("returns the best path's source amount", async () => {
    assert.equal(await quoteXlmCost("1.0000000"), "2.0000000");
    assert.match(horizon.fetched[0], /destination_asset_issuer=/);
  });

  it("fails when the SDEX has no path", async () => {
    horizon.paths = [];
    await assert.rejects(quoteXlmCost("1.0000000"), /no XLM→USDC path/);
  });

  it("submits a path payment and reports the quoted spend", async () => {
    horizon.accounts.set(publicKey, [{ asset_type: "native", balance: "100" }, usdcLine("0")]);
    assert.deepEqual(await buyUsdc(keypair, "1.0000000"), { hash: "hash-1", spentXlm: "2.0000000" });
  });
});

describe("provisionAccount", () => {
  it("creates, trusts and tops up a fresh account", async () => {
    const result = await provisionAccount({ label: "t", keypair, targetUsdc: 5, log: () => {} });
    assert.deepEqual(result, { funded: true, trustlineAdded: true, boughtUsdc: 5 });
    assert.equal(horizon.submitted.length, 2);
  });

  it("leaves an account above the top-up threshold alone", async () => {
    horizon.accounts.set(publicKey, [{ asset_type: "native", balance: "100" }, usdcLine("4")]);
    const result = await provisionAccount({ label: "t", keypair, targetUsdc: 5, log: () => {} });
    assert.deepEqual(result, { funded: false, trustlineAdded: false, boughtUsdc: 0 });
    assert.equal(horizon.submitted.length, 0);
  });
});
