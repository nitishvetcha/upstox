// Equity-V7 research, IN-SAMPLE only (2022-01-01..2024-12-31). RESEARCH ONLY: nothing here places an order or touches a strategy.
// Bars come from .data/history through the V6 loader, which drops every bar after 2024-12-31. 2025–2026 is not read, and no
// OOS run is part of this script. Writes .test-data/equity-v7/.
//
// HYPOTHESES (written before the run):
//   Lane 1 (stocks-in-play, VWAP + EMA9 reclaim, MIS): the top five liquid stocks at 09:30 with |gap| >= 1.5% or opening
//     15-minute RVOL >= 3.0x, whose sector index moves the same way, produce a positive net expectancy when entered on a
//     reclaim of session VWAP and EMA9 after 09:30 (1.2x ATR stop, 2R target, 15:10 square-off). Refuted if net PF <= 1.0.
//   Lane 2 (risk-sized debit spreads, regime and earnings gated): long breakouts in NIFTY > EMA200 with breadth >= 60% and
//     rising, outside ±3 sessions of results, taken as ATM vs 3% OTM call spreads sized to ₹3,750 of risk, have positive
//     net expectancy. Refuted if net PF <= 1.0. Lane 2 runs only when its two inputs are on disk (see below).
//
// Lane 2 needs two inputs that are not in the repo. Without them it does not run (fail closed):
//   .data/instruments/FO_LOT_SIZES.json          { "SYMBOL": lotSize, ... } as of each entry date in 2022–2024
//   .data/instruments/EARNINGS_IS_2022_2024.json { "SYMBOL": ["YYYY-MM-DD", ...] } results dates for each lane 2 symbol
// Stock lot sizes changed during 2022–2024, so one current table is not enough. A missing symbol is skipped, never guessed.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { IS_FROM, IS_TO, loadMinutes, stockExpiry } from "./equity-v6-intraday-spreads.ts";
import { runRiskSizedSpreadLane, runStockInPlayLane, regimeByDay, type StockInPlay } from "../../src/lib/research/equityV7.ts";
import { summarizeLane, type Day, type Min } from "../../src/lib/research/equityV6.ts";
import { LAB_STOCK_UNIVERSE } from "../../src/lib/lab/stockUniverse.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const OUT = path.join(ROOT, ".test-data", "equity-v7");
const NSE_EQ = JSON.parse(fs.readFileSync(path.join(ROOT, ".data", "instruments", "NSE_EQ.json"), "utf8")) as { symbol: string; instrumentKey: string }[];

const SECTOR_FILE: Record<string, string> = {
  BANK: "NSE_INDEX_Nifty_Bank", IT: "NSE_INDEX_Nifty_IT", AUTO: "NSE_INDEX_Nifty_Auto", PHARMA: "NSE_INDEX_Nifty_Pharma", METAL: "NSE_INDEX_Nifty_Metal",
};
const LANE1_UNIVERSE: Record<string, string[]> = {
  BANK: ["HDFCBANK", "ICICIBANK", "SBIN", "AXISBANK"],
  IT: ["TCS", "INFY", "HCLTECH", "TECHM"],
  AUTO: ["MARUTI", "BAJAJ-AUTO", "TATAMOTORS", "M&M"],
  PHARMA: ["SUNPHARMA", "CIPLA", "DRREDDY", "DIVISLAB"],
  METAL: ["TATASTEEL", "HINDALCO", "JSWSTEEL", "VEDL"],
};
const LANE2_UNIVERSE = ["RELIANCE", "ICICIBANK", "HDFCBANK", "INFY", "SBIN", "LT", "BHARTIARTL", "AXISBANK", "BAJFINANCE"];

const skipped: string[] = [];

function isinOf(symbol: string): string | null {
  const isin = NSE_EQ.find((x) => x.symbol === symbol)?.instrumentKey.split("|")[1] ?? null;
  if (!isin) skipped.push(`${symbol}: not in NSE_EQ.json`);
  return isin;
}

function minutesOf(symbol: string): Map<string, Min[]> | null {
  const isin = isinOf(symbol);
  if (!isin) return null;
  const days = loadMinutes(`NSE_EQ_${isin}`);
  if (!days.size) { skipped.push(`${symbol}: no 1m files on disk`); return null; }
  return days;
}

// Daily OHLC from the regular session's minute bars; sessions with fewer than 100 bars are dropped.
function toDaily(days: Map<string, Min[]>): Day[] {
  const out: Day[] = [];
  for (const day of [...days.keys()].sort()) {
    const bars = days.get(day)!;
    if (bars.length < 100) continue;
    out.push({ day, o: bars[0]!.o, h: Math.max(...bars.map((b) => b.h)), l: Math.min(...bars.map((b) => b.l)), c: bars[bars.length - 1]!.c });
  }
  return out;
}

function readJson<T>(file: string): T | null {
  const p = path.join(ROOT, ".data", "instruments", file);
  return fs.existsSync(p) ? (JSON.parse(fs.readFileSync(p, "utf8")) as T) : null;
}

function main() {
  // ── Lane 1 ────────────────────────────────────────────────────────────────────
  const sectorDays = new Map<string, Map<string, Min[]>>();
  for (const [sector, file] of Object.entries(SECTOR_FILE)) {
    const bars = loadMinutes(file);
    if (bars.size) sectorDays.set(sector, bars);
    else skipped.push(`sector ${sector}: no 1m index file`);
  }
  const stocks: StockInPlay[] = [];
  for (const [sector, symbols] of Object.entries(LANE1_UNIVERSE)) {
    if (!sectorDays.has(sector)) continue;
    for (const symbol of symbols) {
      const days = minutesOf(symbol);
      if (days) stocks.push({ symbol, sector, days });
    }
  }
  const lane1 = runStockInPlayLane({ stocks, sectorDays });

  // ── Lane 2 ────────────────────────────────────────────────────────────────────
  const lotSizes = readJson<Record<string, number>>("FO_LOT_SIZES.json");
  const earnings = readJson<Record<string, string[]>>("EARNINGS_IS_2022_2024.json");
  const lane2Blockers: string[] = [];
  if (!lotSizes) lane2Blockers.push("missing .data/instruments/FO_LOT_SIZES.json (stock F&O lot sizes for 2022–2024)");
  if (!earnings) lane2Blockers.push("missing .data/instruments/EARNINGS_IS_2022_2024.json (results dates for the ±3-session blackout)");

  let lane2: ReturnType<typeof runRiskSizedSpreadLane> | null = null;
  let regimeDays = 0;
  if (lane2Blockers.length === 0) {
    const nifty = toDaily(loadMinutes("NSE_INDEX_Nifty_50"));
    const breadthUniverse: { days: Day[] }[] = [];
    for (const u of LAB_STOCK_UNIVERSE) {
      const days = minutesOf(u.symbol);
      if (days) breadthUniverse.push({ days: toDaily(days) });
    }
    const regime = regimeByDay(nifty, breadthUniverse);
    regimeDays = regime.size;
    const series = LANE2_UNIVERSE.flatMap((symbol) => {
      const days = minutesOf(symbol);
      return days ? [{ symbol, days: toDaily(days) }] : [];
    });
    lane2 = runRiskSizedSpreadLane({
      series,
      regime,
      expiryOn: stockExpiry,
      lotSize: (symbol) => lotSizes![symbol] ?? null,
      // A symbol with no entry in the calendar is unknown, not clean: no entry (fail closed).
      blackout: (symbol, day) => {
        const dates = earnings![symbol];
        if (!dates) return null;
        return dates.some((d) => Math.abs(tradingDaysBetween(d, day)) <= 3);
      },
    });
  }

  const report = {
    window: { from: IS_FROM, to: IS_TO },
    oosRun: false,
    skipped,
    lane1: {
      name: "L1 stocks-in-play, VWAP + EMA9 reclaim (MIS)",
      universe: stocks.map((s) => s.symbol),
      selectedDays: lane1.selectedDays,
      summary: summarizeLane(lane1.trades, lane1.maxDrawdownPct),
    },
    lane2: lane2
      ? { name: "L2 risk-sized debit spreads", summary: summarizeLane(lane2.trades, lane2.maxDrawdownPct), skipped: lane2.skipped }
      : { name: "L2 risk-sized debit spreads", status: "BLOCKED", blockers: lane2Blockers },
    regimeDays,
  };
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, "is-2022-2024.json"), JSON.stringify({ ...report, trades: { lane1: lane1.trades, lane2: lane2?.trades ?? [] } }, null, 1));
  console.log(JSON.stringify(report, null, 2));
}

// Session distance between two dates, counted in weekdays. NSE holidays are NOT applied, so the ±3-session blackout can be
// off by a holiday; the blackout check is the one input that needs a real session calendar before lane 2 is trusted.
function tradingDaysBetween(a: string, b: string): number {
  const weekdays = (from: string, to: string) => {
    let n = 0;
    for (let t = Date.parse(`${from}T12:00:00+05:30`); t < Date.parse(`${to}T12:00:00+05:30`); t += 86_400_000) {
      const dow = new Date(t).getUTCDay();
      if (dow !== 0 && dow !== 6) n++;
    }
    return n;
  };
  return a <= b ? weekdays(a, b) : -weekdays(b, a);
}

if (process.argv[1]?.endsWith("equity-v7-catalyst-risksized.ts")) main();
