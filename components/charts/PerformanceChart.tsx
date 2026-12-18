"use client";

/**
 * One line chart for both agent P&L and basket NAV. Missing performance samples
 * are explained rather than drawn as zero returns.
 *
 * The selected range is kept in normalized URL state: invalid or contradictory
 * time bounds are rejected, and valid ranges are restored across navigation
 * without resetting keyboard focus.
 *
 * Inline SVG rather than a charting library: this is a path, a baseline and a
 * hover readout — a chart dependency would ship more JavaScript than the rest of
 * the page. Colours come from theme tokens so it inverts with the palette.
 *
 * Missing observation intervals are rendered as hatched gap bands and break the
 * series line, so unobserved periods are visually distinct from verified zero
 * performance.
 *
 * The line draws itself on mount via stroke-dasharray, which animates on the
 * compositor rather than by re-rendering React on every frame. Anyone who asked
 * their system not to animate gets the finished line immediately.
 *
 * Keyboard and screen-reader users can't hover, so the chart is also focusable:
 * ArrowLeft/ArrowRight move between observations (Home/End jump to the ends),
 * and each observation's date, value and coverage are exposed as text. A
 * "Show data" toggle reveals a table of the same points (last MAX_TABLE_ROWS).
 *
 * When live data appends a newer point, the focused index is preserved by
 * timestamp rather than by array position, so keyboard focus stays on the same
 * observation instead of jumping as the series grows.
 */

import { useCallback, useEffect, useId, useMemo, useReducer, useRef, useState } from "react";

import {
  buildPerformanceChartRows,
  formatChartDay,
  MAX_TABLE_ROWS,
} from "@/lib/performance-chart-rows";
import {
  PORTFOLIO_CHART_RANGES,
  parsePerformanceRangeUrlParams,
  performanceRangeReducer,
  reducePerformancePoints,
  serializePerformanceRangeUrlParams,
  validateTimeBounds,
  verifyPortfolioPerformanceManifest,
  type PerformanceRangeState,
  type PerformanceState,
  type PortfolioChartRange,
  type TimeBounds,
  type PortfolioPerformanceStatementManifest,
  formatTrustedLedger,
  normalizeMissingIntervals,
  splitPointsByMissingIntervals,
  type PerformanceMissingInterval,
  type PerformanceObservationCoverage,
} from "@/lib/portfolio-performance";
import { formatAtomicUsdc } from "@/lib/usdc";

export interface ChartPoint {
  timestamp: number;
  /** Display units — USDC for both NAV and cumulative P&L. Missing samples are null. */
  value?: number | null;
  state?: PerformanceState;
  /** Optional coverage/completeness indicator for the observation (0..1 or a label). */
  coverage?: number | string;
}

export interface ChartSeries {
  points: ChartPoint[];
  /** CSS colour; defaults to the accent/danger token pair by the series' sign. */
  stroke?: string;
  label?: string;
  /** Area fill under the line. Only the primary series fills by default. */
  area?: boolean;
}

const VIEW_WIDTH = 720;
const VIEW_HEIGHT = 180;
const PAD_X = 10;
const PAD_Y = 14;

function formatDay(timestamp: number): string {
  return formatChartDay(timestamp);
}

const RANGE_LABELS: Record<PortfolioChartRange, string> = {
  "24h": "24h",
  "7d": "7d",
  "30d": "30d",
  all: "All",
};

function formatCoverage(coverage: ChartPoint["coverage"]): string {
  if (coverage === undefined || coverage === null || coverage === "") return "coverage unknown";
  if (typeof coverage === "number") {
    return `coverage ${Math.round(Math.max(0, Math.min(1, coverage)) * 100)}%`;
  }
  return `coverage ${coverage}`;
}

export function PerformanceChart({
  points,
  series,
  baseline,
  label,
  valueSuffix = " USDC",
  emptyMessage = "No settled results in this window yet.",
  invalidMessage = "Performance data is unavailable.",
  height = 180,
  statementManifest,
  state: explicitState,
  range: propRange,
  timeBounds: propBounds,
  onRangeChange,
  syncUrl = true,
  showRangeControls = true,
  coverage,
  stale = false,
}: {
  points?: ChartPoint[];
  /** Overlaid series; when present, `points` is ignored. */
  series?: ChartSeries[];
  /** The line drawn as "flat": starting NAV, or zero for cumulative P&L. */
  baseline: number;
  label: string;
  valueSuffix?: string;
  emptyMessage?: string;
  invalidMessage?: string;
  height?: number;
  statementManifest?: PortfolioPerformanceStatementManifest;
  state?: PerformanceState;
  /** Initial or controlled chart range. */
  range?: PortfolioChartRange;
  timeBounds?: TimeBounds;
  /** Fired when the user selects a range. */
  onRangeChange?: (range: PortfolioChartRange, bounds?: TimeBounds) => void;
  /** Keep the selected range in normalized URL state (default: true). */
  syncUrl?: boolean;
  /** Show the range buttons (default: true). */
  showRangeControls?: boolean;
  /** Observation coverage metadata (last trusted ledger and missing intervals). */
  coverage?: PerformanceObservationCoverage;
  /** Marks the chart as displaying stale indexed data. */
  stale?: boolean;
}) {
  const gradientId = useId();
  const gapPatternId = useId();
  const tableId = useId();
  const [drawn, setDrawn] = useState(false);
  const [hover, setHover] = useState<number | null>(null);
  const [focusIndex, setFocusIndex] = useState<number | null>(null);
  const [focusTimestamp, setFocusTimestamp] = useState<number | null>(null);
  const [showData, setShowData] = useState(false);
  const pathRef = useRef<SVGPathElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const containerRef = useRef<HTMLElement>(null);

  // Initialize range state from normalized URL or initial props
  const [rangeState, dispatch] = useReducer(performanceRangeReducer, undefined, () => {
    let initial: PerformanceRangeState = { range: propRange ?? "all" };
    if (propBounds) {
      const v = validateTimeBounds(propBounds.from, propBounds.to);
      if (v.valid) {
        initial.from = propBounds.from;
        initial.to = propBounds.to;
      }
    }
    if (syncUrl && typeof window !== "undefined") {
      const parsed = parsePerformanceRangeUrlParams(window.location.search);
      // If URL had explicit parameters, prefer them over default
      if (window.location.search.includes("range=") || window.location.search.includes("window=") || window.location.search.includes("from=")) {
        initial = parsed;
      }
    }
    return initial;
  });

  // Sync state if props change
  useEffect(() => {
    if (propRange) {
      dispatch({ type: "SET_RANGE", range: propRange });
    }
  }, [propRange]);

  useEffect(() => {
    if (propBounds) {
      dispatch({ type: "SET_TIME_BOUNDS", from: propBounds.from, to: propBounds.to });
    }
  }, [propBounds?.from, propBounds?.to]);

  // Synchronize range changes with URL state via history.replaceState
  const commitUrl = useCallback((next: PerformanceRangeState) => {
    if (!syncUrl || typeof window === "undefined") return;
    const currentParams = new URLSearchParams(window.location.search);
    const rangeQs = serializePerformanceRangeUrlParams(next);

    // Remove old range keys
    currentParams.delete("range");
    currentParams.delete("window");
    currentParams.delete("from");
    currentParams.delete("to");

    if (rangeQs) {
      const parsedRange = new URLSearchParams(rangeQs);
      for (const [k, v] of parsedRange.entries()) {
        currentParams.set(k, v);
      }
    }

    const qs = currentParams.toString();
    const search = qs ? `?${qs}` : "";
    const newUrl = `${window.location.pathname}${search}${window.location.hash}`;

    if (window.location.search !== search) {
      window.history.replaceState(window.history.state, "", newUrl);
    }
  }, [syncUrl]);

  const selectRange = useCallback((nextRange: PortfolioChartRange) => {
    dispatch({ type: "SET_RANGE", range: nextRange });
    const nextState: PerformanceRangeState = { range: nextRange };
    commitUrl(nextState);
    onRangeChange?.(nextRange);
  }, [commitUrl, onRangeChange]);

  // Restore range on back/forward navigation without resetting keyboard focus
  useEffect(() => {
    if (!syncUrl || typeof window === "undefined") return;

    const onPopState = () => {
      // Capture currently focused element before applying restoration
      const activeEl = document.activeElement as HTMLElement | null;
      const isFocusedInside = containerRef.current?.contains(activeEl) ?? false;
      const focusedControlAttr = activeEl?.getAttribute("data-range-key");
      const focusedId = activeEl?.id;

      const restored = parsePerformanceRangeUrlParams(window.location.search);
      dispatch({ type: "RESTORE_RANGE", ...restored });
      onRangeChange?.(restored.range, { from: restored.from, to: restored.to });

      // Restore keyboard focus if it was inside this component
      if (isFocusedInside && activeEl) {
        requestAnimationFrame(() => {
          if (focusedControlAttr) {
            const el = containerRef.current?.querySelector<HTMLElement>(`[data-range-key="${focusedControlAttr}"]`);
            el?.focus({ preventScroll: true });
          } else if (focusedId) {
            const el = document.getElementById(focusedId);
            el?.focus({ preventScroll: true });
          } else if (document.contains(activeEl)) {
            activeEl.focus({ preventScroll: true });
          }
        });
      }
    };

    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [syncUrl, onRangeChange]);

  // Handle keyboard navigation between range buttons
  const handleRangeKeyDown = useCallback((e: React.KeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
    let nextIndex = -1;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") {
      nextIndex = (currentIndex + 1) % PORTFOLIO_CHART_RANGES.length;
    } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
      nextIndex = (currentIndex - 1 + PORTFOLIO_CHART_RANGES.length) % PORTFOLIO_CHART_RANGES.length;
    } else if (e.key === "Home") {
      nextIndex = 0;
    } else if (e.key === "End") {
      nextIndex = PORTFOLIO_CHART_RANGES.length - 1;
    }

    if (nextIndex >= 0) {
      e.preventDefault();
      const nextRange = PORTFOLIO_CHART_RANGES[nextIndex];
      selectRange(nextRange);
      const nextBtn = containerRef.current?.querySelector<HTMLElement>(`[data-range-key="${nextRange}"]`);
      nextBtn?.focus();
    }
  }, [selectRange]);

  const manifestVerification = useMemo(
    () => (statementManifest ? verifyPortfolioPerformanceManifest(statementManifest) : null),
    [statementManifest],
  );

  const rawSeries: ChartSeries[] =
    series && series.length > 0 ? series : points ? [{ points }] : [];
  const allSeries: ChartSeries[] = useMemo(
    () => rawSeries.map((s) => ({ ...s, points: reducePerformancePoints(s.points, rangeState) })),
    [rawSeries, rangeState],
  );
  const primaryPoints = allSeries[0]?.points ?? [];
  const primaryCount = primaryPoints.length;
  const invalid =
    !Number.isFinite(baseline) ||
    allSeries.some((s) =>
      s.points.some(
        (point) =>
          !point ||
          !Number.isFinite(point.timestamp) ||
          point.timestamp <= 0 ||
          (point.value !== null && point.value !== undefined && !Number.isFinite(point.value)),
      ),
    );
  const effectiveState: PerformanceState = explicitState ?? (
    invalid
      ? "unavailable"
      : allSeries.every((s) => s.points.length === 0)
        ? "insufficient-history"
        : "available"
  );
  const missingIntervals = useMemo<PerformanceMissingInterval[]>(
    () => normalizeMissingIntervals(coverage?.missingIntervals),
    [coverage?.missingIntervals],
  );

  useEffect(() => {
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduced) {
      setDrawn(true);
      return;
    }
    // Next frame, so the dashoffset transition has an initial value to move from.
    const frame = requestAnimationFrame(() => setDrawn(true));
    return () => cancelAnimationFrame(frame);
  }, [primaryCount]);

  // Preserve keyboard focus across live updates by timestamp, not array index:
  // when a newer point is appended, the focused observation keeps its position
  // in the data rather than silently shifting to a different date.
  useEffect(() => {
    const primaryPoints = allSeries[0]?.points ?? [];
    if (focusTimestamp === null) return;
    const idx = primaryPoints.findIndex((p) => p.timestamp === focusTimestamp);
    if (idx >= 0 && idx !== focusIndex) setFocusIndex(idx);
    // If the focused observation disappeared, fall back to the newest point.
    if (idx < 0) {
      setFocusIndex(primaryPoints.length > 0 ? primaryPoints.length - 1 : null);
      setFocusTimestamp(primaryPoints.length > 0 ? primaryPoints[primaryPoints.length - 1].timestamp : null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [primaryCount]);

  const geometry = useMemo(() => {
    if (effectiveState !== "available" || allSeries.length === 0) return null;
    const allPoints = allSeries.flatMap((s) => s.points);
    const values = allPoints
      .map((point) => point.value)
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    if (values.length === 0) return null;
    const min = Math.min(baseline, ...values);
    const max = Math.max(baseline, ...values);
    // A flat series would divide by zero; give it a nominal band so it centres.
    const span = max - min || Math.max(1, Math.abs(max) * 0.02);

    const timestamps = [
      ...allPoints.map((point) => point.timestamp),
      ...missingIntervals.flatMap((interval) => [interval.startTimestamp, interval.endTimestamp]),
    ];
    const minTs = Math.min(...timestamps);
    const maxTs = Math.max(...timestamps);
    const tsSpan = maxTs - minTs;

    const xForTimestamp = (ts: number, fallbackIndex: number, total: number) => {
      if (tsSpan > 0) {
        return PAD_X + ((ts - minTs) / tsSpan) * (VIEW_WIDTH - PAD_X * 2);
      }
      return PAD_X + (fallbackIndex / Math.max(1, total - 1)) * (VIEW_WIDTH - PAD_X * 2);
    };

    const y = (value: number) =>
      VIEW_HEIGHT - PAD_Y - ((value - min) / span) * (VIEW_HEIGHT - PAD_Y * 2);

    const buildSeriesGeom = (s: ChartSeries) => {
      const pts = s.points;
      if (pts.length === 0) return { coords: [] as Array<{ x: number; y: number; timestamp: number; value: number | null; coverage?: ChartPoint["coverage"] }>, line: "", area: "" };
      const coords = pts.map((point, index) => ({
        x: xForTimestamp(point.timestamp, index, pts.length),
        // A missing sample keeps its slot on the time axis but is not drawn as a zero return.
        y: typeof point.value === "number" && Number.isFinite(point.value) ? y(point.value) : y(baseline),
        timestamp: point.timestamp,
        value: typeof point.value === "number" && Number.isFinite(point.value) ? point.value : null,
        coverage: point.coverage,
      }));
      const numeric = coords.filter((c) => c.value !== null);
      if (numeric.length === 0) return { coords, line: "", area: "" };
      const bottom = VIEW_HEIGHT - PAD_Y;
      // A lone point with no gaps gets a full-width flat stub so the dot has context.
      if (numeric.length === 1 && missingIntervals.length === 0) {
        const line = `M${PAD_X},${numeric[0].y} L${VIEW_WIDTH - PAD_X},${numeric[0].y}`;
        return { coords, line, area: `${line} L${VIEW_WIDTH - PAD_X},${bottom} L${PAD_X},${bottom} Z` };
      }
      // Break the line across missing intervals so a gap is never bridged or
      // mistaken for verified zero performance.
      const parts = splitPointsByMissingIntervals(numeric, missingIntervals).map((seg) => {
        const left = seg.length === 1 ? Math.max(PAD_X, seg[0].x - 10) : seg[0].x;
        const right = seg.length === 1 ? Math.min(VIEW_WIDTH - PAD_X, seg[0].x + 10) : seg[seg.length - 1].x;
        const segLine =
          seg.length === 1
            ? `M${left.toFixed(1)},${seg[0].y.toFixed(1)} L${right.toFixed(1)},${seg[0].y.toFixed(1)}`
            : seg.map((c, i) => `${i === 0 ? "M" : "L"}${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(" ");
        return {
          line: segLine,
          area: `${segLine} L${right.toFixed(1)},${bottom} L${left.toFixed(1)},${bottom} Z`,
        };
      });
      return {
        coords,
        line: parts.map((p) => p.line).join(" "),
        area: parts.map((p) => p.area).join(" "),
      };
    };

    const seriesGeoms = allSeries.map(buildSeriesGeom);
    const gapRects = missingIntervals.map((interval) => {
      const x1 = xForTimestamp(interval.startTimestamp, 0, 2);
      const x2 = xForTimestamp(interval.endTimestamp, 1, 2);
      return { x: Math.min(x1, x2), width: Math.max(6, Math.abs(x2 - x1)), interval };
    });
    const allTimestamps = allPoints.map((p) => p.timestamp);
    return {
      seriesGeoms,
      gapRects,
      baselineY: y(baseline),
      firstTimestamp: Math.min(...allTimestamps),
      lastTimestamp: Math.max(...allTimestamps),
    };
  }, [allSeries, baseline, effectiveState, missingIntervals]);

  const hasCoverageBanner = Boolean(coverage) || stale;
  const coverageBanner = hasCoverageBanner ? (
    <div
      data-performance-coverage="true"
      className="mb-2 flex flex-wrap items-center justify-between gap-2 border-b border-pv-ink/[0.08] pb-2 font-mono text-[10px] uppercase tracking-wider text-pv-muted"
    >
      <span>
        {coverage
          ? `Last trusted ledger ${formatTrustedLedger(coverage.lastTrustedLedger)}`
          : "Observation coverage"}
      </span>
      <div className="flex flex-wrap items-center gap-2">
        {missingIntervals.length > 0 ? (
          <span
            data-missing-intervals={missingIntervals.length}
            className="rounded-sm border border-pv-ink/[0.18] bg-pv-ink/[0.05] px-1.5 py-0.5 text-pv-text"
          >
            {missingIntervals.length} missing interval{missingIntervals.length === 1 ? "" : "s"} (gap ≠ 0.00{valueSuffix})
          </span>
        ) : null}
        {stale ? (
          <span
            data-stale-data="true"
            className="rounded-sm border border-pv-danger/40 bg-pv-danger/[0.08] px-1.5 py-0.5 text-pv-danger"
          >
            Stale data
          </span>
        ) : null}
      </div>
    </div>
  ) : null;

  if (effectiveState === "unavailable") {
    return (
      <div
        role="alert"
        data-state="unavailable"
        className="border border-pv-danger/30 bg-pv-danger/[0.06] px-4 py-12 text-center text-sm text-pv-muted"
      >
        {invalidMessage}
      </div>
    );
  }

  // Keyboard reachable range buttons; rendered with the empty state too so a
  // range with no samples can be left again.
  const rangeControls = showRangeControls ? (
      <div className="mb-3 flex items-center justify-between gap-2">
        <span className="font-mono text-[10px] uppercase tracking-wider text-pv-muted">
          Range
        </span>
        <div className="flex items-center gap-1" role="group" aria-label="Chart range">
          {PORTFOLIO_CHART_RANGES.map((r, index) => {
            const active = rangeState.range === r && rangeState.from === undefined && rangeState.to === undefined;
            return (
              <button
                key={r}
                type="button"
                data-range-key={r}
                aria-pressed={active}
                onClick={() => selectRange(r)}
                onKeyDown={(e) => handleRangeKeyDown(e, index)}
                className={`border px-2 py-0.5 font-mono text-[10px] uppercase tracking-wider transition-colors focus:outline focus:outline-2 focus:outline-offset-2 focus:outline-pv-accent ${
                  active
                    ? "border-pv-emerald/45 bg-pv-emerald/[0.1] text-pv-text font-semibold"
                    : "border-pv-ink/[0.12] text-pv-muted hover:border-pv-ink/[0.25] hover:text-pv-text"
                }`}
              >
                {RANGE_LABELS[r]}
              </button>
            );
          })}
        </div>
      </div>

  ) : null;

  if (!geometry) {
    return (
      <figure ref={containerRef} data-state="insufficient-history" className="border border-pv-ink/[0.1] bg-pv-surface/40 p-3">
        {rangeControls}
        {coverageBanner}
        <div className="px-4 py-12 text-center text-sm text-pv-muted">{emptyMessage}</div>
      </figure>
    );
  }

  const primary = geometry.seriesGeoms[0];
  const count = primary.coords.length;
  const defaultIndex = count - 1;
  const active = hover !== null ? hover : focusIndex !== null ? focusIndex : defaultIndex;
  const activeCoord = primary.coords[active];
  const activePoint = activeCoord ?? primary.coords[count - 1];
  const last = primary.coords[count - 1];
  const lastValue = last?.value ?? baseline;
  const up = lastValue >= baseline;
  const strokeDefault = allSeries[0]?.stroke ?? (up ? "rgb(var(--pv-accent))" : "rgb(var(--pv-danger))");
  const length = pathRef.current?.getTotalLength?.() ?? 2000;
  const table = buildPerformanceChartRows(primaryPoints, valueSuffix, { state: effectiveState });
  const formatValue = (value: number | null) =>
    value === null ? "unavailable" : `${value.toFixed(2)}${valueSuffix}`;

  const moveFocus = (next: number) => {
    const clamped = Math.max(0, Math.min(count - 1, next));
    setFocusIndex(clamped);
    setFocusTimestamp(primary.coords[clamped].timestamp);
  };

  const onKeyDown = (event: React.KeyboardEvent<SVGSVGElement>) => {
    const current = focusIndex ?? defaultIndex;
    switch (event.key) {
      case "ArrowLeft":
        event.preventDefault();
        moveFocus(current - 1);
        break;
      case "ArrowRight":
        event.preventDefault();
        moveFocus(current + 1);
        break;
      case "Home":
        event.preventDefault();
        moveFocus(0);
        break;
      case "End":
        event.preventDefault();
        moveFocus(count - 1);
        break;
      default:
        break;
    }
  };

  const activeDescription = `${formatDay(activePoint.timestamp)}, value ${formatValue(activePoint.value)}, ${formatCoverage(activePoint.coverage)}, observation ${active + 1} of ${count}`;

  return (
    <figure ref={containerRef} data-state="available" className="border border-pv-ink/[0.1] bg-pv-surface/40 p-3">
      {rangeControls}
      {coverageBanner}
      <svg
        ref={svgRef}
        viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`}
        style={{ height }}
        className="w-full touch-none focus:outline focus:outline-2 focus:outline-offset-2 focus:outline-pv-accent"
        role="img"
        tabIndex={0}
        aria-roledescription="chart"
        aria-label={`${label}: ${count} point${count === 1 ? "" : "s"}, ending at ${formatValue(last?.value ?? null)}. ${missingIntervals.length > 0 ? `${missingIntervals.length} missing interval${missingIntervals.length === 1 ? "" : "s"}. ` : ""}${stale ? "Stale data. " : ""}Use left and right arrow keys to move between observations. Currently ${activeDescription}.`}
        aria-valuetext={activeDescription}
        onKeyDown={onKeyDown}
        onFocus={() => {
          if (focusIndex === null) {
            setFocusIndex(defaultIndex);
            setFocusTimestamp(primary.coords[defaultIndex].timestamp);
          }
        }}
        onMouseLeave={() => setHover(null)}
      >
        <defs>
          <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={strokeDefault} stopOpacity="0.22" />
            <stop offset="100%" stopColor={strokeDefault} stopOpacity="0" />
          </linearGradient>
          <pattern
            id={gapPatternId}
            width="8"
            height="8"
            patternUnits="userSpaceOnUse"
            patternTransform="rotate(45)"
          >
            <line
              x1="0"
              y1="0"
              x2="0"
              y2="8"
              stroke="rgb(var(--pv-ink) / 0.22)"
              strokeWidth="2"
            />
          </pattern>
        </defs>

        {/* Missing-interval bands: hatched shading distinct from a verified zero line */}
        {geometry.gapRects.map((gap, index) => (
          <g key={`gap-${gap.interval.startTimestamp}-${gap.interval.endTimestamp}-${index}`} data-performance-gap="true">
            <rect
              x={gap.x}
              y={PAD_Y}
              width={gap.width}
              height={VIEW_HEIGHT - PAD_Y * 2}
              fill={`url(#${gapPatternId})`}
              stroke="rgb(var(--pv-ink) / 0.24)"
              strokeWidth="1"
              strokeDasharray="2 2"
            >
              <title>
                {`Missing observation interval: ${formatDay(gap.interval.startTimestamp)} to ${formatDay(gap.interval.endTimestamp)}${gap.interval.reason ? ` (${gap.interval.reason})` : ""}`}
              </title>
            </rect>
          </g>
        ))}

        <line
          x1={PAD_X}
          x2={VIEW_WIDTH - PAD_X}
          y1={geometry.baselineY}
          y2={geometry.baselineY}
          stroke="rgb(var(--pv-ink) / 0.18)"
          strokeWidth="1"
          strokeDasharray="3 4"
        />

        {geometry.seriesGeoms.map((g, i) => {
          if (!g.line) return null;
          const stroke = allSeries[i].stroke ?? strokeDefault;
          const fillArea = allSeries[i].area ?? i === 0;
          return (
            <g key={allSeries[i].label ?? i}>
              {fillArea && (
                <path
                  d={g.area}
                  fill={`url(#${gradientId})`}
                  style={{ opacity: drawn ? 1 : 0, transition: "opacity 600ms ease-out 250ms" }}
                />
              )}
              <path
                ref={i === 0 ? pathRef : undefined}
                d={g.line}
                fill="none"
                stroke={stroke}
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                style={{
                  strokeDasharray: length,
                  strokeDashoffset: drawn ? 0 : length,
                  transition: "stroke-dashoffset 900ms cubic-bezier(0.22, 1, 0.36, 1)",
                }}
              />
            </g>
          );
        })}

        {/* Hover targets: one invisible column per point, so the pointer never has
            to find a 4px dot. */}
        {primary.coords.map((coord, index) => (
          <rect
            key={`${coord.timestamp}-${index}`}
            x={index === 0 ? 0 : (primary.coords[index - 1].x + coord.x) / 2}
            y={0}
            width={
              index === primary.coords.length - 1
                ? VIEW_WIDTH
                : (primary.coords[index + 1].x - coord.x) / 2 +
                  (index === 0 ? coord.x : (coord.x - primary.coords[index - 1].x) / 2)
            }
            height={VIEW_HEIGHT}
            fill="transparent"
            onMouseEnter={() => setHover(index)}
          />
        ))}

        {(hover !== null || focusIndex !== null) && activeCoord && (
          <line
            x1={activeCoord.x}
            x2={activeCoord.x}
            y1={PAD_Y}
            y2={VIEW_HEIGHT - PAD_Y}
            stroke="rgb(var(--pv-ink) / 0.2)"
            strokeWidth="1"
          />
        )}
        <circle
          cx={activePoint.x}
          cy={activePoint.y}
          r="4"
          fill={strokeDefault}
          style={{ opacity: drawn ? 1 : 0, transition: "opacity 300ms ease-out 700ms" }}
        />
      </svg>

      <p aria-live="polite" className="sr-only">
        {activeDescription}
      </p>

      <figcaption className="mt-2 flex items-center justify-between gap-3 font-mono text-[10px] uppercase tracking-wider text-pv-muted">
        <span>{formatDay(geometry.firstTimestamp)}</span>
        <span className="text-pv-text">
          {formatDay(activePoint.timestamp)} · {formatValue(activePoint.value)} · {formatCoverage(activePoint.coverage)}
        </span>
        <span>{formatDay(geometry.lastTimestamp)}</span>
      </figcaption>

      <div className="mt-3 flex flex-col items-start gap-2">
        <button
          type="button"
          aria-expanded={showData}
          aria-controls={tableId}
          onClick={() => setShowData((value) => !value)}
          className="rounded-sm border border-pv-ink/[0.15] px-2 py-1 font-mono text-[10px] uppercase tracking-wider text-pv-muted hover:text-pv-text focus:outline focus:outline-2 focus:outline-offset-2 focus:outline-pv-accent"
        >
          {showData ? "Hide data" : "Show data"}
        </button>
        {showData && (
          <div id={tableId} className="max-h-64 w-full overflow-auto">
            <table className="w-full border-collapse text-left font-mono text-xs text-pv-text">
              <caption className="py-1 text-left text-pv-muted">{label}</caption>
              <thead>
                <tr className="text-pv-muted">
                  <th scope="col" className="py-1 pr-3 font-semibold">Date</th>
                  <th scope="col" className="py-1 pr-3 font-semibold">Value</th>
                  <th scope="col" className="py-1 font-semibold">Coverage</th>
                </tr>
              </thead>
              <tbody>
                {table.rows.map((row, index) => (
                  <tr key={`${row.date}-${index}`}>
                    <td className="py-0.5 pr-3">{row.date}</td>
                    <td className="py-0.5 pr-3">{row.value}</td>
                    <td className="py-0.5">{formatCoverage(allSeries[0]?.points[index]?.coverage)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {missingIntervals.length > 0 && (
              <div className="mt-2 border-t border-pv-ink/[0.1] pt-2 font-mono text-xs text-pv-muted">
                <p className="font-semibold text-pv-text">Missing observation intervals (not zero):</p>
                <ul className="mt-1 list-disc pl-4">
                  {missingIntervals.map((interval, index) => (
                    <li key={`table-gap-${interval.startTimestamp}-${index}`}>
                      {formatDay(interval.startTimestamp)} to {formatDay(interval.endTimestamp)}
                      {interval.reason ? ` — ${interval.reason}` : ""}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {table.truncated && (
              <p className="mt-1 text-xs text-pv-muted">
                Showing the last {table.rows.length} of {table.total} points.
              </p>
            )}
          </div>
        )}
        {statementManifest && manifestVerification && (
          <div
            data-testid="statement-manifest-summary"
            className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[10px] text-pv-muted"
          >
            <span className={manifestVerification.ok ? "text-pv-accent" : "text-pv-danger"}>
              {manifestVerification.ok ? "Statement verified" : "Statement mismatch"}
            </span>
            <span>
              Realized: {formatAtomicUsdc(manifestVerification.recomputedTotals.realizedPnlAtomic)} {statementManifest.priceConventions.asset}
            </span>
            <span>
              Coverage: {statementManifest.coverage.settledPositions} settled / {statementManifest.coverage.totalPositions} total
            </span>
            <span title={statementManifest.digest}>
              Digest: {statementManifest.digest.slice(0, 12)}…
            </span>
          </div>
        )}
      </div>
    </figure>
  );
}
