const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { cleanData } = require("../src/clean");
const { buildSummary, periodMetrics } = require("../src/metrics");

const realPath = path.join(__dirname, "..", "data", "service-usage.json");
const realRaw = JSON.parse(fs.readFileSync(realPath, "utf8"));
const row = (overrides = {}) => ({ service: "alpha", date: "2026-01-01", region: "ap-south-1", requests: 100, errors: 2, p95_ms: 100, cost_usd: 1, ...overrides });
const getIssue = (result, code) => result.issues.find((issue) => issue.code === code);

test("cleanData rejects a non-array input", () => {
  assert.throws(() => cleanData({}), /expects an array/);
});

test("cleanData does not mutate its input", () => {
  const input = [row({ service: " Alpha ", requests: "100" })];
  const before = structuredClone(input);
  cleanData(input);
  assert.deepEqual(input, before);
});

test("cleanData logs malformed rows and missing required fields", () => {
  const result = cleanData([null, row({ service: "" }), row({ date: undefined })]);
  assert.equal(getIssue(result, "malformed-record").count, 1);
  assert.equal(getIssue(result, "missing-required").count, 2);
  assert.equal(result.records.length, 0);
});

test("cleanData normalizes services, ISO timestamps, and numeric strings", () => {
  const result = cleanData([row({ service: " Alpha ", date: "2026-01-01T10:00:00Z", requests: "100", errors: "2", cost_usd: "1.25" })]);
  assert.deepEqual(result.records[0], { service: "alpha", date: "2026-01-01", region: "ap-south-1", requests: 100, errors: 2, p95_ms: 100, cost_usd: 1.25 });
  assert.equal(getIssue(result, "normalized-date").count, 1);
  assert.equal(getIssue(result, "numeric-string").count, 3);
  assert.equal(getIssue(result, "normalized-service").count, 1);
});

test("cleanData logs mixed ISO date formats and unavailable region values", () => {
  const result = cleanData([row({ region: null }), row({ date: "2026-01-02T12:00:00Z", region: 42 })]);
  assert.equal(getIssue(result, "mixed-date-formats").count, 2);
  assert.equal(getIssue(result, "unavailable-region").count, 2);
  assert.equal(result.records.every((record) => record.region === null), true);
});

test("cleanData drops invalid dates and dates outside the densest 30-day window", () => {
  const invalid = cleanData([row({ date: "2026-02-30" })]);
  assert.equal(invalid.records.length, 0);
  assert.equal(getIssue(invalid, "invalid-date").count, 1);

  const month = Array.from({ length: 31 }, (_, index) => row({ date: new Date(Date.UTC(2026, 0, index + 1)).toISOString().slice(0, 10) }));
  const ranged = cleanData(month);
  assert.equal(ranged.records.length, 30);
  assert.equal(getIssue(ranged, "out-of-range-date").count, 1);
});

test("cleanData drops impossible request/error counts", () => {
  const result = cleanData([row({ errors: 101 }), row({ date: "2026-01-02", requests: -1, errors: 0 })]);
  assert.equal(result.records.length, 0);
  assert.equal(getIssue(result, "invalid-core-metrics").count, 2);
});

test("cleanData makes unusable latency and cost fields null but preserves other metrics", () => {
  const result = cleanData([row({ p95_ms: -5, cost_usd: -12 })]);
  assert.equal(result.records.length, 1);
  assert.equal(result.records[0].p95_ms, null);
  assert.equal(result.records[0].cost_usd, null);
  assert.equal(getIssue(result, "invalid-latency").count, 1);
  assert.equal(getIssue(result, "invalid-cost").count, 1);
});

test("cleanData logs null latency and missing cost values", () => {
  const result = cleanData([row({ p95_ms: null, cost_usd: null })]);
  assert.equal(getIssue(result, "invalid-latency").count, 1);
  assert.equal(getIssue(result, "invalid-cost").count, 1);
});

test("cleanData drops exact and conflicting duplicate service-days", () => {
  const exact = row();
  const exactResult = cleanData([exact, { ...exact }]);
  assert.equal(exactResult.records.length, 1);
  assert.equal(getIssue(exactResult, "duplicate-exact").count, 1);

  const conflictResult = cleanData([row(), row({ errors: 3, cost_usd: 2 })]);
  assert.equal(conflictResult.records.length, 1);
  assert.equal(getIssue(conflictResult, "duplicate-service-date").count, 1);
});

test("cleanData quarantines a row matching a missing web-gateway day without reattributing it", () => {
  const gateway1 = row({ service: "web-gateway", date: "2026-01-01", requests: 580000, errors: 500, p95_ms: 44, cost_usd: 145 });
  const gateway3 = row({ service: "web-gateway", date: "2026-01-03", requests: 600000, errors: 520, p95_ms: 48, cost_usd: 150 });
  const payment = row({ service: "payments-api", date: "2026-01-02", requests: 95000, errors: 450, p95_ms: 180, cost_usd: 95 });
  const candidate = row({ service: "Payments-API", date: "2026-01-02", requests: 590000, errors: 700, p95_ms: 46, cost_usd: 147 });
  const result = cleanData([gateway1, gateway3, payment, candidate]);
  const quarantine = getIssue(result, "likely-misattributed-row");
  assert.equal(quarantine.count, 1);
  assert.match(quarantine.title, /Likely misattributed web-gateway row/);
  assert.match(quarantine.details[0].evidence, /No service reassignment was made/);
  assert.equal(result.records.some((record) => record.date === "2026-01-02" && record.service === "web-gateway"), false);
  assert.equal(result.records.some((record) => record.date === "2026-01-02" && record.service === "payments-api"), true);
  assert.equal(getIssue(result, "missing-service-day").details.some((gap) => gap.service === "web-gateway" && gap.date === "2026-01-02"), true);
});

test("cleanData reports missing service-days and does not synthesize rows", () => {
  const result = cleanData([row({ date: "2026-01-01" }), row({ date: "2026-01-03" })]);
  assert.equal(result.records.length, 2);
  assert.deepEqual(getIssue(result, "missing-service-day").details, [{ service: "alpha", date: "2026-01-02" }]);
});

test("cleanData keeps IQR outliers out of the data-quality log", () => {
  const rows = Array.from({ length: 8 }, (_, index) => row({ date: new Date(Date.UTC(2026, 0, index + 1)).toISOString().slice(0, 10), errors: index === 7 ? 50 : 2 }));
  const result = cleanData(rows);
  assert.equal(result.records.length, 8);
  assert.equal(result.issues.some((issue) => /outlier/i.test(issue.title)), false);
});

test("integration: real data has 8 services, 239 usable rows, and the expected quarantine", () => {
  const result = cleanData(realRaw);
  assert.equal(new Set(result.records.map((record) => record.service)).size, 8);
  assert.equal(result.records.length, 239);
  assert.equal(result.records.filter((record) => record.service === "web-gateway").length, 29);
  assert.equal(result.records.some((record) => record.service === "web-gateway" && record.date === "2026-10-19"), false);
  assert.equal(result.records.some((record) => record.service === "payments-api" && record.date === "2026-10-19" && record.requests === 588035), false);
  assert.equal(getIssue(result, "likely-misattributed-row").count, 1);
  assert.equal(getIssue(result, "missing-service-day").details.some((gap) => gap.service === "web-gateway" && gap.date === "2026-10-19"), true);
  assert.equal(result.records.some((record) => Number.isFinite(record.cost_usd) && record.cost_usd < 0), false);
  assert.equal(result.records.find((record) => record.service === "search" && record.date === "2026-10-09").cost_usd, null);
  const expectedSpend = result.records.reduce((sum, record) => sum + (Number.isFinite(record.cost_usd) ? record.cost_usd : 0), 0);
  assert.equal(periodMetrics(result.records).totalSpend, expectedSpend);
  const summary = buildSummary(result.records);
  assert.equal(summary.latestDate, "2026-10-30");
  assert.equal(summary.services.find((service) => service.service === "search").status, "Critical");
  assert.equal(summary.insights.some((insight) => insight.service === "search" && insight.severity === "Critical"), true);
  assert.equal(buildSummary(result.records, { from: "2026-10-01", to: "2026-10-30" }).metrics.unavailableCostCount, 1);
});
