"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { DecodedMessage, Dm } from "@xmtp/browser-sdk";
import type { XmtpClientInstance } from "@/lib/xmtp/types";
import {
  classifyXmtpThreadError,
  ensureVsDmThread,
  loadThreadMessages,
  type XmtpThreadErrorKind,
} from "@/lib/xmtp/chat-thread";
import {
  classifyXmtpFailureKind,
  nextXmtpFailure,
  type XmtpFailure,
} from "@/lib/xmtp/failure-state";
import {
  loadReadState,
  markThreadRead,
  saveReadState,
  type ReadStateMap,
} from "@/lib/xmtp/read-state";

const VISIBILITY_REFRESH_MIN_MS = 4000;

export type VsXmtpThreadPhase = "idle" | "loading" | "ready" | "error";

export type VsXmtpThreadError = {
  kind: XmtpThreadErrorKind;
  /** Technical message (logs / support); the UI should map `kind` to i18n. */
  technical: string;
};

export type UseVsXmtpThreadOptions = {
  /** Wallet + eligible VS + known peer; does not require XMTP to be ready. */
  threadEligible: boolean;
  /** Client ready (only when `xmtpStatus === "ready"`). */
  client: XmtpClientInstance | null;
  peerAddress: string;
};

export type UseVsXmtpThreadResult = {
  phase: VsXmtpThreadPhase;
  dm: Dm | null;
  messages: DecodedMessage[];
  threadError: VsXmtpThreadError | null;
  /** The same open failure, already classified for copy and retry. */
  threadFailure: XmtpFailure | null;
  /**
   * Stream failure with the thread already open. Does not destroy the thread: already
   * loaded messages remain visible, but they may be stale until the conversation
   * is reopened. Previously this only reached `console.warn` and the panel
   * kept showing a frozen thread without any notice.
   */
  streamFailure: XmtpFailure | null;
  isRefreshing: boolean;
  /** Synchronizes the global list + thread and reloads messages. */
  refreshThread: () => Promise<void>;
  /** Restarts thread opening (e.g. after an error). */
  retryOpenThread: () => void;
  clearThreadError: () => void;
};

/**
 * VS 1v1 DM lifecycle: sync/consent (Step 6), live stream,
 * refresh on returning to the tab (throttled), and manual refresh.
 */
export function useVsXmtpThread({
  threadEligible,
  client,
  peerAddress,
}: UseVsXmtpThreadOptions): UseVsXmtpThreadResult {
  const isNonFatalSyncNotice = useCallback((message: string) => {
    // XMTP can surface sync telemetry as an "error" string even when successful.
    // Example: "[GroupError::Sync] synced 1 messages, 0 failed 1 succeeded ..."
    return (
      /^\[GroupError::Sync\]/.test(message) &&
      /\b0\s+failed\b/i.test(message) &&
      /\bsucceeded\b/i.test(message)
    );
  }, []);
  const [phase, setPhase] = useState<VsXmtpThreadPhase>("idle");
  const [dm, setDm] = useState<Dm | null>(null);
  const [messages, setMessages] = useState<DecodedMessage[]>([]);
  const [threadError, setThreadError] = useState<VsXmtpThreadError | null>(
    null
  );
  /**
   * The same open failure, already classified into the taxonomy the UI renders.
   * `threadError` is kept because the 1v1 demo mock decides with
   * kind === "peer_unreachable"`, and that legacy `kind` is not 1:1 with
   * `XmtpFailureKind` (e.g. `network` from `classifyXmtpThreadError` is split
   * into `network` or `timeout`).
   */
  const [threadFailure, setThreadFailure] = useState<XmtpFailure | null>(null);
  const [streamFailure, setStreamFailure] = useState<XmtpFailure | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  /** Increment to force the open effect to re-run after an error. */
  const [openRetryNonce, setOpenRetryNonce] = useState(0);

  const initGen = useRef(0);
  const dmRef = useRef<Dm | null>(null);
  const clientRef = useRef<XmtpClientInstance | null>(null);
  const peerRef = useRef(peerAddress);
  const lastVisibilityRefreshAt = useRef(0);
  const wasHiddenRef = useRef(false);
  const readStateRef = useRef<ReadStateMap | null>(null);

  /**
   * Marca el hilo como leído siempre que hay un hilo abierto y mensajes vistos.
   * La ayuda de estado pura debe degradar silenciosamente si `safeStorage`
   * falla (SSR, cuota, modo privado, etc.).
   */
  const persistThreadRead = useCallback((id: string) => {
    const current = readStateRef.current ?? loadReadState();
    const next = markThreadRead(current, id, Date.now());
    readStateRef.current = next;
    if (next !== current) {
      saveReadState(next);
    }
  }, []);

  const markCurrentThreadRead = useCallback(() => {
    const id = dmRef.current?.id;
    if (id) persistThreadRead(id);
  }, [persistThreadRead]);

  useEffect(() => {
    dmRef.current = dm;
  }, [dm]);

  useEffect(() => {
    clientRef.current = client;
  }, [client]);

  useEffect(() => {
    peerRef.current = peerAddress;
  }, [peerAddress]);

  const clearThreadError = useCallback(() => {
    setThreadError(null);
    setThreadFailure(null);
  }, []);

  /**
   * Records an open/refresh failure in the two forms the UI consumes: the
   * legacy taxonomy (`kind`, which the demo mock decides with) and the failure
   * taxonomy (copy + retry policy). We record them here, next to the error, so
   * the two cannot drift into different categories of the same failure.
   */
  const recordThreadError = useCallback(
    (kind: XmtpThreadErrorKind, technical: string, cause?: unknown) => {
      setThreadError({ kind, technical });
      setThreadFailure((prev) =>
        nextXmtpFailure(
          prev,
          classifyXmtpFailureKind(cause ?? technical),
          technical
        )
      );
    },
    []
  );

  const retryOpenThread = useCallback(() => {
    setThreadError(null);
    setThreadFailure(null);
    setStreamFailure(null);
    setPhase("idle");
    setDm(null);
    setMessages([]);
    setOpenRetryNonce((n) => n + 1);
  }, []);

  const refreshThread = useCallback(async () => {
    const c = clientRef.current;
    const d = dmRef.current;
    const peer = peerRef.current;
    if (!c || !d || !peer) return;

    setIsRefreshing(true);
    clearThreadError();
    try {
      const { ConsentState } = await import("@xmtp/browser-sdk");
      await c.conversations.syncAll([ConsentState.Allowed]);
      await d.sync();
      const next = await loadThreadMessages(d);
      setMessages(next);
      // A refresh that lands proves the transport is alive again, so the
      // "messages may be stale" notice from a dead stream no longer applies.
      setStreamFailure(null);
      // Viewing the thread counts as reading it.
      markCurrentThreadRead();
    } catch (e) {
      const { kind, message } = classifyXmtpThreadError(e);
      if (isNonFatalSyncNotice(message)) {
        return;
      }
      recordThreadError(kind, message, e);
    } finally {
      setIsRefreshing(false);
    }
  }, [clearThreadError, isNonFatalSyncNotice, markCurrentThreadRead, recordThreadError]);

  const throttledVisibilityRefresh = useCallback(() => {
    const now = Date.now();
    if (now - lastVisibilityRefreshAt.current < VISIBILITY_REFRESH_MIN_MS) {
      return;
    }
    lastVisibilityRefreshAt.current = now;
    void refreshThread();
  }, [refreshThread]);

  useEffect(() => {
    if (!threadEligible || !client) {
      initGen.current += 1;
      setPhase("idle");
      setDm(null);
      setMessages([]);
      clearThreadError();
      setStreamFailure(null);
      return;
    }

    const myGen = ++initGen.current;
    setPhase("loading");
    clearThreadError();
    setStreamFailure(null);

    let streamEnd: (() => Promise<unknown>) | null = null;
    let cancelled = false;

    (async () => {
      try {
        const { dm: opened, messages: initial } = await ensureVsDmThread(
          client,
          peerAddress,
          { timeoutMs: 20000 }
        );

        if (cancelled || myGen !== initGen.current) return;

        setDm(opened);
        setMessages(initial);
        setPhase("ready");
        // Opening a thread counts as reading it.
        persistThreadRead(opened.id);

        const stream = await opened.stream({
          onValue: (msg) => {
            if (myGen !== initGen.current) return;
            // A live value after a stream error is proof the stream recovered.
            setStreamFailure((prev) => (prev === null ? prev : null));
            setMessages((prev) => {
              if (prev.some((p) => p.id === msg.id)) return prev;
              return [...prev, msg].sort(
                (a, b) => a.sentAt.getTime() - b.sentAt.getTime()
              );
            });
            // A message viewed in the open thread counts as read.
            persistThreadRead(opened.id);
          },
          onError: (err) => {
            if (myGen !== initGen.current) return;
            // Non-destructive: the thread stays open and readable, but it is now
            // potentially stale and the UI must say so instead of going silent.
            setStreamFailure((prev) =>
              nextXmtpFailure(
                prev,
                "stream_lost",
                err instanceof Error ? err.message : String(err)
              )
            );
          },
        });
        streamEnd = () => stream.end();
      } catch (e) {
        if (cancelled || myGen !== initGen.current) return;
        const { kind, message } = classifyXmtpThreadError(e);
        if (isNonFatalSyncNotice(message)) {
          setPhase("idle");
          clearThreadError();
          return;
        }
        recordThreadError(kind, message, e);
        setPhase("error");
        setDm(null);
        setMessages([]);
        setStreamFailure(null);
      }
    })();

    return () => {
      cancelled = true;
      initGen.current += 1;
      void streamEnd?.();
      setDm(null);
      setMessages([]);
      setThreadFailure(null);
      setStreamFailure(null);
    };
  }, [threadEligible, client, peerAddress, openRetryNonce, clearThreadError, persistThreadRead, recordThreadError]);

  /**
   * Safety net: if the open flow gets stuck without throwing (SDK/worker edge cases),
   * fail fast into a recoverable error state instead of showing "Opening conversation…" forever.
   */
  useEffect(() => {
    if (!threadEligible) return;
    if (phase !== "loading") return;
    const myGen = initGen.current;
    const id = window.setTimeout(() => {
      // Only trip if we're still on the same init generation and still loading.
      if (initGen.current !== myGen) return;
      recordThreadError("network", "XMTP_OPEN_TIMEOUT");
      setPhase("error");
      setDm(null);
      setMessages([]);
      setStreamFailure(null);
    }, 25_000);
    return () => window.clearTimeout(id);
  }, [threadEligible, phase, recordThreadError]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    if (phase !== "ready" || !dm) return;

    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        wasHiddenRef.current = true;
        return;
      }
      if (
        document.visibilityState === "visible" &&
        wasHiddenRef.current
      ) {
        wasHiddenRef.current = false;
        throttledVisibilityRefresh();
      }
    };

    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [phase, dm, throttledVisibilityRefresh]);

  return {
    phase,
    dm,
    messages,
    threadError,
    threadFailure,
    streamFailure,
    isRefreshing,
    refreshThread,
    retryOpenThread,
    clearThreadError,
  };
}
