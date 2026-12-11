const DAY_MS = 24 * 60 * 60 * 1000;
const NUMERIC_FIELDS = ["requests", "errors", "p95_ms", "cost_usd"];

function normalizeService(value) {
  return String(value).trim().toLowerCase();
}

function parseDate(value) {
  if (typeof value !== "string") return null;
  let match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (match) {
    const [year, month, day] = match.slice(1).map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));
    return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
      ? { value, day: Math.floor(date.getTime() / DAY_MS), format: "date" }
      : null;
  }
  const timestampMatch = value.match(/^(\d{4})-(\d{2})-(\d{2})T/);
  if (timestampMatch) {
    const [year, month, day] = timestampMatch.slice(1).map(Number);
    const calendarDate = new Date(Date.UTC(year, month - 1, day));
    if (calendarDate.getUTCFullYear() !== year || calendarDate.getUTCMonth() !== month - 1 || calendarDate.getUTCDate() !== day) return null;
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return null;
    const normalized = date.toISOString().slice(0, 10);
    return { value: normalized, day: Math.floor(Date.parse(`${normalized}T00:00:00Z`) / DAY_MS), format: "datetime" };
  }
  return null;
}

function stableRecord(record) {
  return JSON.stringify(Object.fromEntries(Object.keys(record).sort().map((key) => [key, record[key]])));
}

function medianRange(rows, field) {
  const values = rows.map((row) => row[field]).filter(Number.isFinite);
  return values.length ? { min: Math.min(...values), max: Math.max(...values) } : null;
}

function likelyMisattributedGatewayRow(candidate, pair, gatewayRows, gatewayDates) {
  if (candidate._rawService === candidate.service || !pair.some((row) => row._rawService === "payments-api")) return null;
  if (gatewayDates.has(candidate.date)) return null;
  const regions = new Set(gatewayRows.map((row) => row.region).filter(Boolean));
  if (!regions.has(candidate.region)) return null;
  const ranges = Object.fromEntries(["requests", "p95_ms", "cost_usd"].map((field) => [field, medianRange(gatewayRows, field)]));
  const matches = Object.entries(ranges).every(([field, range]) => range && Number.isFinite(candidate[field]) && candidate[field] >= range.min && candidate[field] <= range.max);
  if (!matches) return null;
  const requestRange = ranges.requests;
  const p95Range = ranges.p95_ms;
  const costRange = ranges.cost_usd;
  return {
    reason: "This alternate-spelling row duplicates a payments service/date, while web-gateway is missing that date. Its region and requests, p95 latency, and cost all fall within web-gateway's observed ranges.",
    evidence: `web-gateway has no ${candidate.date} row; this row has ${candidate.requests.toLocaleString("en-US")} requests, ${candidate.p95_ms} ms p95, $${candidate.cost_usd.toFixed(2)} cost, and region ${candidate.region}. web-gateway ranges are ${requestRange.min.toLocaleString("en-US")}–${requestRange.max.toLocaleString("en-US")} requests, ${p95Range.min}–${p95Range.max} ms p95, and $${costRange.min.toFixed(2)}–$${costRange.max.toFixed(2)} cost in the same region. No service reassignment was made.`,
  };
}

function cleanData(raw) {
  if (!Array.isArray(raw)) throw new TypeError("cleanData expects an array of usage records");

  const issues = [];
  const log = (code, type, title, reason, details) => {
    if (!details.length) return;
    issues.push({ code, type, title, reason, count: details.length, details });
  };
  const validRows = [];
  const droppedRecords = [];
  const convertedValues = [];
  const unusableLatency = [];
  const unavailableCost = [];
  const invalidDates = [];
  const missingRequired = [];
  const malformedRows = [];
  const normalizedDates = [];
  const dateFormats = new Set();
  const dateFormatRows = [];
  const unavailableRegion = [];

  raw.forEach((source, index) => {
    if (!source || typeof source !== "object" || Array.isArray(source)) {
      malformedRows.push({ row: index + 1, value: source });
      return;
    }
    const rawService = typeof source.service === "string" ? source.service : "";
    if (!rawService.trim() || source.requests === undefined || source.errors === undefined || source.date === undefined) {
      missingRequired.push({ row: index + 1, service: source.service ?? null, date: source.date ?? null });
      return;
    }
    const parsedDate = parseDate(source.date);
    if (!parsedDate) {
      invalidDates.push({ row: index + 1, service: rawService, date: source.date });
      return;
    }
    if (parsedDate.format !== "date") normalizedDates.push({ row: index + 1, from: source.date, to: parsedDate.value });
    dateFormats.add(parsedDate.format);
    dateFormatRows.push({ row: index + 1, format: parsedDate.format, value: source.date });

    const row = { ...source, service: normalizeService(rawService), date: parsedDate.value, _rawService: rawService, _sourceRow: index + 1 };
    if (typeof row.region !== "string" || !row.region.trim()) {
      unavailableRegion.push({ row: index + 1, service: row.service, date: row.date, value: row.region ?? null });
      row.region = null;
    }
    for (const field of NUMERIC_FIELDS) {
      const value = row[field];
      if (value === undefined || value === null) continue;
      if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) {
        row[field] = Number(value);
        convertedValues.push({ row: index + 1, field, from: value, to: row[field] });
      }
    }
    validRows.push(row);
  });

  log("malformed-record", "dropped", "Dropped malformed records", "Rows that were not record objects cannot be cleaned safely.", malformedRows);
  log("missing-required", "dropped", "Dropped records missing required fields", "Service, date, requests, and errors are required to calculate usage metrics.", missingRequired);
  log("invalid-date", "dropped", "Dropped records with invalid dates", "Dates must be valid ISO dates or ISO timestamps.", invalidDates);
  log("normalized-date", "fixed", "Normalized timestamp dates", "ISO timestamps were reduced to their UTC calendar date for daily reporting.", normalizedDates);
  if (dateFormats.size > 1) log("mixed-date-formats", "fixed", "Normalized mixed date formats", "Multiple accepted ISO date formats were reduced to one UTC calendar-day format.", dateFormatRows);
  log("unavailable-region", "unusable", "Region values unavailable", "Missing or invalid region values are retained as unavailable; usage metrics remain usable.", unavailableRegion);
  log("numeric-string", "fixed", "Converted numeric strings", "Numeric text was converted to numbers before calculations.", convertedValues);

  const dates = validRows.map((row) => row.date).sort();
  if (dates.length) {
    const uniqueDays = [...new Set(dates.map((date) => Math.floor(Date.parse(`${date}T00:00:00Z`) / DAY_MS)))];
    const minDay = Math.min(...uniqueDays);
    const maxDay = Math.max(...uniqueDays);
    if (maxDay - minDay + 1 > 30) {
      let bestStart = minDay;
      let bestCount = -1;
      for (let start = minDay; start <= maxDay - 29; start += 1) {
        const count = validRows.filter((row) => {
          const day = Math.floor(Date.parse(`${row.date}T00:00:00Z`) / DAY_MS);
          return day >= start && day < start + 30;
        }).length;
        if (count > bestCount) { bestStart = start; bestCount = count; }
      }
      const outOfRange = validRows.filter((row) => {
        const day = Math.floor(Date.parse(`${row.date}T00:00:00Z`) / DAY_MS);
        return day < bestStart || day >= bestStart + 30;
      });
      droppedRecords.push(...outOfRange.map((row) => ({ row: row._sourceRow, service: row.service, date: row.date, reason: "outside the densest 30-day window" })));
      const outSet = new Set(outOfRange);
      for (let index = validRows.length - 1; index >= 0; index -= 1) if (outSet.has(validRows[index])) validRows.splice(index, 1);
    }
  }

  const dateBounds = validRows.length ? {
    min: Math.min(...validRows.map((row) => Math.floor(Date.parse(`${row.date}T00:00:00Z`) / DAY_MS))),
    max: Math.max(...validRows.map((row) => Math.floor(Date.parse(`${row.date}T00:00:00Z`) / DAY_MS))),
  } : null;

  const invalidCoreMetrics = [];
  const invalidLatency = [];
  for (const row of validRows) {
    if (!Number.isFinite(row.requests) || !Number.isFinite(row.errors) || row.requests < 0 || row.errors < 0 || row.errors > row.requests) {
      invalidCoreMetrics.push({ row: row._sourceRow, service: row.service, date: row.date, requests: row.requests, errors: row.errors });
      row._dropForCoreMetrics = true;
      continue;
    }
    if (row.p95_ms !== undefined && row.p95_ms !== null && (!Number.isFinite(row.p95_ms) || row.p95_ms < 0)) {
      invalidLatency.push({ row: row._sourceRow, service: row.service, date: row.date, value: row.p95_ms });
      row.p95_ms = null;
    }
    if (row.p95_ms === null || row.p95_ms === undefined) unusableLatency.push({ row: row._sourceRow, service: row.service, date: row.date });
    if (row.cost_usd === undefined || row.cost_usd === null) {
      unavailableCost.push({ row: row._sourceRow, service: row.service, date: row.date, value: null });
    } else if (!Number.isFinite(row.cost_usd) || row.cost_usd < 0) {
      unavailableCost.push({ row: row._sourceRow, service: row.service, date: row.date, value: row.cost_usd });
      row.cost_usd = null;
    }
  }
  log("invalid-core-metrics", "dropped", "Dropped records with impossible usage metrics", "Requests and errors must be nonnegative numbers, and errors cannot exceed requests.", invalidCoreMetrics);
  log("invalid-latency", "unusable", "Latency values unavailable", "Null, negative, or nonnumeric p95 values are excluded from latency metrics; other valid fields remain usable.", [...invalidLatency, ...unusableLatency.filter((entry) => !invalidLatency.some((bad) => bad.row === entry.row))]);
  log("invalid-cost", "unusable", "Cost values unavailable", "Negative or nonnumeric cost values are excluded from spend metrics; valid usage fields remain usable.", unavailableCost);
  log("out-of-range-date", "dropped", "Dropped dates outside the 30-day window", "The dataset describes a 30-day period; dates outside its densest 30-day window are excluded.", droppedRecords);

  const coreUsable = validRows.filter((row) => !row._dropForCoreMetrics);
  const exactSeen = new Set();
  const exactDeduped = [];
  const exactDuplicates = [];
  for (const row of coreUsable) {
    const key = stableRecord(Object.fromEntries(Object.entries(row).filter(([name]) => !name.startsWith("_"))));
    if (exactSeen.has(key)) exactDuplicates.push({ row: row._sourceRow, service: row.service, date: row.date });
    else { exactSeen.add(key); exactDeduped.push(row); }
  }
  log("duplicate-exact", "dropped", "Dropped exact duplicate records", "Identical service/date records are counted once to avoid inflating metrics.", exactDuplicates);

  const byPair = new Map();
  for (const row of exactDeduped) {
    const key = `${row.service}|${row.date}`;
    byPair.set(key, [...(byPair.get(key) || []), row]);
  }
  const gatewayRows = exactDeduped.filter((row) => row.service === "web-gateway");
  const gatewayDates = new Set(gatewayRows.map((row) => row.date));
  const quarantined = new Set();
  const quarantineDetails = [];
  for (const pair of byPair.values()) {
    if (pair.length < 2) continue;
    for (const row of pair) {
      const match = likelyMisattributedGatewayRow(row, pair, gatewayRows, gatewayDates);
      if (!match) continue;
      quarantined.add(row);
      quarantineDetails.push({
        service: row._rawService,
        date: row.date,
        region: row.region,
        requests: row.requests,
        errors: row.errors,
        p95_ms: row.p95_ms,
        cost_usd: row.cost_usd,
        reason: match.reason,
        evidence: match.evidence,
      });
    }
  }
  log("likely-misattributed-row", "quarantined", "Likely misattributed web-gateway row", "The row is excluded from all metrics without changing its service attribution.", quarantineDetails);

  const pairDuplicates = [];
  const deduped = [];
  for (const pair of byPair.values()) {
    const remaining = pair.filter((row) => !quarantined.has(row));
    if (remaining.length <= 1) { deduped.push(...remaining); continue; }
    const preferred = remaining.find((row) => row._rawService === row.service) || remaining[0];
    deduped.push(preferred);
    for (const row of remaining) if (row !== preferred) pairDuplicates.push({ row: row._sourceRow, service: row.service, date: row.date });
  }
  log("duplicate-service-date", "dropped", "Dropped conflicting duplicate service-days", "Only one usable record can represent a service on a given date; the canonical service spelling is retained.", pairDuplicates);

  const namesChanged = deduped.filter((row) => row._rawService !== row.service).map((row) => ({ row: row._sourceRow, from: row._rawService, to: row.service }));
  log("normalized-service", "fixed", "Normalized service names", "Leading/trailing whitespace and inconsistent capitalization were normalized to lowercase.", namesChanged);

  if (dateBounds && deduped.length) {
    const start = Math.min(...deduped.map((row) => Math.floor(Date.parse(`${row.date}T00:00:00Z`) / DAY_MS)));
    const end = Math.max(...deduped.map((row) => Math.floor(Date.parse(`${row.date}T00:00:00Z`) / DAY_MS)));
    const coverage = new Map();
    for (const row of deduped) coverage.set(row.service, new Set([...(coverage.get(row.service) || []), row.date]));
    const gaps = [];
    for (const [service, serviceDates] of coverage) {
      for (let day = start; day <= end; day += 1) {
        const date = new Date(day * DAY_MS).toISOString().slice(0, 10);
        if (!serviceDates.has(date)) gaps.push({ service, date });
      }
    }
    log("missing-service-day", "missing", "Missing service-days", "No row was provided for these service/date combinations; no zero-usage values were invented.", gaps);
  }

  const records = deduped.map((row) => {
    const clean = { ...row };
    delete clean._rawService;
    delete clean._sourceRow;
    delete clean._dropForCoreMetrics;
    return clean;
  });
  return { records, issues };
}

module.exports = { cleanData, normalizeService, parseDate };
