// Buy-signal inputs that the price job doesn't already collect.
// Runs twice a week (see .github/workflows/signals.yml). Writes docs/signals.json.
//
//   Fed     — FRED: target range (DFEDTARU / DFEDTARL) + 2-year Treasury (DGS2).
//             2y yield vs the middle of the target range is the market's read
//             of where rates go next: well below = cuts priced, above = hikes.
//   Dollar  — Yahoo DXY (DX-Y.NYB), falling back to FRED broad dollar index
//             (DTWEXBGS). Weakening = below its 50-day average and off its high.
//
// Gold's own signal is computed in the browser from prices.json + history.json,
// so it is always as fresh as the price feed.
//
// Same rule as the price job: a failed source writes null and says why. The
// previous value is carried forward only if under 10 days old, and labelled.

import { readFile, writeFile, mkdir } from "node:fs/promises";

const OUT = "docs/signals.json";

// Thresholds — kept here so they're easy to find and change.
const FED_BAND = 0.25;      // pct points: 2y vs target mid needed to call cuts/hikes priced
const FED_HIKE_DAYS = 120;  // a hike within this many days = still in a hiking cycle
const USD_SMA = 50;         // days for the dollar's moving average
const USD_OFF_HIGH = 3;     // % below its recent high to count as "off the high"
const USD_HIGH_DAYS = 130;  // trading days (~6 months) for the recent high — a 2y window
                            // would pick up old peaks and call a rallying dollar "off the high"

const out = {
  updated: new Date().toISOString(),
  status: {},
  fed: null,
  usd: null,
};

function mark(key, msg) {
  out.status[key] = msg;
  console.log(`${key}: ${msg}`);
}

// FRED occasionally answers 403/429/5xx to a single request; retry with backoff.
async function get(url, as = "json", tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    if (i) await new Promise((res) => setTimeout(res, 8000 * i));
    try {
      const r = await fetch(url, {
        headers: {
          "user-agent": "Mozilla/5.0 (compatible; bullion-desk/1.0; +https://github.com/tanveerayazahmed/bullion-desk)",
          accept: as === "json" ? "application/json" : "text/csv,text/plain,*/*",
        },
        signal: AbortSignal.timeout(25000),
      });
      if (r.ok) return as === "json" ? r.json() : r.text();
      last = new Error(`HTTP ${r.status}`);
      if (r.status === 404) break;
    } catch (e) { last = e; }
  }
  throw last;
}

// FRED's no-key CSV: "observation_date,SERIES" then "YYYY-MM-DD,value".
// Missing values are "." or empty.
async function fred(id, from) {
  const csv = await get(
    `https://fred.stlouisfed.org/graph/fredgraph.csv?id=${id}&cosd=${from}`,
    "text"
  );
  const rows = csv.trim().split(/\r?\n/).slice(1).map((l) => {
    const [d, v] = l.split(",");
    return { d, v: v === "." || v === "" || v == null ? null : parseFloat(v) };
  }).filter((r) => /^\d{4}-\d{2}-\d{2}$/.test(r.d) && Number.isFinite(r.v));
  if (!rows.length) throw new Error(`${id}: no observations`);
  return rows;
}

const daysAgo = (n) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);
const daysSince = (d) => Math.round((Date.now() - new Date(d + "T00:00:00Z")) / 864e5);
const r2 = (x) => Math.round(x * 100) / 100;

/* ------------------------------------------------------------------ */
/* Fed                                                                 */
/* ------------------------------------------------------------------ */

// Primary: FRED. FRED sometimes refuses GitHub's runners outright (403), so
// the fallback goes to the original publishers: NY Fed (target range, from its
// EFFR feed) and Treasury.gov (daily par yield curve, 2-year column).
async function fedFred() {
  const from = daysAgo(800);
  const [up, lo, y2] = await Promise.all([
    fred("DFEDTARU", from),
    fred("DFEDTARL", from),
    fred("DGS2", daysAgo(30)),
  ]);
  return { up, lo, y2, source: "FRED" };
}

async function fedAlt() {
  const today = new Date().toISOString().slice(0, 10);
  const ny = await get(
    `https://markets.newyorkfed.org/api/rates/unsecured/effr/search.json?startDate=${daysAgo(800)}&endDate=${today}`
  );
  const rows = (ny?.refRates || [])
    .filter((r) => r.effectiveDate && Number.isFinite(+r.targetRateFrom) && Number.isFinite(+r.targetRateTo))
    .map((r) => ({ d: r.effectiveDate, lo: +r.targetRateFrom, up: +r.targetRateTo }))
    .sort((a, b) => a.d.localeCompare(b.d));
  if (!rows.length) throw new Error("NY Fed: no target range rows");

  const y2 = [];
  const yr = new Date().getUTCFullYear();
  for (const y of [yr - 1, yr]) {
    const csv = await get(
      `https://home.treasury.gov/resource-center/data-chart-center/interest-rates/daily-treasury-rates.csv/${y}/all?type=daily_treasury_yield_curve&field_tdr_date_value=${y}&page&_format=csv`,
      "text"
    );
    const lines = csv.trim().split(/\r?\n/);
    const head = lines[0].split(",").map((h) => h.replace(/"/g, "").trim());
    const col = head.findIndex((h) => /^2 ?yr$/i.test(h));
    if (col < 0) throw new Error("Treasury: no 2 Yr column");
    for (const l of lines.slice(1)) {
      const c = l.split(",").map((x) => x.replace(/"/g, "").trim());
      const m = c[0].match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
      const v = parseFloat(c[col]);
      if (m && Number.isFinite(v)) y2.push({ d: `${m[3]}-${m[1]}-${m[2]}`, v });
    }
  }
  if (!y2.length) throw new Error("Treasury: no 2-year yields");
  y2.sort((a, b) => a.d.localeCompare(b.d));

  return {
    up: rows.map((r) => ({ d: r.d, v: r.up })),
    lo: rows.map((r) => ({ d: r.d, v: r.lo })),
    y2,
    source: "NY Fed + Treasury",
  };
}

async function fed() {
  let s;
  try { s = await fedFred(); }
  catch (e) { s = await fedAlt(); s.note = `FRED ${e.message}`; }
  const { up, lo, y2 } = s;

  const upper = up.at(-1).v, lower = lo.at(-1).v, mid = (upper + lower) / 2;
  const yld = y2.at(-1);

  // Most recent change in the upper bound = last policy move.
  let lastMove = null;
  for (let i = up.length - 1; i > 0; i--) {
    if (up[i].v !== up[i - 1].v) {
      lastMove = {
        date: up[i].d,
        dir: up[i].v > up[i - 1].v ? "hike" : "cut",
        bp: Math.round((up[i].v - up[i - 1].v) * 100),
      };
      break;
    }
  }

  const spread = yld.v - mid;
  const hiking = lastMove?.dir === "hike" && daysSince(lastMove.date) <= FED_HIKE_DAYS;

  let state, label;
  if (spread <= -FED_BAND && !hiking) {
    state = "green"; label = "Market pricing cuts";
  } else if (spread >= FED_BAND || (hiking && spread > -FED_BAND)) {
    state = "red"; label = hiking ? "Still hiking" : "Hikes priced";
  } else {
    state = "amber"; label = hiking ? "Hiking, but cuts starting to be priced" : "On hold";
  }

  out.fed = {
    state, label,
    lower, upper,
    y2: yld.v, y2Date: yld.d,
    spread: r2(spread),
    lastMove,
    source: s.source,
    asOf: up.at(-1).d,
    fetchedAt: new Date().toISOString(),
  };
  return s.note ? `ok (${s.source}; ${s.note})` : `ok (${s.source})`;
}

/* ------------------------------------------------------------------ */
/* Dollar                                                              */
/* ------------------------------------------------------------------ */

function usdFrom(series, source) {
  const v = series.map((r) => r.v);
  if (v.length < USD_SMA + 5) throw new Error(`only ${v.length} points`);
  const last = v.at(-1);
  const sma = v.slice(-USD_SMA).reduce((a, b) => a + b, 0) / USD_SMA;
  let hi = -Infinity, hiDate = null;
  for (const r of series.slice(-USD_HIGH_DAYS)) if (r.v > hi) { hi = r.v; hiDate = r.d; }
  const offHigh = ((last - hi) / hi) * 100;                       // ≤ 0
  const wk4 = v.length > 20 ? ((last - v.at(-21)) / v.at(-21)) * 100 : null;

  const below = last < sma, off = offHigh <= -USD_OFF_HIGH;
  let state, label;
  if (below && off)       { state = "green"; label = "Weakening"; }
  else if (below || off)  { state = "amber"; label = below ? "Turning down" : "Off the high, still firm"; }
  else                    { state = "red";   label = "Strong, near its high"; }

  out.usd = {
    state, label, source,
    last: r2(last), sma50: r2(sma),
    high: r2(hi), highDate: hiDate,
    offHigh: r2(offHigh), chg4w: wk4 == null ? null : r2(wk4),
    asOf: series.at(-1).d,
    fetchedAt: new Date().toISOString(),
  };
}

async function usdYahoo() {
  const d = await get(
    "https://query1.finance.yahoo.com/v8/finance/chart/DX-Y.NYB?interval=1d&range=2y"
  );
  const res = d?.chart?.result?.[0];
  const ts = res?.timestamp, cl = res?.indicators?.quote?.[0]?.close;
  if (!ts?.length || !cl?.length) throw new Error("no series in response");
  const series = ts.map((t, i) => ({
    d: new Date(t * 1000).toISOString().slice(0, 10), v: cl[i],
  })).filter((r) => Number.isFinite(r.v));
  usdFrom(series, "DXY (Yahoo)");
}

async function usdFred() {
  usdFrom(await fred("DTWEXBGS", daysAgo(740)), "Broad dollar index (FRED)");
}

/* ------------------------------------------------------------------ */
/* Run                                                                 */
/* ------------------------------------------------------------------ */

try { mark("fed", await fed()); }
catch (e) { mark("fed", `failed: ${e.message}`); }

try { await usdYahoo(); mark("usd", "ok (DXY)"); }
catch (e1) {
  try { await usdFred(); mark("usd", `ok (FRED fallback — Yahoo: ${e1.message})`); }
  catch (e2) { mark("usd", `failed: Yahoo ${e1.message}; FRED ${e2.message}`); }
}

// Carry forward — explicitly, never silently.
let prev = null;
try { prev = JSON.parse(await readFile(OUT, "utf8")); } catch {}
// Age is measured from when the data was actually fetched, so a value carried
// across several failed runs still expires after 10 days.
for (const k of ["fed", "usd"]) {
  const p = prev?.[k];
  if (out[k] != null || p == null) continue;
  const at = p.fetchedAt || p.asOf;
  const ageD = at ? (Date.now() - new Date(at).getTime()) / 864e5 : Infinity;
  if (ageD < 10) {
    out[k] = p;
    out.status[k + "_carried"] = `fetched ${at} (${ageD.toFixed(1)} days old)`;
  }
}

await mkdir("docs", { recursive: true });
await writeFile(OUT, JSON.stringify(out, null, 2) + "\n");

console.log("\n--- summary ---");
for (const [k, v] of Object.entries(out.status)) console.log(`${k}: ${v}`);
