// Phase 3 equity research, IN-SAMPLE only (2022-01-01..2024-12-31). RESEARCH ONLY: nothing here places an order or changes a strategy.
// Reads 1m bars from .data/history. Some files run into 2025–2026: they are read only for their in-window bars, and every bar
// after 2024-12-31 is dropped. 2021 equity data is not on disk (the probe returned 0 bars), so the IS window starts 2022-01-01.
// Writes .test-data/equity-v6/ . No 2025–2026 OOS run is part of this script: that needs a separate review first.
//
// HYPOTHESES (written before the run):
//   Lane 1 (intraday ORB, sector-aligned): a stock's 09:15–09:29 range breakout, with its sector index breaking its own range
//     the same minute, RVOL >= 2.0 and price beyond VWAP, has positive net expectancy after costs. Refuted if net PF <= 1.0.
//   Lane 2 (swing debit spreads): a close above (below) the prior 20-day high (low) taken as a bull call (bear put) spread,
//     ATM vs 3% OTM, held up to 10 days, has positive net expectancy after costs. Refuted if net PF <= 1.0.
//
// Known limits, reported with the results:
//   - Option premiums are Black-Scholes at realised vol (no option chain on disk). Lane 2 is a model, not a fill record.
//   - Stock expiries are the last Thursday of the month; NSE holiday shifts are not applied.
//   - Lane 2 lot = floor(₹75k / debit): premium-at-risk sizing, not the exchange lot size.
//   - TATAMOTORS is not in NSE_EQ.json (skipped). DIVISLAB and VEDL have no 1m files (skipped).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  runOrbLane, runSwingLane, summarizeLane,
  type Day, type Min, type OrbStock, type Series,
} from "../../src/lib/research/equityV6.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const HIST = path.join(ROOT, ".data", "history");
const OUT = path.join(ROOT, ".test-data", "equity-v6");
export const IS_FROM = "2022-01-01";
export const IS_TO = "2024-12-31";
const SESSION_FROM = 555; // 09:15 IST
const SESSION_TO = 929;   // 15:29 IST, last 1m bar of the regular session

const NSE_EQ = JSON.parse(fs.readFileSync(path.join(ROOT, ".data", "instruments", "NSE_EQ.json"), "utf8")) as { symbol: string; instrumentKey: string }[];
const skipped: string[] = [];

const SECTOR_FILE: Record<string, string> = {
  BANK: "NSE_INDEX_Nifty_Bank",
  IT: "NSE_INDEX_Nifty_IT",
  AUTO: "NSE_INDEX_Nifty_Auto",
  PHARMA: "NSE_INDEX_Nifty_Pharma",
  METAL: "NSE_INDEX_Nifty_Metal",
};
const LANE1_UNIVERSE: Record<string, string[]> = {
  BANK: ["HDFCBANK", "ICICIBANK", "SBIN", "AXISBANK"],
  IT: ["TCS", "INFY", "HCLTECH", "TECHM"],
  AUTO: ["MARUTI", "BAJAJ-AUTO", "TATAMOTORS", "M&M"],
  PHARMA: ["SUNPHARMA", "CIPLA", "DRREDDY", "DIVISLAB"],
  METAL: ["TATASTEEL", "HINDALCO", "JSWSTEEL", "VEDL"],
};
const LANE2_UNIVERSE = ["RELIANCE", "ICICIBANK", "HDFCBANK", "INFY", "SBIN", "LT", "BHARTIARTL", "AXISBANK", "BAJFINANCE"];

// Reads every 1m file for a prefix whose name range overlaps the window; keeps in-window regular-session bars only.
export function loadMinutes(prefix: string): Map<string, Min[]> {
  const files = fs.readdirSync(HIST).filter((f) => {
    const m = f.match(/^(.*)_1m_(\d{4}-\d{2}-\d{2})_(\d{4}-\d{2}-\d{2})\.json$/);
    return !!m && m[1] === prefix && m[2]! <= IS_TO && m[3]! >= IS_FROM;
  });
  const byDay = new Map<string, Map<number, Min>>();
  for (const f of files) {
    const rows = JSON.parse(fs.readFileSync(path.join(HIST, f), "utf8")) as { timestamp: string; open: number; high: number; low: number; close: number; volume: number | null }[];
    for (const r of rows) {
      const day = r.timestamp.slice(0, 10);
      if (day < IS_FROM || day > IS_TO) continue;
      const m = Number(r.timestamp.slice(11, 13)) * 60 + Number(r.timestamp.slice(14, 16));
      if (m < SESSION_FROM || m > SESSION_TO) continue;
      const mins = byDay.get(day) ?? new Map<number, Min>();
      if (!mins.has(m)) mins.set(m, { m, ts: r.timestamp, o: r.open, h: r.high, l: r.low, c: r.close, v: r.volume ?? 0 });
      byDay.set(day, mins);
    }
  }
  return new Map([...byDay].map(([day, mins]) => [day, [...mins.values()].sort((a, b) => a.m - b.m)]));
}

function loadEquity(symbol: string): Map<string, Min[]> | null {
  const isin = NSE_EQ.find((x) => x.symbol === symbol)?.instrumentKey.split("|")[1];
  if (!isin) { skipped.push(`${symbol}: not in NSE_EQ.json`); return null; }
  const days = loadMinutes(`NSE_EQ_${isin}`);
  if (!days.size) { skipped.push(`${symbol}: no 1m files on disk`); return null; }
  return days;
}

// Last Thursday of a month (1-based month). Date.UTC(y, m, 0) is the last day of month m.
function lastThursday(year: number, month: number): string {
  const lastDom = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const dow = new Date(Date.UTC(year, month - 1, lastDom)).getUTCDay();
  return new Date(Date.UTC(year, month - 1, lastDom - ((dow - 4 + 7) % 7))).toISOString().slice(0, 10);
}

// Monthly stock expiry on or after a day: last Thursday of the month, else next month's. Holiday shifts not applied.
export function stockExpiry(day: string): string {
  const [y, m] = day.split("-").map(Number) as [number, number];
  const thisMonth = lastThursday(y, m);
  if (thisMonth >= day) return thisMonth;
  return m === 12 ? lastThursday(y + 1, 1) : lastThursday(y, m + 1);
}

function toDaily(days: Map<string, Min[]>): Day[] {
  const out: Day[] = [];
  for (const day of [...days.keys()].sort()) {
    const bars = days.get(day)!;
    if (bars.length < 100) continue; // skip short or partial sessions
    out.push({ day, o: bars[0]!.o, h: Math.max(...bars.map((b) => b.h)), l: Math.min(...bars.map((b) => b.l)), c: bars[bars.length - 1]!.c });
  }
  return out;
}

function main() {
  const sectorDays = new Map<string, Map<string, Min[]>>();
  for (const [sector, file] of Object.entries(SECTOR_FILE)) {
    const bars = loadMinutes(file);
    if (bars.size) sectorDays.set(sector, bars);
    else skipped.push(`sector ${sector}: no 1m index file`);
  }

  const stocks: OrbStock[] = [];
  for (const [sector, symbols] of Object.entries(LANE1_UNIVERSE)) {
    if (!sectorDays.has(sector)) continue;
    for (const symbol of symbols) {
      const days = loadEquity(symbol);
      if (days) stocks.push({ symbol, sector, days });
    }
  }
  const lane1 = runOrbLane({ stocks, sectorDays });

  const series: Series[] = [];
  for (const symbol of LANE2_UNIVERSE) {
    const days = loadEquity(symbol);
    if (days) series.push({ symbol, days: toDaily(days) });
  }
  const lane2 = runSwingLane({ series, expiryOn: stockExpiry });

  const report = {
    window: { from: IS_FROM, to: IS_TO },
    oosRun: false,
    skipped,
    lane1: { name: "L1 intraday ORB, sector-aligned", universe: stocks.map((s) => s.symbol), summary: summarizeLane(lane1.trades, lane1.maxDrawdownPct) },
    lane2: { name: "L2 swing debit spreads", universe: series.map((s) => s.symbol), summary: summarizeLane(lane2.trades, lane2.maxDrawdownPct) },
  };
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, "is-2022-2024.json"), JSON.stringify({ ...report, trades: { lane1: lane1.trades, lane2: lane2.trades } }, null, 1));
  console.log(JSON.stringify(report, null, 2));
}

if (process.argv[1]?.endsWith("equity-v6-intraday-spreads.ts")) main();
