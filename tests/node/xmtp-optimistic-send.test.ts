import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  decodedMessageMatchesPending,
  mergeThreadDisplayRows,
  normalizeXmtpMessageId,
  type OptimisticPendingMessage,
  type ThreadDisplayRow,
} from "../../lib/xmtp/optimistic-send";

type Decoded = Parameters<typeof decodedMessageMatchesPending>[0];

const ME = "inbox-me";

// Structural stand-in for the SDK's DecodedMessage: only the fields read here.
function decoded(id: unknown, text: string, sentAtMs: number, senderInboxId = ME): Decoded {
  return { id, content: text, senderInboxId, sentAt: new Date(sentAtMs) } as unknown as Decoded;
}

function pending(
  clientTempId: string,
  text: string,
  sentAtMs: number,
  serverMessageId?: string,
): OptimisticPendingMessage {
  return { clientTempId, text, sentAt: new Date(sentAtMs), serverMessageId, status: "accepted" };
}

const rowKey = (r: ThreadDisplayRow) =>
  r.kind === "decoded" ? `d:${String(r.message.id)}` : `p:${r.pending.clientTempId}`;

describe("normalizeXmtpMessageId", () => {
  it("normalizes strings, bigints, numbers and nullish ids", () => {
    assert.equal(normalizeXmtpMessageId("abc"), "abc");
    assert.equal(normalizeXmtpMessageId(42n), "42");
    assert.equal(normalizeXmtpMessageId(42), "42");
    assert.equal(normalizeXmtpMessageId(null), "");
    assert.equal(normalizeXmtpMessageId(undefined), "");
  });
});

describe("decodedMessageMatchesPending", () => {
  const p = pending("tmp-1", "hello there", 1_000, "42");

  it("never matches a pending message without a server id", () => {
    assert.equal(decodedMessageMatchesPending(decoded("42", "hello there", 1_000), pending("t", "hello there", 1_000)), false);
  });

  it("matches by normalized id across string and bigint", () => {
    assert.equal(decodedMessageMatchesPending(decoded(42n, "other", 99_999, "inbox-x"), p), true);
  });

  it("falls back to own message, same text, within five minutes", () => {
    assert.equal(decodedMessageMatchesPending(decoded("n1", " hello there ", 60_000), p, { myInboxId: ME }), true);
  });

  it("does not fall back for another sender, other text, or outside the window", () => {
    assert.equal(decodedMessageMatchesPending(decoded("n1", "hello there", 1_500, "inbox-x"), p, { myInboxId: ME }), false);
    assert.equal(decodedMessageMatchesPending(decoded("n1", "different", 1_500), p, { myInboxId: ME }), false);
    assert.equal(decodedMessageMatchesPending(decoded("n1", "hello there", 400_000), p, { myInboxId: ME }), false);
    assert.equal(decodedMessageMatchesPending(decoded("n1", "hello there", 1_500), p), false);
  });
});

describe("mergeThreadDisplayRows", () => {
  it("hides a pending row once the network copy arrives", () => {
    const rows = mergeThreadDisplayRows([decoded("n1", "a", 1_000), decoded("42", "b", 2_000)], [pending("p1", "b", 2_000, "42")]);
    assert.deepEqual(rows.map(rowKey), ["d:n1", "d:42"]);
  });

  it("keeps unconfirmed pending rows and sorts everything by sentAt", () => {
    const rows = mergeThreadDisplayRows(
      [decoded("n1", "a", 1_000), decoded("n2", "c", 3_000)],
      [pending("p1", "b", 2_000, "99"), pending("p2", "sending", 4_000)],
    );
    assert.deepEqual(rows.map(rowKey), ["d:n1", "p:p1", "d:n2", "p:p2"]);
  });

  it("uses the inbox fallback when the stream assigns another id", () => {
    const rows = mergeThreadDisplayRows([decoded("stream-7", "hi", 1_200)], [pending("p1", "hi", 1_000, "42")], { myInboxId: ME });
    assert.deepEqual(rows.map(rowKey), ["d:stream-7"]);
  });

  it("returns network rows unchanged when nothing is pending", () => {
    const rows = mergeThreadDisplayRows([decoded("n1", "a", 1_000), decoded("n2", "b", 2_000)], []);
    assert.deepEqual(rows.map(rowKey), ["d:n1", "d:n2"]);
  });
});
