# Service usage operations dashboard

A small Express API and static dashboard for reviewing reliability, latency, and spend across the supplied 30-day service dataset.

## Run it

```sh
npm install && npm start
```

Open [http://localhost:3000](http://localhost:3000). Set `PORT` to use another port. The app reads `data/service-usage.json` with a path relative to `server.js`; it does not read from a machine-specific location.

Useful commands:

```sh
npm test
npm run profile
```

## Stack

- Node.js and Express 5 serve the API and the static files. There is no frontend build step.
- The page uses vanilla JavaScript and Chart.js from a CDN.
- Tests use Node's built-in `node:test` runner.

## Data profile and cleaning

The source has 241 rows and seven fields:

| Field | Observed type |
|---|---|
| `service` | string |
| `date` | string (`YYYY-MM-DD`) |
| `region` | string |
| `requests` | number |
| `errors` | number |
| `p95_ms` | number or null |
| `cost_usd` | number |

The data covers Oct 1–30, 2026. There are eight services after name normalization. Every record has all seven fields. No numeric strings, other wrong types, invalid or mixed date formats, out-of-range dates, extra services, negative requests/errors/latency, or `errors > requests` were found.

| Finding | Count | Handling |
|---|---:|---|
| Missing p95 latency | 2 | Keep the records and leave latency unavailable for those dates. |
| Exact duplicate | 1 extra row, `payments-api` on Oct 12 | Drop the repeated copy. |
| Likely misattributed row | 1, labeled `Payments-API` on Oct 19 | Quarantine it from all metrics. It conflicts with the `payments-api` row for that date; `web-gateway` is missing that date; and the row's 588,035 requests, 46 ms p95, $147.03 cost, and `ap-south-1` region match the observed `web-gateway` ranges. The row is not reattributed. |
| Missing service-day | 1, `web-gateway` on Oct 19 | Keep the gap visible. Do not synthesize a zero-usage record. |
| Negative cost | 1, `search` on Oct 9 (`-$130.28`) | Set only `cost_usd` to unavailable; keep its valid requests/errors/latency. It is excluded from total spend and from both the numerator and request denominator of cost per 1M. |
| Within-service IQR outlier values | 10 values in the raw profile: 5 search error counts, 4 search p95 values, and the negative cost above | Preserve valid error and p95 values and surface the search incident in Needs attention. The negative cost is handled as unavailable. Outliers are not listed as data-cleaning changes. |

The cleaning log has five issue groups with six affected items: two unavailable p95 values, one unavailable cost, one dropped exact duplicate, one quarantined row, and one missing service-day. `cleanData(raw)` returns cleaned `records` and this `issues` log without mutating `raw`.

`scripts/profile.js` profiles the checked-in data and prints both the raw profile and the cleaning log. The data quality panel only lists changes, dropped/quarantined rows, unavailable values, and coverage gaps. The search IQR incident appears in Needs attention.

## Dashboard metrics and insights

- **Weighted error rate:** total errors divided by total requests. A rise signals worsening reliability.
- **Worst single-day p95:** highest reported service-day p95 in the selected range, with the service and date, to direct investigation to the slowest service. The service table shows average daily p95 separately.
- **Spend:** total available spend and cost per 1M requests. The latter helps separate traffic growth from rising unit cost. The card notes unavailable costs in the selected date range.
- **Needs attention:** shows Critical and Watch service counts. Error-rate, p95, and cost rules are all defined in `THRESHOLDS` in `src/metrics.js`.

Approved thresholds:

- Error rate is Critical at 2% or higher, or at least 100% higher than the prior period with a current rate of at least 1%. It is Watch at 1% or higher, or at least 40% higher with a current rate of at least 0.5%.
- Average daily p95 is Critical at 1,000 ms or higher, or at least 100% higher with a current value of at least 300 ms. It is Watch at 800 ms or higher, or at least 40% higher.
- Cost per 1M requests is Watch when it rises at least 25%.
- Search errors and p95 values outside the service's 30-day IQR range are incident signals in Needs attention.

The focus window, KPI values, service-table values, and status use the full selected date range. When the dataset contains observations in the immediately preceding range of the same length, trends compare those two ranges. If there is no preceding data, ranges of four or more days fall back to equal-length halves; an odd middle day is omitted from that fallback trend. Ranges under four days with no prior data have no trend arrows. No percentage change is shown if its prior value is zero or unavailable. Charts also use the full selected date range.

## API

- `GET /api/services` — canonical service names and dataset date bounds.
- `GET /api/usage?service=&from=&to=` — cleaned rows, sorted by date and service.
- `GET /api/summary?service=&from=&to=` — selected-range metrics, comparison periods, service status, and insights.
- `GET /api/data-quality` — the cleaning and coverage issue log, including the quarantined row evidence.

Dates must be real `YYYY-MM-DD` dates, `from` must not be after `to`, and an unknown service returns a clear 400 response. Dashboard filter changes are saved to the URL.

## Verification

- `npm test`: 25 tests pass, including tiny fixtures for cleaning rules, metric calculations, threshold behavior, and an integration test using the real JSON file.
- `npm run profile`: confirms 241 raw rows and 239 cleaned records.
- Started the server and used `curl` against all four API endpoints. `/api/services` returned eight services; the search usage request returned three rows; `/api/data-quality` returned five issue groups; an invalid date returned HTTP 400.
- Manual weighted search calculation for the default Oct 24–30 view: 42,156 errors / 1,564,182 requests = **2.70%**. For Oct 17–23: 13,495 / 1,605,568 = **0.84%**. Average daily p95 is **1,059 ms** versus **331 ms**. `/api/summary` uses these full equal-length ranges for the KPIs, table, status, and trends.
- `npm install` completed with zero reported vulnerabilities.

## Not done and one change I'd make

This is a static-file demo: there is no authentication, live ingestion, database, or per-service SLO configuration. Before using the alerts for paging, I would replace general thresholds with service-owned SLOs and cost budgets.
