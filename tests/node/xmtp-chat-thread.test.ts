import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  classifyXmtpThreadError,
  getDecodedMessageText,
  peerIdentifierFromAddress,
  sortDecodedMessagesBySentAt,
  XMTP_THREAD_MESSAGE_LIMIT,
  XmtpPeerUnreachableError,
} from "../../lib/xmtp/chat-thread";

type Decoded = Parameters<typeof sortDecodedMessagesBySentAt>[0][number];

// Structural stand-ins for the SDK's DecodedMessage: only the fields read here.
function msg(id: string, sentAtMs: number, content?: unknown, fallback?: string): Decoded {
  return { id, sentAt: new Date(sentAtMs), content, fallback } as unknown as Decoded;
}

const ids = (list: Decoded[]) => list.map((m) => m.id);

describe("sortDecodedMessagesBySentAt", () => {
  it("sorts ascending by sentAt", () => {
    const out = sortDecodedMessagesBySentAt([msg("a", 300), msg("b", 100), msg("c", 200)]);
    assert.deepEqual(ids(out), ["b", "c", "a"]);
  });

  it("keeps input order for equal timestamps", () => {
    const out = sortDecodedMessagesBySentAt([msg("a", 100), msg("b", 100), msg("c", 100)]);
    assert.deepEqual(ids(out), ["a", "b", "c"]);
  });

  it("does not mutate the input array", () => {
    const input = [msg("a", 200), msg("b", 100)];
    const out = sortDecodedMessagesBySentAt(input);
    assert.deepEqual(ids(input), ["a", "b"]);
    assert.deepEqual(ids(out), ["b", "a"]);
  });

  it("handles an empty list", () => {
    assert.deepEqual(sortDecodedMessagesBySentAt([]), []);
  });
});

describe("getDecodedMessageText", () => {
  it("returns plain string content", () => {
    assert.equal(getDecodedMessageText(msg("a", 1, "hello")), "hello");
  });

  it("returns the text field of object content", () => {
    assert.equal(getDecodedMessageText(msg("a", 1, { text: "hi" })), "hi");
  });

  it("falls back to the trimmed fallback, then an ellipsis", () => {
    assert.equal(getDecodedMessageText(msg("a", 1, { attachment: "f" }, "  alt  ")), "alt");
    assert.equal(getDecodedMessageText(msg("a", 1)), "…");
  });
});

describe("peerIdentifierFromAddress", () => {
  it("is stable and lower-cases the address", () => {
    const addr = "GBMGZBFKUNOS7JWPRPF5IMZR27DCR6BEP6SQVFV2I354UPY35FZTIR2Y";
    const a = peerIdentifierFromAddress(addr);
    assert.deepEqual(a, peerIdentifierFromAddress(addr));
    assert.equal(a.identifier, addr.toLowerCase());
  });
});

describe("classifyXmtpThreadError", () => {
  it("classifies an unreachable peer", () => {
    assert.equal(classifyXmtpThreadError(new XmtpPeerUnreachableError()).kind, "peer_unreachable");
  });

  it("classifies rate limits and network failures", () => {
    assert.equal(classifyXmtpThreadError(new Error("429 Too Many Requests")).kind, "rate_limit");
    assert.equal(classifyXmtpThreadError(new Error("Failed to fetch")).kind, "network");
    assert.equal(classifyXmtpThreadError(new Error("XMTP_SYNC_ALL_TIMEOUT")).kind, "network");
  });

  it("falls back to unknown and keeps the message for non-Error values", () => {
    assert.deepEqual(classifyXmtpThreadError("boom"), { kind: "unknown", message: "boom" });
    assert.equal(classifyXmtpThreadError(null).kind, "unknown");
  });
});

it("XMTP_THREAD_MESSAGE_LIMIT is a positive bigint", () => {
  assert.equal(typeof XMTP_THREAD_MESSAGE_LIMIT, "bigint");
  assert.ok(XMTP_THREAD_MESSAGE_LIMIT > 0n);
});
