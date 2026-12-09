// npm run lab:backtest
// Replays the lab lanes over stored 1-minute history in .data/history and writes results under .test-data/lab-backtest/<run>/.
// Places no orders and touches no paper ledger.
//   Index lanes (candle, pullback, runner): NIFTY 50 and BANKNIFTY bars priced through the MODELLED option premium
//     (src/lib/lab/optionReplay.ts): Black-Scholes on the index, assumed vol, NSE option charges. Each variant runs at a 0.35%
//     liquid spread and a 1.0% stress spread. Not market premiums.
//   Stocks lane: NSE equity 5m bars, equity costs only (no option spread).
// In-sample 2022–2024 and out-of-sample 2025–2026 are printed side by side. The 2025–2026 rules were tuned on those results,
// so OOS is no longer a clean test for these lanes.
import * as fs from "node:fs";
import * as path from "node:path";
import { replayStockIntraday, type StockReplayTrade } from "../src/lib/lab/stocks.ts";
import { LAB_STOCK_UNIVERSE } from "../src/lib/lab/stockUniverse.ts";
import { resampleSessions } from "../src/lib/lab/bars.ts";
import {
  replayIndexLane, replayIndexRunner, SPREAD_LIQUID, SPREAD_STRESS, summarizeOptionTrades, type IndexId, type Moneyness, type OptionTrade,
} from "../src/lib/lab/optionReplay.ts";
import type { Candle } from "../src/lib/types.ts";

const HISTORY_DIR = path.join(process.cwd(), ".data", "history");
const OUT_ROOT = path.join(process.cwd(), ".test-data", "lab-backtest");
const limitArg = process.argv.find((a) => a.startsWith("--limit="));
const limit = limitArg ? Number(limitArg.split("=")[1]) : Infinity;

// Files hold oldest-first 1-minute bars in chunks; the same bar can appear in two chunks, so bars are de-duplicated by time.
function loadMinuteBars(files: string[]): Candle[] {
  const byTime = new Map<number, Candle>();
  for (const file of files) {
    const rows = JSON.parse(fs.readFileSync(path.join(HISTORY_DIR, file), "utf8")) as Candle[];
    for (const c of rows) {
      const t = Date.parse(c.timestamp);
      if (Number.isFinite(t) && Number.isFinite(c.open) && Number.isFinite(c.high) && Number.isFinite(c.low) && Number.isFinite(c.close)) byTime.set(t, c);
    }
  }
  return [...byTime.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => c);
}

function filesMatching(re: RegExp): string[] {
  return fs.readdirSync(HISTORY_DIR).filter((f) => re.test(f)).sort();
}

// Equity instruments: NSE_EQ_<isin>_1m_<from>_<to>.json
const equityByInstrument = new Map<string, string[]>();
for (const file of fs.readdirSync(HISTORY_DIR).sort()) {
  const match = /^(NSE_EQ_[^_]+)_1m_/.exec(file);
  if (!match) continue;
  equityByInstrument.set(match[1]!, [...(equityByInstrument.get(match[1]!) ?? []), file]);
}

const INDEX_FILES: Record<IndexId, string[]> = {
  NIFTY: filesMatching(/^NSE_INDEX_Nifty_50_1m_.*\.json$/),
  BANKNIFTY: filesMatching(/^NSE_INDEX_Nifty_Bank_1m_.*\.json$/),
};
// Upstox index candles carry volume 0 on every bar. Zero is "no volume" here: the scanners judge such bars on price (null volume),
// so the volume ratios they need are unavailable and the pullback's no-volume fallback applies.
const indexBars = new Map<IndexId, Candle[]>();
for (const id of ["NIFTY", "BANKNIFTY"] as const) {
  if (INDEX_FILES[id].length) indexBars.set(id, loadMinuteBars(INDEX_FILES[id]).map((c) => ({ ...c, volume: c.volume ? c.volume : null })));
}

// Index lanes. Each variant runs over both indices at both spreads.
type Lane = "lab-candle-5m" | "lab-scalp-2m" | "lab-options-runner";
const VARIANTS: { label: string; lane: Lane; moneyness: Moneyness }[] = [
  { label: "lab-candle-5m (ORB first pullback)", lane: "lab-candle-5m", moneyness: "ATM" },
  { label: "5m Trend Pullback", lane: "lab-scalp-2m", moneyness: "ATM" },
  { label: "lab-options-runner ATM (1-2 day hold)", lane: "lab-options-runner", moneyness: "ATM" },
];

function runLane(lane: Lane, moneyness: Moneyness, spreadPct: number): OptionTrade[] {
  const out: OptionTrade[] = [];
  for (const [index, bars] of indexBars) {
    if (lane === "lab-options-runner") out.push(...replayIndexRunner(bars, index, moneyness, spreadPct));
    else out.push(...replayIndexLane(lane, bars, index, moneyness, true, spreadPct));
  }
  return out;
}

// Stock lane: equity 5m bars, the same scanner as the live lane (VWAP-side gate not applied in the replay).
const symbolByKey = new Map(LAB_STOCK_UNIVERSE.map((u) => [u.instrumentKey, u.symbol]));
const stockBars = new Map<string, Candle[]>();
for (const [key, files] of [...equityByInstrument.entries()].slice(0, limit)) {
  const symbol = symbolByKey.get(`NSE_EQ|${key.replace("NSE_EQ_", "")}`);
  if (symbol) stockBars.set(symbol, resampleSessions(loadMinuteBars(files), 5).flat());
}
const stockTrades: StockReplayTrade[] = replayStockIntraday(stockBars);

const IS = (date: string) => date >= "2022-01-01" && date <= "2024-12-31";
const OOS = (date: string) => date >= "2025-01-01" && date <= "2026-12-31";
const pct = (n: number | null) => (n === null ? "n/a" : `${(n * 100).toFixed(1)}%`);
const f2 = (n: number | null) => (n === null ? "n/a" : n.toFixed(2));
// Peak-to-trough drop of cumulative net R, trades taken in signal-time order.
function maxDdR(list: { netR: number; signalTime: string }[]): number {
  let cum = 0, peak = 0, dd = 0;
  for (const t of [...list].sort((a, b) => a.signalTime.localeCompare(b.signalTime))) {
    cum += t.netR; peak = Math.max(peak, cum); dd = Math.max(dd, peak - cum);
  }
  return dd;
}

function stockSummary(list: StockReplayTrade[]) {
  const gw = list.filter((t) => t.netR > 0).reduce((a, t) => a + t.netR, 0);
  const gl = -list.filter((t) => t.netR < 0).reduce((a, t) => a + t.netR, 0);
  const gwG = list.filter((t) => t.grossR > 0).reduce((a, t) => a + t.grossR, 0);
  const glG = -list.filter((t) => t.grossR < 0).reduce((a, t) => a + t.grossR, 0);
  return {
    trades: list.length,
    winRate: list.length ? list.filter((t) => t.netR > 0).length / list.length : null,
    grossR: list.reduce((a, t) => a + t.grossR, 0),
    netR: list.reduce((a, t) => a + t.netR, 0),
    pfGross: glG > 0 ? gwG / glG : null,
    pfNet: gl > 0 ? gw / gl : null,
  };
}

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const outDir = path.join(OUT_ROOT, stamp);
fs.mkdirSync(outDir, { recursive: true });
const optionHeader = "profile,index,moneyness,date,direction,kind,signalTime,expiry,strike,fill,exitTime,exitPremium,exitReason,minutesHeld,grossR,netR";
const writeCsv = (file: string, trades: OptionTrade[]) => {
  const body = trades.map((t) => [t.profile, t.index, t.moneyness, t.date, t.direction, t.kind, t.signalTime, t.expiry, t.strike, t.fill.toFixed(2), t.exitTime, t.exitPremium.toFixed(2), t.exitReason, t.minutesHeld, t.grossR, t.netR].join(","));
  fs.writeFileSync(path.join(outDir, file), [optionHeader, ...body].join("\n") + "\n");
};

// One row per variant and period. Trades, WinRate and Gross come from the 0.35% run; net R and PF are shown at both spreads.
type Row = {
  lane: string; period: string; trades: string; winRate: number | null; grossR: number | null;
  netLiquid: number | null; netStress: number | null; pfGross: number | null; pfNetLiquid: number | null; pfNetStress: number | null;
  maxDdLiquid: number | null;
};
const rows: Row[] = [];
for (const v of VARIANTS) {
  const slug = `${v.lane}-${v.moneyness}`;
  const liquid = runLane(v.lane, v.moneyness, SPREAD_LIQUID);
  const stress = runLane(v.lane, v.moneyness, SPREAD_STRESS);
  writeCsv(`options-${slug}-liquid.csv`, liquid);
  writeCsv(`options-${slug}-stress.csv`, stress);
  for (const [period, keep] of [["IS 22-24", IS], ["OOS 25-26", OOS]] as const) {
    const L = summarizeOptionTrades(liquid.filter((t) => keep(t.date)));
    const S = summarizeOptionTrades(stress.filter((t) => keep(t.date)));
    rows.push({
      lane: v.label, period, trades: `${L.trades}/${S.trades}`, winRate: L.winRate, grossR: L.grossR,
      netLiquid: L.netR, netStress: S.netR, pfGross: L.pfGross, pfNetLiquid: L.pfNet, pfNetStress: S.pfNet,
      maxDdLiquid: maxDdR(liquid.filter((t) => keep(t.date))),
    });
  }
}
const stockRows = (["IS 22-24", "OOS 25-26"] as const).map((period) => {
  const keep = period === "IS 22-24" ? IS : OOS;
  const kept = stockTrades.filter((t) => keep(t.date));
  const s = stockSummary(kept);
  // Equity costs have no option spread, so the same net R fills both columns.
  return { lane: "lab-stocks-intraday (equity costs)", period, trades: String(s.trades), winRate: s.winRate, grossR: s.grossR, netLiquid: s.netR, netStress: s.netR, pfGross: s.pfGross, pfNetLiquid: s.pfNet, pfNetStress: s.pfNet, maxDdLiquid: maxDdR(kept) };
});
rows.push(...stockRows);
fs.writeFileSync(path.join(outDir, "summary.json"), JSON.stringify({ generatedAt: new Date().toISOString(), spreads: { liquid: SPREAD_LIQUID, stress: SPREAD_STRESS }, rows }, null, 2));

const indexCoverage = [...indexBars].map(([id, bars]) => `${id} 1m bars ${bars.length} (${bars[0]?.timestamp.slice(0, 10)} to ${bars[bars.length - 1]?.timestamp.slice(0, 10)})`).join("; ");
console.log(`Index coverage: ${indexCoverage || "none"}`);
console.log(`Stock instruments with 5m bars: ${stockBars.size}`);
console.log(`Index lanes: MODELLED option premium (Black-Scholes, assumed vol, NSE charges). Spreads: ${(SPREAD_LIQUID * 100).toFixed(2)}% liquid, ${(SPREAD_STRESS * 100).toFixed(1)}% stress.`);
console.log("Trades shows liquid/stress counts. Gross R and WinRate are from the liquid run. Net R and PF are modelled, not market fills.");
console.log("OOS 25-26 was used to tune these rules: it is not a clean out-of-sample test for these lanes.\n");
console.log(`${"Lane".padEnd(40)} ${"Period".padEnd(10)} ${"Trades".padStart(9)} ${"WinRate".padStart(8)} ${"GrossR".padStart(9)} ${"NetR 0.35%".padStart(10)} ${"NetR 1.0%".padStart(10)} ${"PF(gross)".padStart(10)} ${"PF 0.35%".padStart(9)} ${"PF 1.0%".padStart(8)} ${"MaxDD 0.35%".padStart(12)}`);
for (const r of rows) {
  console.log(`${r.lane.padEnd(40)} ${r.period.padEnd(10)} ${r.trades.padStart(9)} ${pct(r.winRate).padStart(8)} ${f2(r.grossR).padStart(9)} ${f2(r.netLiquid).padStart(10)} ${f2(r.netStress).padStart(10)} ${f2(r.pfGross).padStart(10)} ${f2(r.pfNetLiquid).padStart(9)} ${f2(r.pfNetStress).padStart(8)} ${f2(r.maxDdLiquid).padStart(12)}`);
}
console.log(`\nWritten: ${outDir}`);
