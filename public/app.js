const state = {
  services: [],
  summary: null,
  usage: [],
  quality: [],
  dailyChart: null,
  serviceChart: null,
  sortBy: "service",
  sortDirection: 1,
};

const $ = (selector) => document.querySelector(selector);
const formatInteger = (value) => Number.isFinite(value) ? new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(value) : "—";
const formatCurrency = (value, digits = 2) => Number.isFinite(value) ? new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: digits, minimumFractionDigits: digits }).format(value) : "—";
const formatRate = (value) => Number.isFinite(value) ? `${(value * 100).toFixed(2)}%` : "—";
const formatDate = (date) => {
  if (!date) return "—";
  const [year, month, day] = date.split("-").map(Number);
  return new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }).format(new Date(Date.UTC(year, month - 1, day)));
};

function selectedFilters() {
  return {
    service: $("#service-filter").value,
    from: $("#from-filter").value,
    to: $("#to-filter").value,
  };
}

function updateUrl(filters) {
  const params = new URLSearchParams();
  if (filters.service && filters.service !== "all") params.set("service", filters.service);
  if (filters.from) params.set("from", filters.from);
  if (filters.to) params.set("to", filters.to);
  const query = params.toString();
  history.replaceState(null, "", query ? `${location.pathname}?${query}` : location.pathname);
}

function setTrend(element, change, higherIsBad = true, trendAvailable = true) {
  element.className = "trend muted";
  if (!trendAvailable) {
    element.textContent = "No trend for ranges under 4 days";
    return;
  }
  if (!Number.isFinite(change)) {
    element.textContent = "No comparable prior value";
    return;
  }
  const direction = change > 0 ? "up" : change < 0 ? "down" : "flat";
  const arrow = direction === "up" ? "↑" : direction === "down" ? "↓" : "→";
  const tone = change === 0 ? "flat" : (change > 0) === higherIsBad ? "up-bad" : direction === "up" ? "up-good" : "down-good";
  element.className = `trend ${tone}`;
  element.textContent = `${arrow} ${Math.abs(change).toFixed(1)}% vs prior period`;
}

async function api(path, filters) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters || {})) if (value && value !== "all") params.set(key, value);
  const url = params.size ? `${path}?${params}` : path;
  const response = await fetch(url, { headers: { Accept: "application/json" } });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload?.error?.message || `Request failed (${response.status})`);
  return payload;
}

function renderInsights(summary) {
  const list = $("#insights-list");
  const { critical, watch, total } = summary.needsAttention;
  $("#attention-count").textContent = `${critical} Critical · ${watch} Watch`;
  const stateLabel = $("#attention-state");
  stateLabel.className = `attention-state${total ? " has-alerts" : ""}`;
  stateLabel.textContent = total ? `${total} service${total === 1 ? "" : "s"} need review` : "All clear";
  if (!summary.insights.length) {
    list.innerHTML = '<div class="all-healthy"><span class="checkmark" aria-hidden="true">✓</span><span>No service signals crossed the current thresholds.</span></div>';
    return;
  }
  list.replaceChildren(...summary.insights.map((insight) => {
    const item = document.createElement("article");
    item.className = `insight-item ${insight.severity.toLowerCase()}`;
    const severity = document.createElement("span");
    severity.className = `severity-label ${insight.severity.toLowerCase()}`;
    severity.textContent = insight.severity;
    const content = document.createElement("div");
    const title = document.createElement("p");
    title.className = "insight-title";
    title.textContent = insight.title;
    const message = document.createElement("p");
    message.className = "insight-message";
    message.textContent = insight.message;
    content.append(title, message);
    item.append(severity, content);
    return item;
  }));
}

function renderKpis(summary) {
  const metrics = summary.metrics;
  $("#kpi-error-rate").textContent = formatRate(metrics.errorRate);
  setTrend($("#trend-error-rate"), metrics.errorRateChangePct, true, summary.comparison.trendAvailable);
  if (metrics.peakP95) {
    $("#kpi-p95").textContent = `${formatInteger(metrics.peakP95.valueMs)} ms`;
    $("#kpi-p95-service").textContent = `${metrics.peakP95.service} · ${formatDate(metrics.peakP95.date)}`;
  } else {
    $("#kpi-p95").textContent = "No latency values";
    $("#kpi-p95-service").textContent = "";
  }
  setTrend($("#trend-p95"), metrics.peakP95ChangePct, true, summary.comparison.trendAvailable);
  $("#kpi-spend").textContent = formatCurrency(metrics.totalSpend);
  $("#kpi-cost-unit").textContent = Number.isFinite(metrics.costPerMillion) ? `${formatCurrency(metrics.costPerMillion, 0)}` : "—";
  setTrend($("#trend-spend"), metrics.totalSpendChangePct, true, summary.comparison.trendAvailable);
  setTrend($("#trend-cost-unit"), metrics.costPerMillionChangePct, true, summary.comparison.trendAvailable);
  const count = metrics.unavailableCostCount;
  $("#spend-note").textContent = count
    ? `Excludes ${count} unavailable cost value${count === 1 ? "" : "s"} in the selected range.`
    : "Cost per 1M uses only rows with an available cost.";
  const focus = summary.focusWindow;
  $("#trend-range-label").textContent = `Selected ${formatDate(summary.selected.from)} – ${formatDate(summary.selected.to)}`;
  $("#service-chart-range-label").textContent = `${formatDate(focus.from)} – ${formatDate(focus.to)} · lower is better`;
  const comparison = summary.comparison;
  $("#table-window-note").textContent = comparison.trendAvailable
    ? comparison.mode === "halves-fallback"
      ? `KPI, table, and status values use the full selected range (${formatDate(summary.focusWindow.from)}–${formatDate(summary.focusWindow.to)}). With no earlier data, trends compare the selected range's two halves. Charts use the selected range.`
      : `KPI, table, and status values use ${formatDate(summary.focusWindow.from)}–${formatDate(summary.focusWindow.to)}; trends compare the immediately preceding range, ${formatDate(comparison.previous.from)}–${formatDate(comparison.previous.to)}. Charts use the selected range.`
    : `No comparison window is available for this range; trend arrows are hidden. KPI values and status use ${formatDate(focus.from)}–${formatDate(focus.to)}.`;
}

function renderServiceTable(services) {
  const body = $("#services-table-body");
  const search = $("#table-search").value.trim().toLowerCase();
  const filtered = state.usage.length
    ? services.filter((service) => service.service.includes(search) || service.status.toLowerCase().includes(search))
    : [];
  filtered.sort((a, b) => {
    const left = a[state.sortBy];
    const right = b[state.sortBy];
    if (typeof left === "number" || typeof right === "number") return ((left ?? -Infinity) - (right ?? -Infinity)) * state.sortDirection;
    return String(left ?? "").localeCompare(String(right ?? "")) * state.sortDirection;
  });
  for (const button of document.querySelectorAll(".sort-button")) {
    button.setAttribute("aria-sort", button.dataset.sort === state.sortBy ? (state.sortDirection === 1 ? "ascending" : "descending") : "none");
  }
  $("#table-empty").hidden = filtered.length > 0;
  if (!filtered.length) {
    $("#table-empty").textContent = state.usage.length ? "No services match this search or filter." : "No usage records in the selected date range.";
    body.replaceChildren();
    return;
  }
  body.replaceChildren(...filtered.map((service) => {
    const row = document.createElement("tr");
    const values = [
      { value: service.service, className: "service-name" },
      { badge: service.status },
      { value: formatInteger(service.requests), className: "numeric" },
      { value: formatInteger(service.errors), className: "numeric" },
      { value: formatRate(service.errorRate), className: "numeric" },
      { value: Number.isFinite(service.averageP95Ms) ? `${formatInteger(service.averageP95Ms)} ms` : "—", className: "numeric" },
      { value: formatCurrency(service.totalSpend), className: "numeric" },
      { value: Number.isFinite(service.costPerMillion) ? formatCurrency(service.costPerMillion, 0) : "—", className: "numeric" },
    ];
    for (const item of values) {
      const cell = document.createElement("td");
      if (item.className) cell.className = item.className;
      if (item.badge) {
        const badge = document.createElement("span");
        badge.className = `status-badge ${item.badge.toLowerCase()}`;
        badge.textContent = item.badge;
        cell.append(badge);
      } else cell.textContent = item.value;
      row.append(cell);
    }
    return row;
  }));
}

function renderCharts(summary, records) {
  const dailyCanvas = $("#daily-chart");
  const serviceCanvas = $("#service-chart");
  if (!records.length) {
    state.dailyChart?.destroy();
    state.serviceChart?.destroy();
    dailyCanvas.hidden = true;
    serviceCanvas.hidden = true;
    $("#daily-chart-fallback").textContent = "No usage records in the selected date range.";
    $("#service-chart-fallback").textContent = "No service comparisons are available for the selected date range.";
    $("#daily-chart-fallback").hidden = false;
    $("#service-chart-fallback").hidden = false;
    return;
  }
  if (typeof window.Chart !== "function") {
    dailyCanvas.hidden = true;
    serviceCanvas.hidden = true;
    $("#daily-chart-fallback").hidden = false;
    $("#service-chart-fallback").hidden = false;
    return;
  }
  $("#daily-chart-fallback").hidden = true;
  $("#service-chart-fallback").hidden = true;
  dailyCanvas.hidden = false;
  serviceCanvas.hidden = false;
  const styles = getComputedStyle(document.documentElement);
  const ink = styles.getPropertyValue("--muted").trim();
  const grid = styles.getPropertyValue("--line").trim();
  const accent = styles.getPropertyValue("--accent").trim();
  const red = styles.getPropertyValue("--red").trim();
  const byDate = new Map();
  for (const record of records) {
    const item = byDate.get(record.date) || { requests: 0, errors: 0 };
    item.requests += record.requests;
    item.errors += record.errors;
    byDate.set(record.date, item);
  }
  const labels = [...byDate.keys()].sort();
  const daily = labels.map((date) => byDate.get(date));
  state.dailyChart?.destroy();
  state.dailyChart = new window.Chart(dailyCanvas, {
    type: "line",
    data: { labels, datasets: [
      { label: "Requests", data: daily.map((item) => item.requests), borderColor: accent, backgroundColor: accent, yAxisID: "y", borderWidth: 2, pointRadius: 1.5, tension: 0.25 },
      { label: "Error rate", data: daily.map((item) => item.requests ? item.errors / item.requests * 100 : null), borderColor: red, backgroundColor: red, yAxisID: "y1", borderWidth: 2, pointRadius: 1.5, tension: 0.25 },
    ] },
    options: { responsive: true, maintainAspectRatio: false, interaction: { mode: "index", intersect: false }, plugins: { legend: { labels: { color: ink, usePointStyle: true, boxWidth: 7, font: { size: 10 } } }, tooltip: { callbacks: { title: (items) => formatDate(items[0]?.label), label: (item) => item.datasetIndex === 1 ? `Error rate: ${item.parsed.y.toFixed(2)}%` : `Requests: ${formatInteger(item.parsed.y)}` } } }, scales: { x: { ticks: { color: ink, maxTicksLimit: 8, font: { size: 9 } }, grid: { color: grid } }, y: { position: "left", beginAtZero: true, ticks: { color: ink, maxTicksLimit: 5, callback: (value) => formatInteger(value), font: { size: 9 } }, grid: { color: grid } }, y1: { position: "right", beginAtZero: true, ticks: { color: ink, maxTicksLimit: 5, callback: (value) => `${value}%`, font: { size: 9 } }, grid: { drawOnChartArea: false } } } },
  });

  const ranked = [...summary.services].sort((a, b) => (b.errorRate ?? -1) - (a.errorRate ?? -1));
  state.serviceChart?.destroy();
  state.serviceChart = new window.Chart(serviceCanvas, {
    type: "bar",
    data: { labels: ranked.map((service) => service.service), datasets: [{ label: "Error rate", data: ranked.map((service) => service.errorRate === null ? null : service.errorRate * 100), backgroundColor: ranked.map((service) => service.status === "Critical" ? red : service.status === "Watch" ? "#d39b34" : accent), borderRadius: 5, maxBarThickness: 22 }] },
    options: { indexAxis: "y", responsive: true, maintainAspectRatio: false, plugins: { legend: { display: false }, tooltip: { callbacks: { label: (item) => `Error rate: ${item.parsed.x.toFixed(2)}%` } } }, scales: { x: { beginAtZero: true, ticks: { color: ink, callback: (value) => `${value}%`, font: { size: 9 } }, grid: { color: grid } }, y: { ticks: { color: ink, font: { size: 10 } }, grid: { display: false } } } },
  });
}

function renderQuality(issues) {
  const list = $("#quality-list");
  const count = issues.reduce((total, issue) => total + issue.count, 0);
  $("#quality-count").textContent = `${count} item${count === 1 ? "" : "s"}`;
  if (!issues.length) {
    list.innerHTML = '<p class="all-healthy">No changes or unavailable values were found.</p>';
    return;
  }
  list.replaceChildren(...issues.map((issue) => {
    const card = document.createElement("article");
    card.className = "quality-item";
    const head = document.createElement("div");
    head.className = "quality-item-head";
    const title = document.createElement("p");
    title.className = "quality-item-title";
    title.textContent = issue.title;
    const amount = document.createElement("span");
    amount.className = "quality-item-count";
    amount.textContent = `${issue.count} item${issue.count === 1 ? "" : "s"} · ${issue.type}`;
    head.append(title, amount);
    const reason = document.createElement("p");
    reason.className = "quality-item-reason";
    reason.textContent = issue.reason;
    card.append(head, reason);
    for (const detail of issue.details || []) {
      const line = document.createElement("p");
      line.className = "quality-detail";
      if (detail.evidence) line.textContent = `${detail.date || ""}${detail.service ? ` · ${detail.service}` : ""}: ${detail.evidence}`;
      else if (detail.date || detail.service) line.textContent = `${detail.date || ""}${detail.service ? ` · ${detail.service}` : ""}${detail.value !== undefined ? ` · value ${String(detail.value)}` : ""}`;
      else line.textContent = JSON.stringify(detail);
      card.append(line);
    }
    return card;
  }));
}

function showLoading(loading) {
  $("#table-loading").hidden = !loading;
}

async function loadDashboard() {
  const filters = selectedFilters();
  $("#filter-error").hidden = true;
  $("#table-error").hidden = true;
  showLoading(true);
  try {
    const query = { ...filters };
    const [summary, usage] = await Promise.all([api("/api/summary", query), api("/api/usage", query)]);
    state.summary = summary;
    state.usage = usage.records;
    renderInsights(summary);
    renderKpis(summary);
    renderServiceTable(summary.services);
    renderCharts(summary, usage.records);
  } catch (error) {
    $("#filter-error").textContent = error.message;
    $("#filter-error").hidden = false;
    $("#table-error").textContent = error.message;
    $("#table-error").hidden = false;
  } finally {
    showLoading(false);
  }
}

function initializeFilters(latestDate) {
  const params = new URLSearchParams(location.search);
  const day = Date.parse(`${latestDate}T00:00:00Z`);
  const defaultFrom = new Date(day - 6 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const from = params.get("from") || defaultFrom;
  const to = params.get("to") || latestDate;
  const service = params.get("service") || "all";
  $("#from-filter").value = from;
  $("#to-filter").value = to;
  $("#service-filter").value = state.services.includes(service) ? service : "all";
  updateUrl(selectedFilters());
}

async function initialize() {
  try {
    const [serviceData, qualityData] = await Promise.all([api("/api/services"), api("/api/data-quality")]);
    state.services = serviceData.services;
    state.quality = qualityData.issues;
    $("#as-of-date").textContent = formatDate(serviceData.latestDate);
    const select = $("#service-filter");
    for (const service of state.services) {
      const option = document.createElement("option");
      option.value = service;
      option.textContent = service;
      select.append(option);
    }
    initializeFilters(serviceData.latestDate);
    renderQuality(qualityData.issues);
    await loadDashboard();
  } catch (error) {
    $("#attention-count").textContent = "Unavailable";
    $("#attention-state").textContent = "Could not load data";
    $("#insights-list").innerHTML = '<p class="inline-error">The service data could not be loaded. Check that the server is running and refresh.</p>';
    $("#table-error").textContent = error.message;
    $("#table-error").hidden = false;
    $("#quality-count").textContent = "Unavailable";
  }
}

$("#filters-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const filters = selectedFilters();
  if (filters.from && filters.to && filters.from > filters.to) {
    $("#filter-error").textContent = "From must be on or before To.";
    $("#filter-error").hidden = false;
    return;
  }
  updateUrl(filters);
  loadDashboard();
});

$("#reset-filters").addEventListener("click", () => {
  if (!state.summary?.latestDate) return;
  const latest = state.summary.latestDate;
  const from = new Date(Date.parse(`${latest}T00:00:00Z`) - 6 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  $("#service-filter").value = "all";
  $("#from-filter").value = from;
  $("#to-filter").value = latest;
  $("#table-search").value = "";
  updateUrl(selectedFilters());
  loadDashboard();
});

$("#table-search").addEventListener("input", () => state.summary && renderServiceTable(state.summary.services));
for (const button of document.querySelectorAll(".sort-button")) {
  button.addEventListener("click", () => {
    if (state.sortBy === button.dataset.sort) state.sortDirection *= -1;
    else { state.sortBy = button.dataset.sort; state.sortDirection = 1; }
    if (state.summary) renderServiceTable(state.summary.services);
  });
}

initialize();
