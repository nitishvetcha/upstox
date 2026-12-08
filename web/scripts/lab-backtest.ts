// npm run lab:backtest [-- --limit=N]
// Replays the two Strategy Lab profiles over stored 1-minute NSE equity history in .data/history, once with the timed exit
// and once untimed (A/B), on the full history and on the 2026 slice. Read-only on the history; writes results under
// .test-data/lab-backtest/<run>/. Places no orders and touches no paper ledger.
import * as fs from "node:fs";
import * as path from "node:path";
import { LAB_PROFILES, type LabProfile } from "../src/lib/lab/profiles.ts";
import { replayStockIntraday, type StockReplayTrade } from "../src/lib/lab/stocks.ts";
import { LAB_STOCK_UNIVERSE } from "../src/lib/lab/stockUniverse.ts";
import { resampleSessions } from "../src/lib/lab/bars.ts";
import { replayLabProfile, summarizeByGrade, summarizeReplay, type LabBacktestSummary } from "../src/lib/lab/backtest.ts";
import type { LabTradeResult } from "../src/lib/lab/simulate.ts";
import type { Candle } from "../src/lib/types.ts";

const HISTORY_DIR = path.join(process.cwd(), ".data", "history");
const OUT_ROOT = path.join(process.cwd(), ".test-data", "lab-backtest");
const limitArg = process.argv.find((a) => a.startsWith("--limit="));
const limit = limitArg ? Number(limitArg.split("=")[1]) : Infinity;

// Files are named NSE_EQ_<isin>_1m_<from>_<to>.json and hold oldest-first 1-minute bars in chunks.
function instrumentFiles(): Map<string, string[]> {
  const byInstrument = new Map<string, string[]>();
  for (const file of fs.readdirSync(HISTORY_DIR).sort()) {
    const match = /^(NSE_EQ_[^_]+)_1m_/.exec(file);
    if (!match) continue;
    byInstrument.set(match[1]!, [...(byInstrument.get(match[1]!) ?? []), file]);
  }
  return byInstrument;
}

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

const MODES = [
  { mode: "TIMED", timed: true },
  { mode: "UNTIMED", timed: false },
] as const;

const instruments = [...instrumentFiles().entries()].slice(0, limit);
// The equity profile replays on its own (see replayStockIntraday); the index lanes replay on the two-mode path below.
const INDEX_PROFILES = LAB_PROFILES.filter((p): p is Exclude<LabProfile, "lab-stocks-intraday"> => p !== "lab-stocks-intraday");
// key: `${profile}|${mode}` -> every trade across instruments
const trades = new Map<string, LabTradeResult[]>();
for (const profile of INDEX_PROFILES) for (const { mode } of MODES) trades.set(`${profile}|${mode}`, []);
const stockBars = new Map<string, Candle[]>();
const symbolByKey = new Map(LAB_STOCK_UNIVERSE.map((u) => [u.instrumentKey, u.symbol]));
for (const [key, files] of instruments) {
  const bars = loadMinuteBars(files);
  for (const profile of INDEX_PROFILES) {
    for (const { mode, timed } of MODES) trades.get(`${profile}|${mode}`)!.push(...replayLabProfile(profile, bars, timed));
  }
  const symbol = symbolByKey.get(`NSE_EQ|${key.replace("NSE_EQ_", "")}`);
  if (symbol) stockBars.set(symbol, resampleSessions(bars, 5).flat());
}
const stockTrades: StockReplayTrade[] = replayStockIntraday(stockBars);

// In-sample 2022–2024 and out-of-sample 2025–2026 are the split the lanes are judged on; FULL is kept for reference.
const inSample = (date: string) => date >= "2022-01-01" && date <= "2024-12-31";
const outOfSample = (date: string) => date >= "2025-01-01" && date <= "2026-12-31";
const SLICES = [
  { slice: "FULL", keep: (_date: string) => true },
  { slice: "IS 22-24", keep: inSample },
  { slice: "OOS 25-26", keep: outOfSample },
] as const;

type Row = { profile: string; mode: string; slice: string; summary: LabBacktestSummary };
const rows: Row[] = [];
for (const profile of INDEX_PROFILES) {
  for (const { mode } of MODES) {
    const all = trades.get(`${profile}|${mode}`)!;
    for (const { slice, keep } of SLICES) rows.push({ profile, mode, slice, summary: summarizeReplay(profile, all.filter((t) => keep(t.date))) });
  }
}

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const outDir = path.join(OUT_ROOT, stamp);
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, "summary.json"), JSON.stringify({ generatedAt: new Date().toISOString(), instruments: instruments.length, rows }, null, 2));
for (const profile of INDEX_PROFILES) {
  for (const { mode } of MODES) {
    const header = "profile,date,direction,kind,signalTime,entry,stop,exitTime,exitPrice,exitReason,grossR,minutesHeld,score,grade";
    const body = trades.get(`${profile}|${mode}`)!.map((t) => [t.profile, t.date, t.direction, t.kind, t.signalTime, t.entry, t.stop, t.exitTime, t.exitPrice, t.exitReason, t.grossR, t.minutesHeld, t.score ?? "", t.grade ?? ""].join(","));
    fs.writeFileSync(path.join(outDir, `trades-${profile}-${mode}.csv`), [header, ...body].join("\n") + "\n");
  }
}

const fmt = (n: number | null, digits = 2) => (n === null ? "n/a" : n.toFixed(digits));
console.log(`Basis: ${rows[0]!.summary.basis} (${instruments.length} instruments, stored 1m equity history)`);
console.log(`Net R: ${rows[0]!.summary.netRNote}.`);
console.log("\nProfile          Exit      Slice  Trades  WinRate  GrossR    AvgR     PF");
for (const r of rows) {
  const s = r.summary;
  const winRate = s.winRate === null ? "n/a" : `${(s.winRate * 100).toFixed(1)}%`;
  console.log(`${r.profile.padEnd(16)} ${r.mode.padEnd(9)} ${r.slice.padEnd(6)} ${String(s.trades).padStart(6)}  ${winRate.padStart(7)}  ${fmt(s.grossR).padStart(7)}  ${fmt(s.avgGrossR, 3).padStart(7)}  ${fmt(s.profitFactor).padStart(6)}`);
}
console.log("\nBy conviction grade (TIMED, FULL)");
console.log("Profile          Grade  Trades  WinRate  GrossR   PF");
for (const profile of INDEX_PROFILES) {
  for (const { grade, summary: s } of summarizeByGrade(profile, trades.get(`${profile}|TIMED`)!)) {
    const winRate = s.winRate === null ? "n/a" : `${(s.winRate * 100).toFixed(1)}%`;
    console.log(`${profile.padEnd(16)} ${grade.padEnd(5)} ${String(s.trades).padStart(6)}  ${winRate.padStart(7)}  ${fmt(s.grossR).padStart(7)}  ${fmt(s.profitFactor).padStart(5)}`);
  }
}

// Equity lane: same instruments, its own rules. Gross R is on price; Net R deducts modeled intraday charges in R.
const stockCsv = ["symbol,date,direction,signalTime,exitTime,entry,exitPrice,exitReason,grade,quantity,grossR,netR", ...stockTrades.map((t) => [t.symbol, t.date, t.direction, t.signalTime, t.exitTime, t.entry, t.exitPrice, t.exitReason, t.grade, t.quantity, t.grossR, t.netR].join(","))];
fs.writeFileSync(path.join(outDir, "trades-lab-stocks-intraday.csv"), stockCsv.join("\n") + "\n");
function stockSummary(list: StockReplayTrade[]) {
  const wins = list.filter((t) => t.netR > 0).length;
  const gw = list.filter((t) => t.grossR > 0).reduce((a, t) => a + t.grossR, 0);
  const gl = -list.filter((t) => t.grossR < 0).reduce((a, t) => a + t.grossR, 0);
  const nw = list.filter((t) => t.netR > 0).reduce((a, t) => a + t.netR, 0);
  const nl = -list.filter((t) => t.netR < 0).reduce((a, t) => a + t.netR, 0);
  return {
    trades: list.length,
    winRate: list.length ? wins / list.length : null,
    grossR: list.reduce((a, t) => a + t.grossR, 0),
    netR: list.reduce((a, t) => a + t.netR, 0),
    pfGross: gl > 0 ? gw / gl : null,
    pfNet: nl > 0 ? nw / nl : null,
  };
}
console.log("\nlab-stocks-intraday (equity, 5m, 15:15 square-off; NIFTY gate not applied: no NIFTY intraday history)");
console.log("Slice     Trades  WinRate  GrossR    NetR   PF(gross)  PF(net)");
for (const { slice, keep } of SLICES) {
  const s = stockSummary(stockTrades.filter((t) => keep(t.date)));
  const fm = (n: number | null) => (n === null ? "n/a" : n.toFixed(2));
  console.log(`${slice.padEnd(9)} ${String(s.trades).padStart(6)}  ${(s.winRate === null ? "n/a" : `${(s.winRate * 100).toFixed(1)}%`).padStart(7)}  ${fm(s.grossR).padStart(7)}  ${fm(s.netR).padStart(7)}  ${fm(s.pfGross).padStart(9)}  ${fm(s.pfNet).padStart(7)}`);
}

// Side-by-side: in-sample vs out-of-sample for each lane. Index lanes have no cost model yet, so Net R and Net PF are n/a.
const fm2 = (n: number | null) => (n === null ? "n/a" : n.toFixed(2));
const pct = (n: number | null) => (n === null ? "n/a" : `${(n * 100).toFixed(1)}%`);
console.log("\nIn-sample 2022–2024 vs out-of-sample 2025–2026 (TIMED exits for index lanes)");
console.log("Lane                    Period     Trades  WinRate   GrossR    NetR   PF(gross)  PF(net)");
for (const profile of INDEX_PROFILES) {
  if (profile === "lab-options-runner") {
    console.log(`${profile.padEnd(23)} IS 22-24    no replay: the runner's overnight hold is not modelled`);
    console.log(`${profile.padEnd(23)} OOS 25-26   no replay: the runner's overnight hold is not modelled`);
    continue;
  }
  for (const period of ["IS 22-24", "OOS 25-26"] as const) {
    const keep = period === "IS 22-24" ? inSample : outOfSample;
    const s = summarizeReplay(profile, trades.get(`${profile}|TIMED`)!.filter((t) => keep(t.date)));
    console.log(`${profile.padEnd(23)} ${period.padEnd(10)} ${String(s.trades).padStart(6)}  ${pct(s.winRate).padStart(7)}  ${fm2(s.grossR).padStart(7)}  ${"n/a".padStart(6)}  ${fm2(s.profitFactor).padStart(9)}  ${"n/a".padStart(7)}`);
  }
}
for (const period of ["IS 22-24", "OOS 25-26"] as const) {
  const keep = period === "IS 22-24" ? inSample : outOfSample;
  const s = stockSummary(stockTrades.filter((t) => keep(t.date)));
  console.log(`${"lab-stocks-intraday".padEnd(23)} ${period.padEnd(10)} ${String(s.trades).padStart(6)}  ${pct(s.winRate).padStart(7)}  ${fm2(s.grossR).padStart(7)}  ${fm2(s.netR).padStart(6)}  ${fm2(s.pfGross).padStart(9)}  ${fm2(s.pfNet).padStart(7)}`);
}
console.log("Relative Strength vs NIFTY (lane 4 as specified): not run, no NIFTY intraday history stored yet (see scripts/fetch-index-history.ts).");
console.log("\nlab-stocks-intraday by grade (FULL)");
for (const grade of ["A+", "A"] as const) {
  const s = stockSummary(stockTrades.filter((t) => t.grade === grade));
  console.log(`${grade.padEnd(5)} ${String(s.trades).padStart(6)}  ${(s.winRate === null ? "n/a" : `${(s.winRate * 100).toFixed(1)}%`).padStart(7)}  ${String(s.grossR.toFixed(2)).padStart(7)}  netR ${s.netR.toFixed(2)}  PF(net) ${s.pfNet === null ? "n/a" : s.pfNet.toFixed(2)}`);
}
console.log(`Written: ${outDir}`);
