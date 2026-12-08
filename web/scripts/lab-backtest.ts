// npm run lab:backtest [-- --limit=N]
// Replays the two Strategy Lab profiles over stored 1-minute NSE equity history in .data/history, once with the timed exit
// and once untimed (A/B), on the full history and on the 2026 slice. Read-only on the history; writes results under
// .test-data/lab-backtest/<run>/. Places no orders and touches no paper ledger.
import * as fs from "node:fs";
import * as path from "node:path";
import { LAB_PROFILES } from "../src/lib/lab/profiles.ts";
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
// key: `${profile}|${mode}` -> every trade across instruments
const trades = new Map<string, LabTradeResult[]>();
for (const profile of LAB_PROFILES) for (const { mode } of MODES) trades.set(`${profile}|${mode}`, []);
for (const [, files] of instruments) {
  const bars = loadMinuteBars(files);
  for (const profile of LAB_PROFILES) {
    for (const { mode, timed } of MODES) trades.get(`${profile}|${mode}`)!.push(...replayLabProfile(profile, bars, timed));
  }
}

const SLICES = [
  { slice: "FULL", keep: (_t: LabTradeResult) => true },
  { slice: "2026", keep: (t: LabTradeResult) => t.date.startsWith("2026-") },
] as const;

type Row = { profile: string; mode: string; slice: string; summary: LabBacktestSummary };
const rows: Row[] = [];
for (const profile of LAB_PROFILES) {
  for (const { mode } of MODES) {
    const all = trades.get(`${profile}|${mode}`)!;
    for (const { slice, keep } of SLICES) rows.push({ profile, mode, slice, summary: summarizeReplay(profile, all.filter(keep)) });
  }
}

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const outDir = path.join(OUT_ROOT, stamp);
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, "summary.json"), JSON.stringify({ generatedAt: new Date().toISOString(), instruments: instruments.length, rows }, null, 2));
for (const profile of LAB_PROFILES) {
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
for (const profile of LAB_PROFILES) {
  for (const { grade, summary: s } of summarizeByGrade(profile, trades.get(`${profile}|TIMED`)!)) {
    const winRate = s.winRate === null ? "n/a" : `${(s.winRate * 100).toFixed(1)}%`;
    console.log(`${profile.padEnd(16)} ${grade.padEnd(5)} ${String(s.trades).padStart(6)}  ${winRate.padStart(7)}  ${fmt(s.grossR).padStart(7)}  ${fmt(s.profitFactor).padStart(5)}`);
  }
}
console.log(`Written: ${outDir}`);
