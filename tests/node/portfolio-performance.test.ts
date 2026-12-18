import assert from "node:assert/strict";
import test from "node:test";

import {
  cumulativePnlPoints,
  type AgentTradeResult,
} from "../../lib/agents/performance";
import {
  PORTFOLIO_STATEMENT_DIGEST_ALGORITHM,
  formatTrustedLedger,
  isPerformanceObservationCoverage,
  normalizeMissingIntervals,
  parseTrustedLedger,
  splitPointsByMissingIntervals,
  PORTFOLIO_STATEMENT_PRICE_CONVENTIONS,
  PORTFOLIO_STATEMENT_SCHEMA_VERSION,
  buildPortfolioPerformanceManifest,
  computePortfolioPerformanceManifestDigest,
  isPortfolioPerformanceResponse,
  isPortfolioPerformanceStatementManifest,
  verifyPortfolioPerformanceManifest,
  DEFAULT_PERFORMANCE_RANGE,
  PORTFOLIO_CHART_RANGES,
  areTimeBoundsValid,
  buildPerformanceChartRows,
  formatChartDay,
  isPortfolioChartRange,
  parsePerformanceRangeUrlParams,
  performanceRangeReducer,
  reducePerformancePoints,
  resolveRangeTimeWindow,
  serializePerformanceRangeUrlParams,
  validateTimeBounds,
  type PerformanceRangeState,
  applyLiveRefreshToSnapshots,
  comparePortfolioSnapshots,
  freezePortfolioSnapshot,
  isPortfolioSnapshot,
  isPortfolioSnapshotComparison,
  type PortfolioSnapshot,
} from "../../lib/portfolio-performance";

const ADDRESS = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

const CACHE = {
  source: "index" as const,
  status: "live" as const,
  lastUpdatedAt: "2026-09-24T00:00:00.000Z",
  ageMs: 1_000,
  freshnessWindowMs: 300_000,
};

function sampleResults(): AgentTradeResult[] {
  return [
    {
      claimId: 101,
      role: "creator",
      stake: 2,
      opposingStake: 3.1234567,
      potentialPayout: 0,
      state: "resolved",
      winnerSide: "creator",
      settledAt: 1_800_000_000_000,
      category: "macro",
      question: "Claim 101",
      outcome: "won",
      stakeAtomic: 20_000_000n,
      pnlAtomic: 31_234_567n,
    },
    {
      claimId: 102,
      role: "challenger",
      stake: 1.5,
      opposingStake: 0,
      potentialPayout: 4,
      state: "resolved",
      winnerSide: "creator",
      settledAt: 1_800_000_060_000,
      category: "macro",
      question: "Claim 102",
      outcome: "lost",
      stakeAtomic: 15_000_000n,
      pnlAtomic: -15_000_000n,
    },
    {
      claimId: 103,
      role: "creator",
      stake: 5,
      opposingStake: 0,
      potentialPayout: 0,
      state: "cancelled",
      winnerSide: "",
      settledAt: 1_800_000_120_000,
      category: "macro",
      question: "Claim 103",
      outcome: "refunded",
      stakeAtomic: 50_000_000n,
      pnlAtomic: 0n,
    },
    {
      claimId: 104,
      role: "challenger",
      stake: 4.25,
      opposingStake: 0,
      potentialPayout: 9,
      state: "open",
      winnerSide: "",
      settledAt: 1_800_000_180_000,
      category: "macro",
      question: "Claim 104",
      outcome: "open",
      stakeAtomic: 42_500_000n,
      pnlAtomic: 0n,
    },
  ];
}
// ── Existing supported behavior ───────────────────────────────────────────────

test("accepts a finite settled-performance payload", () => {
  assert.equal(
    isPortfolioPerformanceResponse({
      points: [
        { timestamp: 1_800_000_000_000, value: 2 },
        { timestamp: 1_800_000_060_000, value: -0.5 },
      ],
      settled: 2,
      cache: CACHE,
    }),
    true,
  );
});

test("accepts an empty but valid performance series", () => {
  assert.equal(
    isPortfolioPerformanceResponse({
      points: [],
      settled: 0,
      cache: { ...CACHE, status: "stale", ageMs: null, lastUpdatedAt: null },
    }),
    true,
  );
});

test("rejects non-finite money and timestamps instead of displaying them as zero", () => {
  for (const point of [
    { timestamp: Number.NaN, value: 1 },
    { timestamp: 0, value: 1 },
    { timestamp: 1, value: Number.POSITIVE_INFINITY },
  ]) {
    assert.equal(
      isPortfolioPerformanceResponse({ points: [point], settled: 1, cache: CACHE }),
      false,
    );
  }
});

test("rejects malformed freshness and settlement counts", () => {
  assert.equal(
    isPortfolioPerformanceResponse({ points: [], settled: -1, cache: CACHE }),
    false,
  );
  assert.equal(
    isPortfolioPerformanceResponse({
      points: [],
      settled: 0,
      cache: { ...CACHE, status: "unknown" },
    }),
    false,
  );
});

test("rejects localized display strings to ensure presentation is never parsed into arithmetic", () => {
  const invalidLocalizedPoints = [
    { timestamp: 1_800_000_000_000, value: "$1,234.56" },
    { timestamp: 1_800_000_000_000, value: "1,234.56" },
    { timestamp: 1_800_000_000_000, value: "1.234,56" },
    { timestamp: 1_800_000_000_000, value: "12.50 USDC" },
    { timestamp: 1_800_000_000_000, value: null },
    { timestamp: 1_800_000_000_000, value: undefined },
  ];

  for (const point of invalidLocalizedPoints) {
    assert.equal(
      isPortfolioPerformanceResponse({
        points: [point as unknown as { timestamp: number; value: number }],
        settled: 1,
        cache: CACHE,
      }),
      false,
      `expected point with value ${JSON.stringify(point.value)} to be rejected`,
    );
  }
});

test("preserves canonical numeric values across locale formatting switches", () => {
  const payload = {
    points: [
      { timestamp: 1_800_000_000_000, value: 1234.5678901 },
      { timestamp: 1_800_000_060_000, value: -0.0000001 },
    ],
    settled: 2,
    cache: CACHE,
  };

  assert.equal(isPortfolioPerformanceResponse(payload), true);

  const locales = ["en-US", "de-DE", "es-ES", "fr-FR"];
  for (const locale of locales) {
    const formatter = new Intl.NumberFormat(locale, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
    const formatted = payload.points.map((point) => formatter.format(point.value));
    assert.equal(formatted.length, payload.points.length);

    // Formatting for display must not mutate canonical inputs or re-enter the boundary.
    assert.equal(payload.points[0].value, 1234.5678901);
    assert.equal(payload.points[1].value, -0.0000001);
    assert.equal(
      isPortfolioPerformanceResponse({
        points: [{ timestamp: payload.points[0].timestamp, value: formatted[0] }],
        settled: 1,
        cache: CACHE,
      }),
      false,
      `formatted string for locale ${locale} must be rejected at the calculation boundary`,
    );
  }
});

test("builds a reproducible statement manifest invariant to input position ordering", () => {
  const results = sampleResults();
  const reversed = [...results].reverse();

  const first = buildPortfolioPerformanceManifest({
    address: ADDRESS,
    results,
    cache: CACHE,
  });
  const second = buildPortfolioPerformanceManifest({
    address: ADDRESS,
    results: reversed,
    cache: CACHE,
  });

  assert.equal(first.schemaVersion, PORTFOLIO_STATEMENT_SCHEMA_VERSION);
  assert.equal(first.digestAlgorithm, PORTFOLIO_STATEMENT_DIGEST_ALGORITHM);
  assert.deepEqual(first.priceConventions, PORTFOLIO_STATEMENT_PRICE_CONVENTIONS);
  assert.match(first.digest, /^[0-9a-f]{64}$/);
  assert.equal(first.digest, second.digest);
  assert.deepEqual(first.positions, second.positions);
  assert.equal(isPortfolioPerformanceStatementManifest(first), true);
});

test("verifies exact realized totals in atomic USDC independently of chart rendering", () => {
  const results = sampleResults();
  const manifest = buildPortfolioPerformanceManifest({
    address: ADDRESS,
    results,
    cache: CACHE,
  });

  // Verify without passing chart points at all.
  const verification = verifyPortfolioPerformanceManifest(manifest);
  assert.equal(verification.ok, true);
  assert.deepEqual(verification.errors, []);
  assert.equal(verification.computedDigest, manifest.digest);

  // Claim 101: +3.1234567 USDC (31234567)
  // Claim 102: -1.5 USDC (-15000000)
  // Claim 103: refunded (0)
  // Claim 104: open (excluded from realized, counted in openExposure = 42500000)
  assert.equal(verification.recomputedTotals.realizedPnlAtomic, 16_234_567n);
  assert.equal(verification.recomputedTotals.openExposureAtomic, 42_500_000n);
  assert.equal(verification.recomputedTotals.volumeAtomic, 127_500_000n);
  assert.equal(verification.recomputedTotals.settled, 3);
  assert.equal(verification.recomputedTotals.wins, 1);
  assert.equal(verification.recomputedTotals.losses, 1);
  assert.equal(verification.recomputedTotals.refunds, 1);
  assert.equal(verification.recomputedTotals.open, 1);
  assert.equal(manifest.coverage.earliestSettledAt, 1_800_000_000_000);
  assert.equal(manifest.coverage.latestSettledAt, 1_800_000_120_000);
});

test("changes digest when observation coverage or window changes", () => {
  const results = sampleResults();
  const baseline = buildPortfolioPerformanceManifest({
    address: ADDRESS,
    results,
    cache: CACHE,
  });
  const staleCoverage = buildPortfolioPerformanceManifest({
    address: ADDRESS,
    results,
    cache: { ...CACHE, status: "stale" },
  });
  const windowed = buildPortfolioPerformanceManifest({
    address: ADDRESS,
    results,
    cache: CACHE,
    window: { sinceMs: 1_800_000_060_000 },
  });

  assert.notEqual(staleCoverage.digest, baseline.digest);
  assert.notEqual(windowed.digest, baseline.digest);
  assert.equal(windowed.totals.settled, 2);
  assert.equal(windowed.totals.realizedPnlAtomic, "-15000000");
  assert.equal(windowed.totals.openExposureAtomic, "42500000");
  assert.equal(verifyPortfolioPerformanceManifest(windowed).ok, true);
});

test("supports empty position sets with valid reproducible digest", () => {
  const manifest = buildPortfolioPerformanceManifest({
    address: ADDRESS,
    results: [],
    cache: { ...CACHE, status: "stale", lastUpdatedAt: null, ageMs: null },
  });

  const verification = verifyPortfolioPerformanceManifest(manifest);
  assert.equal(verification.ok, true);
  assert.equal(verification.recomputedTotals.realizedPnlAtomic, 0n);
  assert.equal(manifest.coverage.earliestSettledAt, null);
  assert.equal(manifest.coverage.latestSettledAt, null);
  assert.equal(manifest.coverage.totalPositions, 0);
});

test("fails verification when realized totals, digest, or open-position invariants are tampered", () => {
  const results = sampleResults();
  const manifest = buildPortfolioPerformanceManifest({
    address: ADDRESS,
    results,
    cache: CACHE,
  });

  // 1. Tampered realized total
  const tamperedTotals = {
    ...manifest,
    totals: { ...manifest.totals, realizedPnlAtomic: "99999999" },
  };
  const totalCheck = verifyPortfolioPerformanceManifest(tamperedTotals);
  assert.equal(totalCheck.ok, false);
  assert.ok(totalCheck.errors.some((e) => e.includes("realizedPnlAtomic mismatch")));
  assert.ok(totalCheck.errors.some((e) => e.includes("digest mismatch")));

  // 2. Open position with non-zero realized P&L even if digest is recomputed
  const badPositions = manifest.positions.map((pos) =>
    pos.outcome === "open" ? { ...pos, realizedPnlAtomic: "10000000" } : pos,
  );
  const badPayload = {
    schemaVersion: manifest.schemaVersion,
    address: manifest.address,
    priceConventions: manifest.priceConventions,
    coverage: manifest.coverage,
    totals: manifest.totals,
    positions: badPositions,
  };
  const forgedOpen = {
    ...badPayload,
    digestAlgorithm: manifest.digestAlgorithm,
    digest: computePortfolioPerformanceManifestDigest(badPayload),
  };
  const openCheck = verifyPortfolioPerformanceManifest(forgedOpen);
  assert.equal(openCheck.ok, false);
  assert.ok(openCheck.errors.some((e) => e.includes("must have realizedPnlAtomic of 0")));
});

test("response guard accepts valid manifest and rejects tampered manifest or chart divergence", () => {
  const results = sampleResults();
  const points = cumulativePnlPoints(results);
  const manifest = buildPortfolioPerformanceManifest({
    address: ADDRESS,
    results,
    cache: CACHE,
  });

  assert.equal(
    isPortfolioPerformanceResponse({
      points,
      settled: 3,
      cache: CACHE,
      manifest,
    }),
    true,
  );

  // Tampered digest must fail closed
  assert.equal(
    isPortfolioPerformanceResponse({
      points,
      settled: 3,
      cache: CACHE,
      manifest: { ...manifest, digest: "0".repeat(64) },
    }),
    false,
  );

  // Chart points diverging from exact realized total must fail closed
  const driftedPoints = points.map((p, idx) =>
    idx === points.length - 1 ? { ...p, value: p.value + 1 } : p,
  );
  assert.equal(
    isPortfolioPerformanceResponse({
      points: driftedPoints,
      settled: 3,
      cache: CACHE,
      manifest,
    }),
    false,
  );
});

// ── Time Bounds Validation & Contradiction Rejection ─────────────────────────

test("accepts valid time bounds when from is strictly less than to", () => {
  const result = validateTimeBounds(1_700_000_000_000, 1_700_100_000_000);
  assert.equal(result.valid, true);
  assert.equal(areTimeBoundsValid({ from: 1_700_000_000_000, to: 1_700_100_000_000 }), true);
});

test("accepts open-ended bounds with only from or only to", () => {
  assert.equal(validateTimeBounds(1_700_000_000_000, undefined).valid, true);
  assert.equal(validateTimeBounds(undefined, 1_700_100_000_000).valid, true);
  assert.equal(validateTimeBounds(undefined, undefined).valid, true);
});

test("rejects contradictory time bounds where from >= to", () => {
  // start bound after end bound
  const inverted = validateTimeBounds(1_700_200_000_000, 1_700_100_000_000);
  assert.equal(inverted.valid, false);
  assert.equal(inverted.reason, "contradictory");
  assert.equal(areTimeBoundsValid({ from: 1_700_200_000_000, to: 1_700_100_000_000 }), false);

  // equal bounds (zero-length window)
  const equal = validateTimeBounds(1_700_100_000_000, 1_700_100_000_000);
  assert.equal(equal.valid, false);
  assert.equal(equal.reason, "contradictory");
});

test("rejects invalid, non-finite, or non-positive time bounds", () => {
  for (const [from, to] of [
    [Number.NaN, 1_700_100_000_000],
    [1_700_000_000_000, Number.POSITIVE_INFINITY],
    [-1_000, 1_700_100_000_000],
    [0, 1_700_100_000_000],
    [1_700_000_000_000, -500],
    ["not-a-number", 1_700_100_000_000],
  ]) {
    const res = validateTimeBounds(from, to);
    assert.equal(res.valid, false, `Expected bounds [${from}, ${to}] to be rejected`);
  }
});

// ── Normalized URL State Serialization & Parsing ─────────────────────────────

test("defaults serialize to an empty query and parse back to defaults", () => {
  assert.equal(serializePerformanceRangeUrlParams(DEFAULT_PERFORMANCE_RANGE), "");
  assert.deepEqual(
    parsePerformanceRangeUrlParams(new URLSearchParams("")),
    DEFAULT_PERFORMANCE_RANGE,
  );
  assert.deepEqual(parsePerformanceRangeUrlParams(""), DEFAULT_PERFORMANCE_RANGE);
  assert.deepEqual(parsePerformanceRangeUrlParams(null), DEFAULT_PERFORMANCE_RANGE);
});

test("preset ranges round-trip through normalized URL state", () => {
  for (const range of PORTFOLIO_CHART_RANGES) {
    if (range === "all") continue;
    const state: PerformanceRangeState = { range };
    const qs = serializePerformanceRangeUrlParams(state);
    assert.equal(qs, `range=${range}`);
    const parsed = parsePerformanceRangeUrlParams(qs);
    assert.equal(parsed.range, range);
    assert.equal(parsed.from, undefined);
    assert.equal(parsed.to, undefined);
  }
});

test("accepts legacy ?window= query parameter as alias for ?range=", () => {
  const parsed = parsePerformanceRangeUrlParams("?window=7d");
  assert.equal(parsed.range, "7d");
});

test("custom valid time bounds round-trip through URL state", () => {
  const state: PerformanceRangeState = {
    range: "all",
    from: 1_700_000_000_000,
    to: 1_700_500_000_000,
  };
  const qs = serializePerformanceRangeUrlParams(state);
  assert.match(qs, /from=1700000000000/);
  assert.match(qs, /to=1700500000000/);

  const parsed = parsePerformanceRangeUrlParams(qs);
  assert.deepEqual(parsed, state);
});

test("rejects invalid or contradictory time bounds in URL state and falls back to safe valid range", () => {
  // Contradictory bounds in URL (from > to)
  const contradictory = parsePerformanceRangeUrlParams("range=7d&from=1700500000000&to=1700000000000");
  assert.equal(contradictory.range, "7d");
  assert.equal(contradictory.from, undefined, "Contradictory 'from' bound must be discarded");
  assert.equal(contradictory.to, undefined, "Contradictory 'to' bound must be discarded");

  // Non-finite / bogus bounds in URL
  const bogus = parsePerformanceRangeUrlParams("from=bogus&to=infinity");
  assert.equal(bogus.range, "all");
  assert.equal(bogus.from, undefined);
  assert.equal(bogus.to, undefined);

  // Negative timestamp in URL
  const negative = parsePerformanceRangeUrlParams("from=-1000&to=2000");
  assert.equal(negative.range, "all");
  assert.equal(negative.from, undefined);
});

// ── Performance Reducer for Points ───────────────────────────────────────────

test("reducePerformancePoints filters observations by preset range", () => {
  const NOW = 1_800_000_000_000;
  const HOUR = 3_600_000;
  const points = [
    { timestamp: NOW - 40 * HOUR, value: 10 },
    { timestamp: NOW - 10 * HOUR, value: 20 },
    { timestamp: NOW - 1 * HOUR, value: 30 },
  ];

  // 24h window clips the 40h-old observation
  const dayPoints = reducePerformancePoints(points, "24h", NOW);
  assert.equal(dayPoints.length, 2);
  assert.deepEqual(
    dayPoints.map((p) => p.value),
    [20, 30],
  );

  // all window keeps all observations
  const allPoints = reducePerformancePoints(points, "all", NOW);
  assert.equal(allPoints.length, 3);
});

test("reducePerformancePoints filters observations by custom time bounds", () => {
  const points = [
    { timestamp: 1_000, value: 1 },
    { timestamp: 2_000, value: 2 },
    { timestamp: 3_000, value: 3 },
    { timestamp: 4_000, value: 4 },
  ];

  const filtered = reducePerformancePoints(points, { from: 1_500, to: 3_500 });
  assert.deepEqual(
    filtered.map((p) => p.value),
    [2, 3],
  );
});

test("reducePerformancePoints rejects contradictory time bounds without failing or emitting NaNs", () => {
  const points = [
    { timestamp: 1_000, value: 1 },
    { timestamp: 2_000, value: 2 },
  ];

  // Contradictory bounds: from (3000) > to (1000)
  const result = reducePerformancePoints(points, { from: 3_000, to: 1_000 });
  // Should reject contradictory bounds and return the valid points rather than crashing or returning NaNs
  assert.equal(result.length, 2);
  assert.ok(result.every((p) => Number.isFinite(p.value) && Number.isFinite(p.timestamp)));
});

// ── Performance Range Reducer (State Transitions) ───────────────────────────

test("performanceRangeReducer handles range selection and resets custom bounds", () => {
  const initial: PerformanceRangeState = { range: "all", from: 1_000, to: 2_000 };
  const next = performanceRangeReducer(initial, { type: "SET_RANGE", range: "30d" });
  assert.equal(next.range, "30d");
  assert.equal(next.from, undefined);
  assert.equal(next.to, undefined);
});

test("performanceRangeReducer rejects contradictory bounds action and preserves state", () => {
  const initial: PerformanceRangeState = { range: "7d" };
  // Dispatch contradictory time bounds
  const next = performanceRangeReducer(initial, { type: "SET_TIME_BOUNDS", from: 5_000, to: 2_000 });
  assert.deepEqual(next, initial, "Contradictory time bounds action must be rejected and state unchanged");
});

test("performanceRangeReducer restores state from action rejecting contradictory bounds", () => {
  const validRestore = performanceRangeReducer(DEFAULT_PERFORMANCE_RANGE, {
    type: "RESTORE_RANGE",
    range: "7d",
    from: 1_000,
    to: 2_000,
  });
  assert.deepEqual(validRestore, { range: "7d", from: 1_000, to: 2_000 });

  const contradictoryRestore = performanceRangeReducer(DEFAULT_PERFORMANCE_RANGE, {
    type: "RESTORE_RANGE",
    range: "7d",
    from: 2_000,
    to: 1_000,
  });
  assert.deepEqual(contradictoryRestore, { range: "7d" }, "Contradictory bounds in restore action must be stripped");
});

// ── Chart Rows Table Helpers ─────────────────────────────────────────────────

test("buildPerformanceChartRows builds formatted table rows and respects truncation limits", () => {
  const points = [
    { timestamp: 1_800_000_000_000, value: 12.3456 },
    { timestamp: 1_800_086_400_000, value: -5.5 },
  ];
  const table = buildPerformanceChartRows(points, " USDC");
  assert.equal(table.total, 2);
  assert.equal(table.truncated, false);
  assert.equal(table.rows.length, 2);
  assert.equal(table.rows[0].value, "12.35 USDC");
  assert.equal(table.rows[1].value, "-5.50 USDC");
  assert.equal(table.rows[0].date, formatChartDay(1_800_000_000_000));
});

// ── PerformanceChart Component Rendering & Accessibility ────────────────────

test("PerformanceChart renders accessible range controls and keyboard table toggle", async () => {
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { PerformanceChart } = await import("../../components/charts/PerformanceChart");

  const markup = renderToStaticMarkup(
    createElement(PerformanceChart, {
      points: [
        { timestamp: 1_700_000_000_000, value: 10 },
        { timestamp: 1_700_086_400_000, value: 25 },
      ],
      baseline: 0,
      label: "Portfolio P&L",
      syncUrl: false,
    }),
  );

  // Range controls present and accessible
  assert.match(markup, /role="group"/);
  assert.match(markup, /aria-label="Chart range"/);
  assert.match(markup, /data-range-key="24h"/);
  assert.match(markup, /data-range-key="7d"/);
  assert.match(markup, /data-range-key="30d"/);
  assert.match(markup, /data-range-key="all"/);

  // Default range "all" is active
  assert.match(markup, /data-range-key="all"[^>]*aria-pressed="true"/);

  // Keyboard table button is present
  assert.match(markup, /Show data/);
  assert.match(markup, /aria-expanded="false"/);
});

test("PerformanceChart renders invalid alert on hostile / non-finite baseline", async () => {
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { PerformanceChart } = await import("../../components/charts/PerformanceChart");

  const markup = renderToStaticMarkup(
    createElement(PerformanceChart, {
      points: [{ timestamp: 1_000, value: 10 }],
      baseline: Number.NaN,
      label: "Portfolio P&L",
      invalidMessage: "Custom invalid error",
      syncUrl: false,
    }),
  );

  assert.match(markup, /role="alert"/);
  assert.match(markup, /Custom invalid error/);
});

test("PerformanceChart supports multi-series comparison without crashing", async () => {
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { PerformanceChart } = await import("../../components/charts/PerformanceChart");

  const markup = renderToStaticMarkup(
    createElement(PerformanceChart, {
      series: [
        { label: "Agent A", points: [{ timestamp: 1_700_000_000_000, value: 5 }], stroke: "#00ff00" },
        { label: "Agent B", points: [{ timestamp: 1_700_000_000_000, value: -2 }], stroke: "#ff0000" },
      ],
      baseline: 0,
      label: "Agent Comparison",
      syncUrl: false,
    }),
  );

  assert.match(markup, /role="img"/);
  assert.match(markup, /Agent Comparison/);
});

test("creates and validates a frozen portfolio snapshot", () => {
  const points = [
    { timestamp: 1_800_000_000_000, value: 10 },
    { timestamp: 1_800_060_000_000, value: 25 },
  ];
  const snap = freezePortfolioSnapshot("q3-review", "Q3 Reviewed Portfolio", {
    points,
    settled: 2,
  });

  assert.equal(isPortfolioSnapshot(snap), true);
  assert.equal(snap.id, "q3-review");
  assert.equal(snap.metric, "cumulative_pnl_usdc");
  assert.equal(snap.frozen, true);
  assert.equal(snap.points.length, 2);
  assert.equal(snap.points[0].value, 10);
});

test("rejects invalid portfolio snapshots", () => {
  // Empty or invalid id
  assert.equal(
    isPortfolioSnapshot({
      id: "",
      label: "empty id",
      capturedAt: Date.now(),
      metric: "cumulative_pnl_usdc",
      points: [],
      settled: 0,
      frozen: true,
    }),
    false,
  );

  // Non-finite point money
  assert.equal(
    isPortfolioSnapshot({
      id: "bad-point",
      label: "Bad Point",
      capturedAt: Date.now(),
      metric: "cumulative_pnl_usdc",
      points: [{ timestamp: 1000, value: Number.NaN }],
      settled: 1,
      frozen: true,
    }),
    false,
  );

  // Negative settled count
  assert.equal(
    isPortfolioSnapshot({
      id: "neg-settled",
      label: "Negative Settled",
      capturedAt: Date.now(),
      metric: "cumulative_pnl_usdc",
      points: [],
      settled: -1,
      frozen: true,
    }),
    false,
  );
});

test("compares selected snapshots using the same metric definition", () => {
  const snap1 = freezePortfolioSnapshot(
    "q1-review",
    "Q1 Review",
    { points: [{ timestamp: 1_000_000, value: 100 }], settled: 1 },
    { metric: "cumulative_pnl_usdc" },
  );
  const snap2 = freezePortfolioSnapshot(
    "q2-review",
    "Q2 Review",
    { points: [{ timestamp: 2_000_000, value: 250 }], settled: 2 },
    { metric: "cumulative_pnl_usdc" },
  );

  const comparison = comparePortfolioSnapshots([snap1, snap2], "cumulative_pnl_usdc");
  assert.equal(isPortfolioSnapshotComparison(comparison), true);
  assert.equal(comparison.metric, "cumulative_pnl_usdc");
  assert.equal(comparison.snapshots.length, 2);
  assert.equal(comparison.snapshots[0].id, "q1-review");
  assert.equal(comparison.snapshots[1].id, "q2-review");
});

test("boundary: compares an empty set of snapshots cleanly", () => {
  const comparison = comparePortfolioSnapshots([], "cumulative_pnl_usdc");
  assert.equal(isPortfolioSnapshotComparison(comparison), true);
  assert.equal(comparison.snapshots.length, 0);
});

test("failure: refuses comparison when snapshots use mismatched metric definitions", () => {
  const snap1: PortfolioSnapshot = {
    id: "snap-1",
    label: "Snap 1",
    capturedAt: 1000,
    metric: "cumulative_pnl_usdc",
    points: [{ timestamp: 1000, value: 10 }],
    settled: 1,
    frozen: true,
  };
  const snap2: PortfolioSnapshot = {
    id: "snap-2",
    label: "Snap 2",
    capturedAt: 2000,
    metric: "realised_pnl_usdc",
    points: [{ timestamp: 2000, value: 15 }],
    settled: 1,
    frozen: true,
  };

  assert.throws(
    () => comparePortfolioSnapshots([snap1, snap2], "cumulative_pnl_usdc"),
    /Metric mismatch in snapshot comparison/,
  );
});

test("prevents live refreshes from changing a reviewed historical comparison", () => {
  const frozenHistorical = freezePortfolioSnapshot(
    "historical-benchmark",
    "Reviewed Benchmark 2026-Q1",
    {
      points: [
        { timestamp: 1_800_000_000_000, value: 100 },
        { timestamp: 1_800_060_000_000, value: 150 },
      ],
      settled: 2,
    },
  );

  const snapshots: PortfolioSnapshot[] = [frozenHistorical];

  // Incoming live refresh tries to mutate the historical snapshot with new points and settled counts
  const refreshed = applyLiveRefreshToSnapshots(snapshots, {
    id: "historical-benchmark",
    points: [
      { timestamp: 1_800_000_000_000, value: 500 },
      { timestamp: 1_800_060_000_000, value: 999 },
    ],
    settled: 99,
  });

  // The historical comparison snapshot was frozen and must remain intact
  assert.equal(refreshed[0].frozen, true);
  assert.equal(refreshed[0].settled, 2);
  assert.equal(refreshed[0].points[0].value, 100);
  assert.equal(refreshed[0].points[1].value, 150);

  // An unfrozen live snapshot, on the other hand, accepts live refreshes
  const unfrozenLive: PortfolioSnapshot = {
    id: "live-active",
    label: "Live Active Portfolio",
    capturedAt: 1_800_000_000_000,
    metric: "cumulative_pnl_usdc",
    points: [{ timestamp: 1_800_000_000_000, value: 10 }],
    settled: 1,
    frozen: false,
  };

  const updatedLive = applyLiveRefreshToSnapshots([unfrozenLive], {
    id: "live-active",
    points: [
      { timestamp: 1_800_000_000_000, value: 10 },
      { timestamp: 1_800_060_000_000, value: 20 },
    ],
    settled: 2,
  });

  assert.equal(updatedLive[0].settled, 2);
  assert.equal(updatedLive[0].points.length, 2);
  assert.equal(updatedLive[0].points[1].value, 20);
});

test("accepts observation coverage with lastTrustedLedger and missingIntervals", () => {
  assert.equal(
    isPortfolioPerformanceResponse({
      points: [
        { timestamp: 1_800_000_000_000, value: 0 },
        { timestamp: 1_800_000_300_000, value: 4.5 },
      ],
      settled: 2,
      cache: CACHE,
      coverage: {
        lastTrustedLedger: 123_456,
        missingIntervals: [
          {
            startTimestamp: 1_800_000_060_000,
            endTimestamp: 1_800_000_180_000,
            reason: "indexer lag",
          },
        ],
      },
    }),
    true,
  );

  assert.equal(
    isPerformanceObservationCoverage({
      lastTrustedLedger: null,
      missingIntervals: [],
    }),
    true,
  );
});

test("rejects malformed observation coverage rather than silently accepting it", () => {
  for (const badCoverage of [
    { lastTrustedLedger: -1, missingIntervals: [] },
    { lastTrustedLedger: 12.5, missingIntervals: [] },
    { lastTrustedLedger: "123", missingIntervals: [] },
    { lastTrustedLedger: 100, missingIntervals: "none" },
    {
      lastTrustedLedger: 100,
      missingIntervals: [{ startTimestamp: 200, endTimestamp: 100 }],
    },
    {
      lastTrustedLedger: 100,
      missingIntervals: [{ startTimestamp: 0, endTimestamp: 100 }],
    },
    {
      lastTrustedLedger: 100,
      missingIntervals: [{ startTimestamp: 100, endTimestamp: 200, reason: 42 }],
    },
  ]) {
    assert.equal(
      isPortfolioPerformanceResponse({
        points: [],
        settled: 0,
        cache: CACHE,
        coverage: badCoverage,
      }),
      false,
    );
  }
});

test("parseTrustedLedger accepts non-negative integers and fails closed on invalid input", () => {
  assert.equal(parseTrustedLedger("543210"), 543_210);
  assert.equal(parseTrustedLedger(" 0 "), 0);
  assert.equal(parseTrustedLedger(99), 99);
  assert.equal(parseTrustedLedger(null), null);
  assert.equal(parseTrustedLedger(undefined), null);
  assert.equal(parseTrustedLedger(""), null);
  assert.equal(parseTrustedLedger("-5"), null);
  assert.equal(parseTrustedLedger("12.34"), null);
  assert.equal(parseTrustedLedger("abc"), null);
  assert.equal(parseTrustedLedger(-1), null);
  assert.equal(parseTrustedLedger(Number.NaN), null);
});

test("normalizeMissingIntervals sorts and merges overlapping intervals", () => {
  const merged = normalizeMissingIntervals([
    { startTimestamp: 300, endTimestamp: 400, reason: "late" },
    { startTimestamp: 100, endTimestamp: 200, reason: "first" },
    { startTimestamp: 180, endTimestamp: 250 },
  ]);
  assert.deepEqual(merged, [
    { startTimestamp: 100, endTimestamp: 250, reason: "first" },
    { startTimestamp: 300, endTimestamp: 400, reason: "late" },
  ]);
});

test("splitPointsByMissingIntervals breaks the line across gaps while preserving verified zero performance", () => {
  const verifiedZeroSeries = [
    { timestamp: 1_000, value: 0 },
    { timestamp: 2_000, value: 0 },
    { timestamp: 3_000, value: 0 },
  ];
  // Verified zero performance with no missing intervals remains one continuous segment.
  assert.deepEqual(splitPointsByMissingIntervals(verifiedZeroSeries, []), [
    verifiedZeroSeries,
  ]);

  // A missing interval between 1_500 and 2_500 splits the series into separate observed segments.
  const gappedSeries = [
    { timestamp: 1_000, value: 1.5 },
    { timestamp: 1_400, value: 2.0 },
    { timestamp: 2_600, value: 0 },
    { timestamp: 3_000, value: 3.0 },
  ];
  assert.deepEqual(
    splitPointsByMissingIntervals(gappedSeries, [
      { startTimestamp: 1_500, endTimestamp: 2_500, reason: "unobserved gap" },
    ]),
    [
      [
        { timestamp: 1_000, value: 1.5 },
        { timestamp: 1_400, value: 2.0 },
      ],
      [
        { timestamp: 2_600, value: 0 },
        { timestamp: 3_000, value: 3.0 },
      ],
    ],
  );
});

test("formatTrustedLedger formats ledger numbers and unavailable fallback", () => {
  assert.equal(formatTrustedLedger(1_234_567), "#1,234,567");
  assert.equal(formatTrustedLedger(0), "#0");
  assert.equal(formatTrustedLedger(null), "unavailable");
  assert.equal(formatTrustedLedger(undefined), "unavailable");
});
