const DAY_MS = 24 * 60 * 60 * 1000;

const THRESHOLDS = Object.freeze({
  errorRate: Object.freeze({
    criticalAbsolute: 0.02,
    criticalRelativePct: 100,
    criticalRelativeMin: 0.01,
    warningAbsolute: 0.01,
    warningRelativePct: 40,
    warningRelativeMin: 0.005,
  }),
  p95Ms: Object.freeze({
    criticalAbsolute: 1000,
    criticalRelativePct: 100,
    criticalRelativeMin: 300,
    warningAbsolute: 800,
    warningRelativePct: 40,
  }),
  costPerMillion: Object.freeze({ warningRelativePct: 25 }),
});

function dateToDay(date) {
  return Math.floor(Date.parse(`${date}T00:00:00Z`) / DAY_MS);
}

function dayToDate(day) {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

function comparisonWindows(from, to, availableRecords = []) {
  const start = dateToDay(from);
  const end = dateToDay(to);
  const days = end - start + 1;
  const focus = { from, to };
  const previousRange = { from: dayToDate(start - days), to: dayToDate(start - 1) };
  const hasPriorData = availableRecords.some((row) => inWindow(row, previousRange));
  if (hasPriorData) {
    return { mode: "same-length-prior", focus, current: focus, previous: previousRange, trendAvailable: true, days };
  }
  if (days < 4) return { mode: "none", focus, current: focus, previous: null, trendAvailable: false, days };

  const half = Math.floor(days / 2);
  const current = { from: dayToDate(end - half + 1), to };
  const previous = { from, to: dayToDate(start + half - 1) };
  const skipped = days % 2 ? [dayToDate(start + half)] : [];
  return { mode: "halves-fallback", focus, current, previous, trendAvailable: true, days, skipped };
}

function inWindow(row, window) {
  return !!window && row.date >= window.from && row.date <= window.to;
}

function sum(records, field) {
  return records.reduce((total, row) => total + (Number.isFinite(row[field]) ? row[field] : 0), 0);
}

function percentChange(current, previous) {
  if (!Number.isFinite(current) || !Number.isFinite(previous) || previous <= 0) return null;
  return ((current - previous) / previous) * 100;
}

function periodMetrics(records) {
  const requests = sum(records, "requests");
  const errors = sum(records, "errors");
  const latencyRows = records.filter((row) => Number.isFinite(row.p95_ms));
  const costRows = records.filter((row) => Number.isFinite(row.cost_usd) && row.cost_usd >= 0 && Number.isFinite(row.requests));
  const totalSpend = costRows.length ? sum(costRows, "cost_usd") : null;
  const costRequests = sum(costRows, "requests");
  return {
    records: records.length,
    requests,
    errors,
    errorRate: requests > 0 ? errors / requests : null,
    averageP95Ms: latencyRows.length ? sum(latencyRows, "p95_ms") / latencyRows.length : null,
    totalSpend,
    costPerMillion: costRequests > 0 && totalSpend !== null ? (totalSpend / costRequests) * 1_000_000 : null,
    unavailableCostCount: records.filter((row) => !Number.isFinite(row.cost_usd) || row.cost_usd < 0).length,
    peakP95: latencyRows.reduce((peak, row) => !peak || row.p95_ms > peak.valueMs
      ? { valueMs: row.p95_ms, service: row.service, date: row.date }
      : peak, null),
  };
}

function quantile(sorted, p) {
  const index = (sorted.length - 1) * p;
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (index - lower);
}

function findIncidentOutliers(allRecords, selectedWindow) {
  const outliers = [];
  const services = [...new Set(allRecords.map((row) => row.service))];
  for (const service of services) {
    for (const field of ["errors", "p95_ms"]) {
      const values = allRecords.filter((row) => row.service === service && Number.isFinite(row[field])).map((row) => row[field]).sort((a, b) => a - b);
      if (values.length < 4) continue;
      const q1 = quantile(values, 0.25);
      const q3 = quantile(values, 0.75);
      const spread = q3 - q1;
      const lower = q1 - 1.5 * spread;
      const upper = q3 + 1.5 * spread;
      for (const row of allRecords) {
        if (row.service === service && Number.isFinite(row[field]) && (row[field] < lower || row[field] > upper) && inWindow(row, selectedWindow)) {
          outliers.push({ service, field, date: row.date, value: row[field], upperBound: upper });
        }
      }
    }
  }
  return outliers;
}

function servicePeriod(records, service, window) {
  return periodMetrics(records.filter((row) => row.service === service && inWindow(row, window)));
}

function changeLabel(current, previous) {
  const change = percentChange(current, previous);
  if (change === null) return "";
  const sign = change > 0 ? "up" : change < 0 ? "down" : "unchanged";
  return `, ${sign} ${Math.abs(change).toFixed(0)}% versus the prior period`;
}

function assessService(service, current, trendCurrent, previous, outliers) {
  const label = service.charAt(0).toUpperCase() + service.slice(1);
  const reasons = [];
  let severity = "Healthy";
  const rateChange = percentChange(trendCurrent.errorRate, previous.errorRate);
  const p95Change = percentChange(trendCurrent.averageP95Ms, previous.averageP95Ms);
  const costChange = percentChange(trendCurrent.costPerMillion, previous.costPerMillion);
  const setSeverity = (value) => {
    if (value === "Critical" || (value === "Watch" && severity === "Healthy")) severity = value;
  };

  if (current.errorRate !== null) {
    const critical = current.errorRate >= THRESHOLDS.errorRate.criticalAbsolute
      || (rateChange !== null && rateChange >= THRESHOLDS.errorRate.criticalRelativePct && current.errorRate >= THRESHOLDS.errorRate.criticalRelativeMin);
    const warning = current.errorRate >= THRESHOLDS.errorRate.warningAbsolute
      || (rateChange !== null && rateChange >= THRESHOLDS.errorRate.warningRelativePct && current.errorRate >= THRESHOLDS.errorRate.warningRelativeMin);
    if (critical) {
      setSeverity("Critical");
      reasons.push(`${label} error rate is ${(current.errorRate * 100).toFixed(2)}%${changeLabel(trendCurrent.errorRate, previous.errorRate)}.`);
    } else if (warning) {
      setSeverity("Watch");
      reasons.push(`${label} error rate is ${(current.errorRate * 100).toFixed(2)}%${changeLabel(trendCurrent.errorRate, previous.errorRate)}.`);
    }
  }

  if (current.averageP95Ms !== null) {
    const critical = current.averageP95Ms >= THRESHOLDS.p95Ms.criticalAbsolute
      || (p95Change !== null && p95Change >= THRESHOLDS.p95Ms.criticalRelativePct && current.averageP95Ms >= THRESHOLDS.p95Ms.criticalRelativeMin);
    const warning = current.averageP95Ms >= THRESHOLDS.p95Ms.warningAbsolute
      || (p95Change !== null && p95Change >= THRESHOLDS.p95Ms.warningRelativePct);
    if (critical) {
      setSeverity("Critical");
      reasons.push(`${label} average daily p95 is ${Math.round(current.averageP95Ms).toLocaleString("en-US")} ms${changeLabel(trendCurrent.averageP95Ms, previous.averageP95Ms)}.`);
    } else if (warning) {
      setSeverity("Watch");
      reasons.push(`${label} average daily p95 is ${Math.round(current.averageP95Ms).toLocaleString("en-US")} ms${changeLabel(trendCurrent.averageP95Ms, previous.averageP95Ms)}.`);
    }
  }

  if (costChange !== null && costChange >= THRESHOLDS.costPerMillion.warningRelativePct) {
    setSeverity("Watch");
    reasons.push(`${label} cost per 1M requests rose ${costChange.toFixed(0)}% versus the prior period.`);
  }

  const serviceOutliers = outliers.filter((item) => item.service === service);
  if (serviceOutliers.length) {
    setSeverity("Critical");
    const byField = new Map();
    for (const item of serviceOutliers) byField.set(item.field, [...(byField.get(item.field) || []), item]);
    for (const [field, items] of byField) {
      const dates = items.map((item) => item.date).sort();
      const label = field === "p95_ms" ? "p95 latency" : "error counts";
      reasons.push(`${label[0].toUpperCase()}${label.slice(1)} exceeded this service's 30-day IQR range on ${items.length} day${items.length === 1 ? "" : "s"} (${dates[0]}${dates.length > 1 ? ` to ${dates.at(-1)}` : ""}).`);
    }
  }

  if (!current.records) {
    setSeverity("Watch");
    reasons.push(`${label} has no usable rows in the selected period.`);
  }

  return {
    service,
    status: severity,
    requests: current.requests,
    errors: current.errors,
    errorRate: current.errorRate,
    errorRateChangePct: rateChange,
    previousErrorRate: previous.errorRate,
    previousRequests: previous.requests,
    previousErrors: previous.errors,
    averageP95Ms: current.averageP95Ms,
    previousAverageP95Ms: previous.averageP95Ms,
    peakP95Ms: current.peakP95?.valueMs ?? null,
    peakP95Date: current.peakP95?.date ?? null,
    totalSpend: current.totalSpend,
    costPerMillion: current.costPerMillion,
    costPerMillionChangePct: costChange,
    unavailableCostCount: current.unavailableCostCount,
    insight: reasons.length ? { severity, title: `${label} needs attention`, message: reasons.join(" "), service } : null,
  };
}

function buildSummary(records, options = {}) {
  const allRecords = records;
  const maxDate = allRecords.reduce((latest, row) => row.date > latest ? row.date : latest, "");
  if (!maxDate) return { latestDate: null, metrics: null, services: [], insights: [], needsAttention: { critical: 0, watch: 0, total: 0 } };

  const from = options.from || dayToDate(dateToDay(maxDate) - 6);
  const to = options.to || maxDate;
  const serviceFilter = options.service ? String(options.service).toLowerCase() : null;
  const datasetServices = [...new Set(allRecords.map((row) => row.service))].sort();
  const selectedServices = serviceFilter ? [serviceFilter] : datasetServices;
  const windows = comparisonWindows(from, to, allRecords);
  const visibleRecords = allRecords.filter((row) => (!serviceFilter || row.service === serviceFilter) && inWindow(row, windows.focus));
  const trendCurrentRecords = allRecords.filter((row) => (!serviceFilter || row.service === serviceFilter) && inWindow(row, windows.current));
  const previousRecords = windows.previous
    ? allRecords.filter((row) => (!serviceFilter || row.service === serviceFilter) && inWindow(row, windows.previous))
    : [];
  const currentOverall = periodMetrics(visibleRecords);
  const trendCurrentOverall = periodMetrics(trendCurrentRecords);
  const previousOverall = periodMetrics(previousRecords);
  const selectedUnavailableCostCount = allRecords.filter((row) => (!serviceFilter || row.service === serviceFilter)
    && row.date >= from && row.date <= to && (!Number.isFinite(row.cost_usd) || row.cost_usd < 0)).length;
  const outliers = findIncidentOutliers(allRecords.filter((row) => !serviceFilter || row.service === serviceFilter), windows.focus);
  const serviceMetrics = selectedServices.map((service) => {
    const current = servicePeriod(allRecords, service, windows.focus);
    const trendCurrent = servicePeriod(allRecords, service, windows.current);
    const previous = windows.previous ? servicePeriod(allRecords, service, windows.previous) : periodMetrics([]);
    return assessService(service, current, trendCurrent, previous, outliers);
  });
  const insights = serviceMetrics.map((item) => item.insight).filter(Boolean).sort((a, b) => {
    const order = { Critical: 0, Watch: 1, Healthy: 2 };
    return order[a.severity] - order[b.severity] || a.service.localeCompare(b.service);
  });
  const critical = serviceMetrics.filter((item) => item.status === "Critical").length;
  const watch = serviceMetrics.filter((item) => item.status === "Watch").length;
  const peakChange = percentChange(trendCurrentOverall.peakP95?.valueMs, previousOverall.peakP95?.valueMs);
  const metrics = {
    errorRate: currentOverall.errorRate,
    errorRateChangePct: windows.trendAvailable ? percentChange(trendCurrentOverall.errorRate, previousOverall.errorRate) : null,
    peakP95: currentOverall.peakP95,
    peakP95ChangePct: windows.trendAvailable ? peakChange : null,
    totalSpend: currentOverall.totalSpend,
    totalSpendChangePct: windows.trendAvailable ? percentChange(trendCurrentOverall.totalSpend, previousOverall.totalSpend) : null,
    costPerMillion: currentOverall.costPerMillion,
    costPerMillionChangePct: windows.trendAvailable ? percentChange(trendCurrentOverall.costPerMillion, previousOverall.costPerMillion) : null,
    unavailableCostCount: selectedUnavailableCostCount,
    requests: currentOverall.requests,
    errors: currentOverall.errors,
  };
  return {
    latestDate: maxDate,
    selected: { service: serviceFilter || "all", from, to },
    focusWindow: windows.focus,
    comparison: { mode: windows.mode, current: windows.current, previous: windows.previous, focus: windows.focus, trendAvailable: windows.trendAvailable, skippedDates: windows.skipped || [] },
    metrics,
    services: serviceMetrics,
    insights,
    outliers,
    needsAttention: { critical, watch, total: critical + watch },
  };
}

module.exports = { THRESHOLDS, comparisonWindows, percentChange, periodMetrics, findIncidentOutliers, buildSummary };
