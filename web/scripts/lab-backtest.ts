// npm run lab:backtest
// Replays the lab lanes over stored 1-minute history in .data/history and writes results under .test-data/lab-backtest/<run>/.
// Places no orders and touches no paper ledger.
//   Index lanes (candle, pullback, runner): NIFTY 50 and BANKNIFTY bars priced through the MODELLED option premium
//     (src/lib/lab/optionReplay.ts): Black-Scholes on the index, assumed vol, spread and NSE option charges. Not market premiums.
//   Stocks lane: NSE equity 5m bars with the NIFTY relative-strength gate, printed with and without the gate.
// In-sample 2022–2024 and out-of-sample 2025–2026 are printed side by side.
import * as fs from "node:fs";
import * as path from "node:path";
import { replayStockIntraday, type StockReplayTrade } from "../src/lib/lab/stocks.ts";
import { LAB_STOCK_UNIVERSE } from "../src/lib/lab/stockUniverse.ts";
import { resampleSessions } from "../src/lib/lab/bars.ts";
import { replayIndexLane, replayIndexRunner, summarizeOptionTrades, type IndexId, type OptionTrade } from "../src/lib/lab/optionReplay.ts";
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
// so the volume ratios they need are unavailable and the pullback's RVOL gate cannot pass on index bars.
const indexBars = new Map<IndexId, Candle[]>();
for (const id of ["NIFTY", "BANKNIFTY"] as const) {
  if (INDEX_FILES[id].length) indexBars.set(id, loadMinuteBars(INDEX_FILES[id]).map((c) => ({ ...c, volume: c.volume ? c.volume : null })));
}
const niftyFiveMinute = indexBars.has("NIFTY") ? resampleSessions(indexBars.get("NIFTY")!, 5).flat() : [];

// Option-model trades per index lane (TIMED exits, ATM). Lane ids: the candle lane, the 5m pullback, the overnight runner.
type Lane = "lab-candle-5m" | "lab-scalp-2m" | "lab-options-runner";
const optionTrades = new Map<Lane, OptionTrade[]>();
for (const lane of ["lab-candle-5m", "lab-scalp-2m", "lab-options-runner"] as Lane[]) optionTrades.set(lane, []);
for (const [index, bars] of indexBars) {
  optionTrades.get("lab-candle-5m")!.push(...replayIndexLane("lab-candle-5m", bars, index, "ATM", true));
  optionTrades.get("lab-scalp-2m")!.push(...replayIndexLane("lab-scalp-2m", bars, index, "ATM", true));
  optionTrades.get("lab-options-runner")!.push(...replayIndexRunner(bars, index));
}

// Stock lane: the same instruments as before, with and without the NIFTY relative-strength gate.
const symbolByKey = new Map(LAB_STOCK_UNIVERSE.map((u) => [u.instrumentKey, u.symbol]));
const stockBars = new Map<string, Candle[]>();
for (const [key, files] of [...equityByInstrument.entries()].slice(0, limit)) {
  const symbol = symbolByKey.get(`NSE_EQ|${key.replace("NSE_EQ_", "")}`);
  if (symbol) stockBars.set(symbol, resampleSessions(loadMinuteBars(files), 5).flat());
}
const stockTradesGated: StockReplayTrade[] = replayStockIntraday(stockBars, niftyFiveMinute.length ? niftyFiveMinute : undefined);
const stockTradesUngated: StockReplayTrade[] = replayStockIntraday(stockBars);

const IS = (date: string) => date >= "2022-01-01" && date <= "2024-12-31";
const OOS = (date: string) => date >= "2025-01-01" && date <= "2026-12-31";
const pct = (n: number | null) => (n === null ? "n/a" : `${(n * 100).toFixed(1)}%`);
const f2 = (n: number | null) => (n === null ? "n/a" : n.toFixed(2));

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
for (const [lane, trades] of optionTrades) {
  const body = trades.map((t) => [t.profile, t.index, t.moneyness, t.date, t.direction, t.kind, t.signalTime, t.expiry, t.strike, t.fill.toFixed(2), t.exitTime, t.exitPremium.toFixed(2), t.exitReason, t.minutesHeld, t.grossR, t.netR].join(","));
  fs.writeFileSync(path.join(outDir, `options-${lane}.csv`), [optionHeader, ...body].join("\n") + "\n");
}

// Side-by-side table: one row per lane and period.
type Row = { lane: string; period: string; trades: number; winRate: number | null; grossR: number; netR: number | null; pfGross: number | null; pfNet: number | null };
const rows: Row[] = [];
const LANE_LABEL: Record<Lane, string> = {
  "lab-candle-5m": "lab-candle-5m (ORB first pullback)",
  "lab-scalp-2m": "5m Trend Pullback",
  "lab-options-runner": "lab-options-runner (1-2 day hold)",
};
for (const lane of ["lab-candle-5m", "lab-scalp-2m", "lab-options-runner"] as Lane[]) {
  for (const [period, keep] of [["IS 22-24", IS], ["OOS 25-26", OOS]] as const) {
    const s = summarizeOptionTrades(optionTrades.get(lane)!.filter((t) => keep(t.date)));
    rows.push({ lane: LANE_LABEL[lane], period, trades: s.trades, winRate: s.winRate, grossR: s.grossR, netR: s.netR, pfGross: s.pfGross, pfNet: s.pfNet });
  }
}
for (const [label, list] of [["lab-stocks-intraday (NIFTY RS gate)", stockTradesGated], ["lab-stocks-intraday (no gate)", stockTradesUngated]] as const) {
  for (const [period, keep] of [["IS 22-24", IS], ["OOS 25-26", OOS]] as const) {
    const s = stockSummary(list.filter((t) => keep(t.date)));
    rows.push({ lane: label, period, trades: s.trades, winRate: s.winRate, grossR: s.grossR, netR: s.netR, pfGross: s.pfGross, pfNet: s.pfNet });
  }
}
fs.writeFileSync(path.join(outDir, "summary.json"), JSON.stringify({ generatedAt: new Date().toISOString(), rows }, null, 2));

const indexCoverage = [...indexBars].map(([id, bars]) => `${id} 1m bars ${bars.length} (${bars[0]?.timestamp.slice(0, 10)} to ${bars[bars.length - 1]?.timestamp.slice(0, 10)})`).join("; ");
console.log(`Index coverage: ${indexCoverage || "none"}`);
console.log(`Stock instruments with 5m bars: ${stockBars.size}`);
console.log("Index lanes: MODELLED option premium (Black-Scholes, assumed vol, 1% spread, NSE charges). Net R is that model, not market fills.\n");
console.log("Lane                                   Period     Trades  WinRate   GrossR     NetR  PF(gross)  PF(net)");
for (const r of rows) {
  console.log(`${r.lane.padEnd(38)} ${r.period.padEnd(10)} ${String(r.trades).padStart(6)}  ${pct(r.winRate).padStart(7)}  ${f2(r.grossR).padStart(7)}  ${f2(r.netR).padStart(7)}  ${f2(r.pfGross).padStart(9)}  ${f2(r.pfNet).padStart(7)}`);
}
console.log(`\nWritten: ${outDir}`);
