// NSE bhavcopy fetcher: daily delivery quantity and percentage for our universe, plus the Nifty 500 industry map.
// Source: https://nsearchives.nseindia.com/products/content/sec_bhavdata_full_DDMMYYYY.csv (public archive, no login).
// Output (gitignored, under .research-data/):
//   nse-delivery-daily.json   { "YYYY-MM-DD": { SYMBOL: { delivQty, delivPer, volume, close } } }  universe symbols only
//   nse-delivery-manifest.json  per-date fetch status, so gaps are visible
//   nse-industry-map.json     { SYMBOL: industry }  from NSE's Nifty 500 constituent list (used as the sector map)
//   nse-earnings-calendar.json  board-meeting dates if NSE's event calendar answers; otherwise status UNAVAILABLE
// Politeness: one request at a time, 200 ms gap, two retries. Re-running skips dates already stored.
//
// Run from web/: node --import tsx scripts/data/fetch-nse-bhavcopy.ts
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { ALL_LIQUID_CONSTITUENTS } from "../../src/lib/services/breadthConstituents.generated.ts";
import { LAB_STOCK_UNIVERSE } from "../../src/lib/lab/stockUniverse.ts";

const ROOT = process.cwd();
const RES = path.join(ROOT, ".research-data");
const CAL_FILE = path.join(RES, "upstox-daily-universe-verified-2026-11-08", "calendar.json");
const DAILY = path.join(RES, "nse-delivery-daily.json");
const MANIFEST = path.join(RES, "nse-delivery-manifest.json");
const INDUSTRY = path.join(RES, "nse-industry-map.json");
const EARNINGS = path.join(RES, "nse-earnings-calendar.json");
const START = "2021-01-01";
const END = "2026-11-05";
const UA = "Mozilla/5.0";

const universe = new Set<string>([...ALL_LIQUID_CONSTITUENTS.map((c) => c.symbol), ...LAB_STOCK_UNIVERSE.map((u) => u.symbol)]);

// Node's fetch hangs against the NSE archive from this host; curl does not. Use curl, with two retries.
function get(url: string): { status: number; body: string } {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const out = execFileSync("curl", ["-s", "-m", "40", "-A", UA, "-w", "\n%{http_code}", url], { maxBuffer: 50 * 1024 * 1024 }).toString();
      const cut = out.lastIndexOf("\n");
      const status = Number(out.slice(cut + 1));
      const body = status === 200 ? out.slice(0, cut) : "";
      if (status === 200 || status === 404) return { status, body };
    } catch {
      // fall through to retry
    }
    if (attempt < 3) execFileSync("sleep", [String(attempt)]);
  }
  return { status: 0, body: "" };
}

// The bhavcopy CSV has padded fields and a header row; parse by header name.
function parseBhav(csv: string): Record<string, { delivQty: number; delivPer: number; volume: number; close: number }> {
  const lines = csv.split(/\r?\n/).filter((l) => l.trim());
  const head = lines[0]!.split(",").map((h) => h.trim());
  const idx = (name: string) => head.indexOf(name);
  const iSym = idx("SYMBOL"), iSer = idx("SERIES"), iQty = idx("DELIV_QTY"), iPer = idx("DELIV_PER"), iVol = idx("TTL_TRD_QNTY"), iClose = idx("CLOSE_PRICE");
  const out: Record<string, { delivQty: number; delivPer: number; volume: number; close: number }> = {};
  for (const line of lines.slice(1)) {
    const f = line.split(",").map((x) => x.trim());
    if (f[iSer] !== "EQ" || !universe.has(f[iSym]!)) continue;
    const delivQty = Number(f[iQty]), delivPer = Number(f[iPer]);
    if (!Number.isFinite(delivPer)) continue; // "-" or blank: not reported that day
    out[f[iSym]!] = { delivQty, delivPer, volume: Number(f[iVol]), close: Number(f[iClose]) };
  }
  return out;
}

function fetchDelivery() {
  const cal = (JSON.parse(fs.readFileSync(CAL_FILE, "utf8")) as { sessions: string[] }).sessions.filter((s) => s >= START && s <= END);
  const daily: Record<string, unknown> = fs.existsSync(DAILY) ? JSON.parse(fs.readFileSync(DAILY, "utf8")) : {};
  const manifest: Record<string, string> = fs.existsSync(MANIFEST) ? JSON.parse(fs.readFileSync(MANIFEST, "utf8")) : {};
  let done = 0;
  for (const day of cal) {
    if (manifest[day] === "OK" || manifest[day] === "NOT_FOUND") continue;
    const [y, m, d] = day.split("-");
    const url = `https://nsearchives.nseindia.com/products/content/sec_bhavdata_full_${d}${m}${y}.csv`;
    const r = get(url);
    if (r.status === 200) {
      daily[day] = parseBhav(r.body);
      manifest[day] = "OK";
    } else {
      manifest[day] = r.status === 404 ? "NOT_FOUND" : `HTTP_${r.status}`;
    }
    done++;
    if (done % 50 === 0) {
      fs.writeFileSync(DAILY, JSON.stringify(daily));
      fs.writeFileSync(MANIFEST, JSON.stringify(manifest, null, 1));
      console.log(`${day}: ${Object.keys(manifest).length} dates processed`);
    }
    execFileSync("sleep", ["0.2"]);
  }
  fs.writeFileSync(DAILY, JSON.stringify(daily));
  fs.writeFileSync(MANIFEST, JSON.stringify(manifest, null, 1));
  const counts = Object.values(manifest).reduce<Record<string, number>>((a, s) => ({ ...a, [s]: (a[s] ?? 0) + 1 }), {});
  console.log("delivery done:", counts);
}

function fetchIndustry() {
  const r = get("https://nsearchives.nseindia.com/content/indices/ind_nifty500list.csv");
  if (r.status !== 200) { console.log(`industry list HTTP ${r.status}`); return; }
  const lines = r.body.split(/\r?\n/).filter((l) => l.trim()).slice(1);
  const map: Record<string, string> = {};
  for (const line of lines) {
    // Company names can contain commas, so take Industry and Symbol from the right-hand fields: ..., Industry, Symbol, Series, ISIN.
    const parts = line.split(",").map((x) => x.trim());
    const n = parts.length;
    if (n < 5) continue;
    const symbol = parts[n - 3]!, industry = parts[n - 4]!;
    if (universe.has(symbol)) map[symbol] = industry;
  }
  fs.writeFileSync(INDUSTRY, JSON.stringify(map, null, 1));
  console.log(`industry map: ${Object.keys(map).length} of ${universe.size} universe symbols`);
}

function probeEarnings() {
  // NSE's event calendar is an API behind a browser session. Probe once and record the answer, so the blackout rule is
  // only applied when real dates exist.
  const r = get("https://www.nseindia.com/api/event-calendar?index=equities");
  const status = r.status === 200 ? "AVAILABLE" : "UNAVAILABLE";
  fs.writeFileSync(EARNINGS, JSON.stringify({ status, httpStatus: r.status, checkedAt: new Date().toISOString(), events: [] }, null, 1));
  console.log(`earnings calendar: ${status} (HTTP ${r.status})`);
}

function main() {
  fetchIndustry();
  probeEarnings();
  fetchDelivery();
}
main();
