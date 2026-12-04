// npm run lab:backtest [-- --limit=N]
// Replays the two Strategy Lab profiles over stored 1-minute NSE equity history in .data/history. Read-only on the
// history; writes results under .test-data/lab-backtest/<run>/. Places no orders and touches no paper ledger.
import * as fs from "node:fs";
import * as path from "node:path";
import { LAB_PROFILES } from "../src/lib/lab/profiles.ts";
import { replayLabProfile, summarizeReplay, type LabBacktestSummary } from "../src/lib/lab/backtest.ts";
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

const instruments = [...instrumentFiles().entries()].slice(0, limit);
const trades = new Map<string, LabTradeResult[]>(LAB_PROFILES.map((p) => [p, []]));
for (const [, files] of instruments) {
  const bars = loadMinuteBars(files);
  for (const profile of LAB_PROFILES) trades.get(profile)!.push(...replayLabProfile(profile, bars));
}

const summaries: LabBacktestSummary[] = LAB_PROFILES.map((p) => summarizeReplay(p, trades.get(p)!));
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const outDir = path.join(OUT_ROOT, stamp);
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, "summary.json"), JSON.stringify({ generatedAt: new Date().toISOString(), instruments: instruments.length, summaries }, null, 2));
for (const profile of LAB_PROFILES) {
  const header = "profile,date,direction,kind,signalTime,entry,stop,exitTime,exitPrice,exitReason,grossR,minutesHeld";
  const rows = trades.get(profile)!.map((t) => [t.profile, t.date, t.direction, t.kind, t.signalTime, t.entry, t.stop, t.exitTime, t.exitPrice, t.exitReason, t.grossR, t.minutesHeld].join(","));
  fs.writeFileSync(path.join(outDir, `trades-${profile}.csv`), [header, ...rows].join("\n") + "\n");
}

const fmt = (n: number | null, digits = 2) => (n === null ? "n/a" : n.toFixed(digits));
console.log(`Basis: ${summaries[0]!.basis} (${instruments.length} instruments, stored 1m equity history)`);
console.log("Profile          Trades  WinRate  GrossR   AvgR    PF     NetR");
for (const s of summaries) {
  console.log(`${s.profile.padEnd(16)} ${String(s.trades).padStart(6)}  ${fmt(s.winRate === null ? null : s.winRate * 100, 1).padStart(6)}%  ${fmt(s.grossR).padStart(7)}  ${fmt(s.avgGrossR, 3).padStart(6)}  ${fmt(s.profitFactor).padStart(5)}  n/a`);
}
console.log(`Net R: ${summaries[0]!.netRNote}.`);
console.log(`Written: ${outDir}`);
