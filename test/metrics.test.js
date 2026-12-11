const test = require("node:test");
const assert = require("node:assert/strict");
const { THRESHOLDS, comparisonWindows, percentChange, periodMetrics, buildSummary } = require("../src/metrics");

const row = (date, overrides = {}) => ({ service: "search", date, requests: 10000, errors: 50, p95_ms: 250, cost_usd: 10, ...overrides });

test("weighted error rate and cost per million use their correct denominators", () => {
  const records = [row("2026-01-01", { requests: 100, errors: 10, cost_usd: 2 }), row("2026-01-02", { requests: 900, errors: 9, cost_usd: null })];
  const metrics = periodMetrics(records);
  assert.equal(metrics.errorRate, 19 / 1000);
  assert.equal(metrics.totalSpend, 2);
  assert.equal(metrics.costPerMillion, 20000);
  assert.equal(metrics.unavailableCostCount, 1);
});

test("comparison uses the full selected range when prior data exists", () => {
  const priorRows = Array.from({ length: 7 }, (_, index) => ({ date: `2026-10-${String(17 + index).padStart(2, "0")}` }));
  assert.deepEqual(comparisonWindows("2026-10-24", "2026-10-30", priorRows), {
    mode: "same-length-prior",
    focus: { from: "2026-10-24", to: "2026-10-30" },
    current: { from: "2026-10-24", to: "2026-10-30" },
    previous: { from: "2026-10-17", to: "2026-10-23" },
    trendAvailable: true,
    days: 7,
  });
});

test("comparison falls back to halves only without preceding data; short ranges need prior data", () => {
  const half = comparisonWindows("2026-10-01", "2026-10-09", []);
  assert.equal(half.mode, "halves-fallback");
  assert.deepEqual(half.focus, { from: "2026-10-01", to: "2026-10-09" });
  assert.deepEqual(half.previous, { from: "2026-10-01", to: "2026-10-04" });
  assert.deepEqual(half.current, { from: "2026-10-06", to: "2026-10-09" });
  assert.deepEqual(half.skipped, ["2026-10-05"]);
  assert.equal(comparisonWindows("2026-10-01", "2026-10-03", []).trendAvailable, false);
  assert.equal(comparisonWindows("2026-10-01", "2026-10-03", [{ date: "2026-09-29" }]).trendAvailable, true);
});

test("percentage change is omitted for zero or missing baselines", () => {
  assert.equal(percentChange(10, 0), null);
  assert.equal(percentChange(10, null), null);
  assert.equal(percentChange(15, 10), 50);
});

test("thresholds are defined together and include the approved rules", () => {
  assert.equal(THRESHOLDS.errorRate.criticalAbsolute, 0.02);
  assert.equal(THRESHOLDS.errorRate.criticalRelativePct, 100);
  assert.equal(THRESHOLDS.errorRate.criticalRelativeMin, 0.01);
  assert.equal(THRESHOLDS.errorRate.warningAbsolute, 0.01);
  assert.equal(THRESHOLDS.errorRate.warningRelativePct, 40);
  assert.equal(THRESHOLDS.errorRate.warningRelativeMin, 0.005);
  assert.equal(THRESHOLDS.p95Ms.criticalAbsolute, 1000);
  assert.equal(THRESHOLDS.p95Ms.criticalRelativePct, 100);
  assert.equal(THRESHOLDS.p95Ms.criticalRelativeMin, 300);
  assert.equal(THRESHOLDS.p95Ms.warningAbsolute, 800);
  assert.equal(THRESHOLDS.p95Ms.warningRelativePct, 40);
  assert.equal(THRESHOLDS.costPerMillion.warningRelativePct, 25);
});

test("error-rate insight applies combined relative and absolute rules", () => {
  const records = [
    row("2026-10-01", { errors: 50, p95_ms: 250 }),
    row("2026-10-02", { errors: 50, p95_ms: 250 }),
    row("2026-10-03", { errors: 100, p95_ms: 250 }),
    row("2026-10-04", { errors: 100, p95_ms: 250 }),
  ];
  const summary = buildSummary(records, { from: "2026-10-01", to: "2026-10-04" });
  assert.equal(summary.services[0].status, "Watch");
  assert.match(summary.insights[0].message, /error rate is 0\.75%/);
  assert.match(summary.insights[0].message, /up 100%/);
});

test("tiny error-rate bases do not trigger the relative critical or warning rules", () => {
  const records = [
    row("2026-10-01", { requests: 10000, errors: 1, p95_ms: 100 }),
    row("2026-10-02", { requests: 10000, errors: 1, p95_ms: 100 }),
    row("2026-10-03", { requests: 10000, errors: 40, p95_ms: 100 }),
    row("2026-10-04", { requests: 10000, errors: 40, p95_ms: 100 }),
  ];
  const summary = buildSummary(records, { from: "2026-10-01", to: "2026-10-04" });
  assert.equal(summary.services[0].errorRate, 0.00205);
  assert.equal(summary.services[0].status, "Healthy");
  assert.equal(summary.services[0].insight, null);
});

test("a material but sub-critical error-rate increase is Watch", () => {
  const records = [
    row("2026-10-01", { requests: 10000, errors: 50, p95_ms: 100 }),
    row("2026-10-02", { requests: 10000, errors: 50, p95_ms: 100 }),
    row("2026-10-03", { requests: 10000, errors: 70, p95_ms: 100 }),
    row("2026-10-04", { requests: 10000, errors: 70, p95_ms: 100 }),
  ];
  const summary = buildSummary(records, { from: "2026-10-01", to: "2026-10-04" });
  assert.equal(summary.services[0].status, "Watch");
  assert.match(summary.services[0].insight.message, /error rate is 0\.60%, up 40%/);
});

test("p95 and cost-per-million thresholds create the expected service states", () => {
  const p95Records = [
    row("2026-10-01", { errors: 10, p95_ms: 250 }),
    row("2026-10-02", { errors: 10, p95_ms: 250 }),
    row("2026-10-03", { errors: 10, p95_ms: 500 }),
    row("2026-10-04", { errors: 10, p95_ms: 500 }),
  ];
  const p95Summary = buildSummary(p95Records, { from: "2026-10-01", to: "2026-10-04" });
  assert.equal(p95Summary.services[0].status, "Critical");
  assert.match(p95Summary.services[0].insight.message, /average daily p95 is 375 ms, up 100%/);

  const costRecords = [
    row("2026-10-01", { cost_usd: 10, p95_ms: 100 }),
    row("2026-10-02", { cost_usd: 10, p95_ms: 100 }),
    row("2026-10-03", { cost_usd: 13, p95_ms: 100 }),
    row("2026-10-04", { cost_usd: 13, p95_ms: 100 }),
  ];
  const costSummary = buildSummary(costRecords, { from: "2026-10-01", to: "2026-10-04" });
  assert.equal(costSummary.services[0].status, "Watch");
  assert.match(costSummary.services[0].insight.message, /cost per 1M requests rose 30%/);
});

test("search outlier incident contributes critical insight, not a data-quality issue", () => {
  const { cleanData } = require("../src/clean");
  const raw = require("../data/service-usage.json");
  const clean = cleanData(raw);
  const summary = buildSummary(clean.records);
  const search = summary.insights.find((insight) => insight.service === "search");
  assert.equal(search.severity, "Critical");
  assert.match(search.message, /30-day IQR range/);
  assert.equal(clean.issues.some((issue) => /outlier/i.test(issue.title)), false);
});

test("default view uses the full Oct 24–30 range against Oct 17–23", () => {
  const { cleanData } = require("../src/clean");
  const raw = require("../data/service-usage.json");
  const clean = cleanData(raw);
  const summary = buildSummary(clean.records);
  const search = summary.services.find((service) => service.service === "search");
  assert.deepEqual(summary.focusWindow, { from: "2026-10-24", to: "2026-10-30" });
  assert.deepEqual(summary.comparison.previous, { from: "2026-10-17", to: "2026-10-23" });
  assert.equal(search.requests, 1564182);
  assert.equal(search.errors, 42156);
  assert.equal(search.errorRate, 42156 / 1564182);
  assert.equal(search.previousRequests, 1605568);
  assert.equal(search.previousErrors, 13495);
  assert.equal(search.previousErrorRate, 13495 / 1605568);
  assert.equal(Math.round(search.averageP95Ms), 1059);
  assert.equal(Math.round(search.previousAverageP95Ms), 331);
});
