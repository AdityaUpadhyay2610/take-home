const express = require("express");
const fs = require("node:fs");
const path = require("node:path");
const { cleanData, normalizeService } = require("./src/clean");
const { buildSummary } = require("./src/metrics");

const DATA_PATH = path.join(__dirname, "data", "service-usage.json");
const raw = JSON.parse(fs.readFileSync(DATA_PATH, "utf8"));
const cleaned = cleanData(raw);
const records = cleaned.records;
const issues = cleaned.issues;
const services = [...new Set(records.map((row) => row.service))].sort();
const dates = records.map((row) => row.date).sort();
const minDate = dates[0] || null;
const latestDate = dates.at(-1) || null;

const app = express();
app.disable("x-powered-by");
app.use(express.static(path.join(__dirname, "public")));

function validDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function badRequest(res, message) {
  return res.status(400).json({ error: { message } });
}

function getFilters(req, defaults) {
  const rawService = req.query.service;
  const rawFrom = req.query.from;
  const rawTo = req.query.to;
  for (const [name, value] of [["service", rawService], ["from", rawFrom], ["to", rawTo]]) {
    if (value !== undefined && typeof value !== "string") return { error: `${name} must be a single value.` };
  }

  let service = null;
  if (rawService && rawService !== "all") {
    service = normalizeService(rawService);
    if (!services.includes(service)) return { error: `Unknown service "${rawService}". Choose one of: ${services.join(", ")}.` };
  }
  let from = rawFrom || defaults.from;
  let to = rawTo || defaults.to;
  if (!rawFrom && rawTo && defaults.fromForTo) from = defaults.fromForTo(rawTo);
  if (from && !validDate(from)) return { error: "from must be a real date in YYYY-MM-DD format." };
  if (to && !validDate(to)) return { error: "to must be a real date in YYYY-MM-DD format." };
  if (from && to && from > to) return { error: "from must be earlier than or equal to to." };
  return { service, from, to };
}

function filteredRecords({ service, from, to }) {
  return records.filter((row) => (!service || row.service === service) && (!from || row.date >= from) && (!to || row.date <= to));
}

app.get("/api/services", (_req, res) => {
  res.json({ services, latestDate, count: services.length });
});

app.get("/api/usage", (req, res) => {
  const filters = getFilters(req, { from: minDate, to: latestDate, fromForTo: () => minDate });
  if (filters.error) return badRequest(res, filters.error);
  const data = filteredRecords(filters).sort((a, b) => a.date.localeCompare(b.date) || a.service.localeCompare(b.service));
  return res.json({ ...filters, latestDate, count: data.length, records: data });
});

app.get("/api/summary", (req, res) => {
  const defaultTo = latestDate;
  const defaultFrom = latestDate
    ? new Date(Date.parse(`${latestDate}T00:00:00Z`) - 6 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
    : null;
  const filters = getFilters(req, {
    from: defaultFrom,
    to: defaultTo,
    fromForTo: (to) => new Date(Date.parse(`${to}T00:00:00Z`) - 6 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
  });
  if (filters.error) return badRequest(res, filters.error);
  return res.json(buildSummary(records, filters));
});

app.get("/api/data-quality", (_req, res) => {
  res.json({ latestDate, issues, count: issues.length, quarantinedRows: issues.filter((issue) => issue.type === "quarantined").reduce((n, issue) => n + issue.count, 0) });
});

app.use("/api", (_req, res) => res.status(404).json({ error: { message: "API endpoint not found." } }));
app.use((_req, res) => res.status(404).sendFile(path.join(__dirname, "public", "index.html")));

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  app.listen(port, () => console.log(`Service usage dashboard listening on http://localhost:${port} (data as of ${latestDate || "unavailable"})`));
}

module.exports = { app, records, issues, latestDate, minDate, services, filteredRecords, getFilters };
