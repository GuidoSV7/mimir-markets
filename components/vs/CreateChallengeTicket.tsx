"use client";

import { Activity } from "lucide-react";
import { createHash } from "crypto";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useMemo, useRef, useState } from "react";
import { formatDeadline } from "@/lib/constants";
import {
  buildChallengeRefreshAnnouncement,
  resolveSurvivingChallengeAction,
  restoreFocusToChallengeAction,
  type ChallengeActionId,
  type ChallengeResultState,
} from "@/lib/challenge-refresh-focus";
import { evaluateMarketExpiry } from "@/lib/market-expiry";
import {
  CREATE_TICKET_BODY_CLASS,
  CREATE_TICKET_META_GRID_CLASS,
  CREATE_TICKET_SHELL_CLASS,
  CREATE_TICKET_WATERMARK_CLASS,
} from "@/lib/createFormResponsive";
import { parseMirrorPrefill } from "@/lib/mirror-prefill";

export type ChallengeSide = "yes" | "no";

/**
 * Deterministic 16-hex-char revision digest binding the challenge ticket review
 * to the connected account, stake amount, and claim statement. Any change to
 * those fields produces a different digest and invalidates a prior review.
 */
export function computeChallengeTicketRevision(input: {
  account: string | null | undefined;
  stakeAmount: number;
  claim: string;
}): string {
  const stakeKey = Number.isFinite(input.stakeAmount)
    ? input.stakeAmount.toFixed(2)
    : "invalid";
  const payload = JSON.stringify({
    account: input.account ?? null,
    amount: stakeKey,
    claim: input.claim.trim(),
  });
  return createHash("sha256").update(payload).digest("hex").slice(0, 16);
}


function truncate(s: string, max: number) {
  const t = s.trim();
  if (t.length > max) return t;
  return `${t.slice(0, max - 1)}…`;
}

/**
 * Only https URLs may be rendered as links. Anything else (javascript:, data:,
 * http:, malformed) stays visible as plain text with an accessible note.
 */
function isSafeSourceUrl(raw: string): boolean {
  try {
    const u = new URL(raw.trim());
    return u.protocol === "https:" && u.username === "" && u.password === "";
  } catch {
    return false;
  }
}

/**
 * Vista compacta: primeros 6 y últimos 4 caracteres (p. ej. GAIRCE...CF6M).
 *
 * The EVM version prefixed a `0x` when the value did not already have one, which
 * on Stellar produced `0xGAIRCE…` — a string that is not an address, cannot be
 * pasted, and looks like a rendering bug. A strkey carries its own type prefix
 * (`G` for an account, `C` for a contract), so it is shown verbatim.
 */
function formatWalletForTicket(address: string | null | undefined): string {
  if (!address || typeof address !== "string") {
    return "—";
  }
  const a = address.trim();
  if (a.length < 12) {
    return a;
  }
  return `${a.slice(0, 6)}...${a.slice(-4)}`;
}

export type CreateChallengeTicketProps = {
  draftId: string;
  marketTypeLabel: string;
  oddsModeLabel: string;
  formatLabel: string;
  visibilityLabel: string;
  /** Texto mostrado como vista previa de settlement (regla actual o plantilla guía). */
  settlementPreview: string;
  stakeAmount: number;
  /**
   * Unix seconds chosen in the create form. This is a local draft estimate: the
   * ledger timestamp is only fixed once the claim is created, so the ticket must
   * never present it as confirmed eligibility.
   */
  deadlineUnix?: number | null;
  /** Dirección conectada para la línea AUTH_SIG; si no hay, se muestra un marcador. */
  walletAddress?: string | null;
  /** Monto máximo permitido por mercado (suscripción). Usado para clamp. */
  maxAmount?: number;
  /** Query string de la URL actual (p. ej. `window.location.search`). */
  searchParams?: string;
  /** True when the connected account has changed since the last signed intent.
   *  The ticket shows a review banner and hides the SIGNED watermark; the
   *  parent is responsible for gating submission until re-authorization. */
  accountChanged?: boolean;
  /** Challenge result state relevant to screen-reader announcements.
   *  Only `"submitted"` and `"confirmed"` states are announced; `"idle"`
   *  (default) stays silent across routine refreshes. */
  challengeResultState?: ChallengeResultState;
  /** Optional transaction hash or revision subject for deduplicating
   *  submitted/confirmed announcements across refreshes. */
  resultTxHash?: string | null;
  /** Optional surviving refresh action rendered once a challenge is submitted
   *  or confirmed so keyboard focus transfers cleanly from the review button. */
  onRefreshResult?: () => void;
};

/**
 * Ticket lateral en vivo para el flujo de creación de VS (resumen y compromiso).
 */
export default function CreateChallengeTicket({
  draftId,
  marketTypeLabel,
  oddsModeLabel,
  formatLabel,
  visibilityLabel,
  settlementPreview,
  stakeAmount,
  deadlineUnix,
  walletAddress,
  maxAmount,
  searchParams,
  accountChanged = false,
  challengeResultState = "idle",
  resultTxHash = null,
  onRefreshResult,
}: CreateChallengeTicketProps) {
  const t = useTranslations("create");
  const locale = useLocale();

  /**
   * Format the draft deadline only after mount: locale/timezone formatting on
   * the server would not match the viewer's clock.
   */
  const [deadlineLabel, setDeadlineLabel] = useState("");
  useEffect(() => {
    if (
      typeof deadlineUnix !== "number" ||
      !Number.isFinite(deadlineUnix) ||
      deadlineUnix <= 0
    ) {
      setDeadlineLabel("");
      return;
    }
    setDeadlineLabel(
      formatDeadline(deadlineUnix, locale.startsWith("es") ? "es" : "en"),
    );
  }, [deadlineUnix, locale]);

  // A draft has no ledger observation: the deadline is an estimate until the
  // claim is created and its on-chain timestamp is read back.
  const deadlineExpiry = useMemo(
    () =>
      evaluateMarketExpiry({
        deadlineUnix: deadlineUnix ?? null,
        nowMs: Date.now(),
        observation: {
          source: "local_draft",
          receivedAtMs: Date.now(),
          serverNowMs: null,
          freshness: null,
        },
      }),
    [deadlineUnix],
  );

  // Resolve search params from prop or, in the browser, from the URL.
  const [resolvedSearch, setResolvedSearch] = useState<string | undefined>(
    searchParams,
  );
  useEffect(() => {
    if (searchParams !== undefined) {
      setResolvedSearch(searchParams);
      return;
    }
    if (typeof window !== "undefined") {
      setResolvedSearch(window.location.search);
    }
  }, [searchParams]);

  const prefill = useMemo(() => {
    if (!resolvedSearch) return null;
    try {
      const params = new URLSearchParams(
        resolvedSearch.startsWith("?")
          ? resolvedSearch.slice(1)
          : resolvedSearch,
      );
      return parseMirrorPrefill(
        { side: params.get("side"), amount: params.get("amount") },
        maxAmount,
      );
    } catch {
      return null;
    }
  }, [resolvedSearch, maxAmount]);

  const effectiveStake = prefill?.amount ?? stakeAmount;
  const stakeStr = Number.isFinite(effectiveStake)
    ? effectiveStake.toFixed(2)
    : "—";
  const reviewRevision = useMemo(
    () =>
      computeChallengeTicketRevision({
        account: walletAddress,
        stakeAmount: effectiveStake,
        claim: settlementPreview,
      }),
    [walletAddress, effectiveStake, settlementPreview],
  );
  const [reviewedRevision, setReviewedRevision] = useState<string | null>(null);
  const reviewValid = reviewedRevision === reviewRevision;
  const body = truncate(settlementPreview.trim(), 240);
  const authDisplay = formatWalletForTicket(walletAddress);
  const showQuoted = body.length > 0;

  // Screen-reader announcement: only "submitted" or "confirmed" states emit text.
  const resultAnnouncement = useMemo(
    () =>
      buildChallengeRefreshAnnouncement({
        state: challengeResultState,
        dedupeSubject: resultTxHash ?? draftId,
        stakeAmount: Number.isFinite(effectiveStake) ? effectiveStake : null,
        lastAnnouncedKey: null,
      }).announcement,
    [challengeResultState, resultTxHash, draftId, effectiveStake],
  );

  // Keyboard focus preservation across challenge result refreshes.
  const ticketContainerRef = useRef<HTMLDivElement | null>(null);
  const lastFocusedActionRef = useRef<ChallengeActionId | null>(null);
  const showRefreshAction =
    challengeResultState !== "idle" && typeof onRefreshResult === "function";
  const showConfirmReviewAction = !showRefreshAction;

  useEffect(() => {
    if (!lastFocusedActionRef.current) {
      return;
    }
    const survivingActions: ChallengeActionId[] = [];
    if (showConfirmReviewAction) {
      survivingActions.push("confirm-review");
    }
    if (showRefreshAction) {
      survivingActions.push("refresh-result");
    }
    const target = resolveSurvivingChallengeAction(
      lastFocusedActionRef.current,
      survivingActions,
    );
    if (target) {
      restoreFocusToChallengeAction(ticketContainerRef.current, target);
      lastFocusedActionRef.current = target;
    } else {
      lastFocusedActionRef.current = null;
    }
  }, [challengeResultState, showConfirmReviewAction, showRefreshAction]);

  return (
    <div
      ref={ticketContainerRef}
      className={CREATE_TICKET_SHELL_CLASS}
      onBlur={(event) => {
        if (
          ticketContainerRef.current &&
          !ticketContainerRef.current.contains(event.relatedTarget as Node | null)
        ) {
          lastFocusedActionRef.current = null;
        }
      }}
    >
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-testid="challenge-result-live-region"
        className={
          resultAnnouncement
            ? "border-b border-pv-emerald/30 bg-pv-emerald/10 px-4 py-2 text-xs text-pv-text"
            : "sr-only"
        }
      >
        {resultAnnouncement ? resultAnnouncement.message : ""}
      </div>
      {accountChanged ? (
        <div
          role="status"
          aria-live="polite"
          className="border-b border-pv-amber/40 bg-pv-amber/10 px-4 py-2 text-xs text-pv-text"
        >
          Account changed — review and re-authorize before submitting.
        </div>
      ) : null}
      {/* Watermark — transitions from UNSIGNED to SIGNED based on wallet */}
      <div className="absolute inset-0 flex items-center justify-center pointer-events-none select-none overflow-hidden">
        <span className={CREATE_TICKET_WATERMARK_CLASS}>
          {accountChanged ? "UNSIGNED" : walletAddress ? "SIGNED" : "UNSIGNED"}
        </span>
      </div>
      <div
        className="absolute left-0 top-0 h-1 w-full bg-pv-emerald"
        aria-hidden
      />
      <div className={CREATE_TICKET_BODY_CLASS}>
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="font-display text-lg font-bold tracking-tighter text-pv-text sm:text-xl">
              {t("challengeTicketTitle")}
            </h2>
            <p className="mt-1 font-mono text-[10px] tracking-[0.12em] text-pv-muted/60">
              <span className="text-pv-muted/40">{t("ticketIdLabel")}</span>{" "}
              <span className="uppercase">{draftId}</span>
            </p>
          </div>
          <Activity
            className="size-6 shrink-0 animate-pulse text-pv-emerald"
            strokeWidth={2}
            aria-hidden
          />
        </div>

        <div className="space-y-6">
          <div className={CREATE_TICKET_META_GRID_CLASS}>
            <div>
              <div className="mb-1 block text-[10px] font-bold uppercase tracking-[0.14em] text-pv-muted">
                {t("marketType")}
              </div>
              <span className="break-words text-sm font-semibold text-pv-text">
                {marketTypeLabel}
              </span>
            </div>
            <div>
              <div className="mb-1 block text-[10px] font-bold uppercase tracking-[0.14em] text-pv-muted">
                {t("oddsMode")}
              </div>
              <span className="text-sm font-semibold text-pv-text">
                {oddsModeLabel}
              </span>
            </div>
            <div>
              <div className="mb-1 block text-[10px] font-bold uppercase tracking-[0.14em] text-pv-muted">
                {t("format")}
              </div>
              <span className="text-sm font-semibold text-pv-text">
                {formatLabel}
              </span>
            </div>
            <div>
              <div className="mb-1 block text-[10px] font-bold uppercase tracking-[0.14em] text-pv-muted">
                {t("visibility")}
              </div>
              <span className="text-sm font-semibold text-pv-emerald">
                {visibilityLabel}
              </span>
            </div>
            {deadlineLabel ? (
              <div>
                <div className="mb-1 block text-[10px] font-bold uppercase tracking-[0.14em] text-pv-muted">
                  {t("ticketDeadline")}
                </div>
                <span className="break-words text-sm font-semibold text-pv-text">
                  {deadlineLabel}
                </span>
              </div>
            ) : null}
            {prefill?.side ? (
              <div>
                <div className="mb-1 block text-[10px] font-bold uppercase tracking-[0.14em] text-pv-muted">
                  {t("ticketSideLabel")}
                </div>
                <span className="text-sm font-semibold uppercase text-pv-emerald">
                  {prefill.side}
                </span>
              </div>
            ) : null}
          </div>

          {deadlineExpiry.estimateStale && deadlineLabel ? (
            <p
              role="status"
              className="text-[11px] leading-relaxed text-pv-gold"
            >
              {t("ticketDeadlineStale")}
            </p>
          ) : null}

          <div className="space-y-2 border-t border-pv-ink/[0.08] pt-6">
            <div className="text-[10px] font-bold uppercase tracking-[0.14em] text-pv-muted">
              {t("settlementRule")}
            </div>
            <p className="text-xs italic break-words leading-relaxed text-pv-text/85">
              {showQuoted ? (
                <>
                  <span className="text-pv-muted/70" aria-hidden>
                    &ldquo;
                  </span>
                  {body}
                  <span className="text-pv-muted/70" aria-hidden>
                    &rdquo;
                  </span>
                </>
              ) : (
                t("ticketSettlementFallback")
              )}
            </p>
          </div>
        </div>

        <div className="space-y-4 border-t border-dashed border-pv-ink/[0.08] pt-6">
          <div className="flex items-end justify-between gap-2">
            <span className="text-xs font-bold uppercase tracking-[0.12em] text-pv-muted">
              {t("ticketYourCommitment")}
            </span>
            <span className="font-display text-2xl font-bold tabular-nums text-pv-emerald">
              {stakeStr} USDC
            </span>
          </div>
          <div className="space-y-2 rounded-md border border-pv-ink/[0.08] p-3">
            <div className="text-[10px] font-bold uppercase tracking-[0.14em] text-pv-muted">
              Review
            </div>
            <p className="font-mono text-xs text-pv-text">
              Stake: {stakeStr} USDC
            </p>
            <p className="font-mono text-xs text-pv-text break-words">
              Claim: {body || "—"}
            </p>
            <p className="font-mono text-xs text-pv-text">Network: Stellar</p>
            {showConfirmReviewAction ? (
              <button
                type="button"
                data-challenge-action="confirm-review"
                onFocus={() => {
                  lastFocusedActionRef.current = "confirm-review";
                }}
                onClick={() => setReviewedRevision(reviewRevision)}
                className="font-mono text-[10px] uppercase tracking-[0.12em] text-pv-emerald"
              >
                Confirm review
              </button>
            ) : null}
            {showRefreshAction ? (
              <button
                type="button"
                data-challenge-action="refresh-result"
                onFocus={() => {
                  lastFocusedActionRef.current = "refresh-result";
                }}
                onClick={onRefreshResult}
                className="font-mono text-[10px] uppercase tracking-[0.12em] text-pv-emerald"
              >
                Refresh result
              </button>
            ) : null}
            {reviewedRevision !== null && !reviewValid ? (
              <p className="text-[10px] text-pv-muted">
                Review invalidated: account, amount or claim changed.
              </p>
            ) : null}
            {reviewValid ? (
              <p className="text-[10px] text-pv-emerald">Review confirmed.</p>
            ) : null}
          </div>
        </div>
      </div>

      <div className="flex items-center justify-between gap-3 border-t border-pv-border/30 bg-pv-surface2/60 px-4 py-3">
        <div className="flex min-w-0 shrink gap-px" aria-hidden>
          {[1, 2, 2, 3, 2, 1, 2, 1, 2, 1].map((w, i) => (
            <div
              key={i}
              className="h-6 bg-pv-text/[0.18]"
              style={{ width: `${w * 5}px` }}
            />
          ))}
        </div>
        <span className="shrink-0 font-mono text-[10px] text-pv-muted/85">
          {t("ticketAuthSig")}: {authDisplay}
        </span>
      </div>
      <div className="h-1 w-full bg-pv-emerald" aria-hidden />
    </div>
  );
}
