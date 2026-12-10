// Live option-chain IV history: one record per index per collector cycle in .data/options-audit/, and a rolling
// implied-volatility percentile (IVP) built from one ATM IV per IST session. Fail closed: with fewer than IVP_MIN_SESSIONS
// prior sessions, or no usable ATM IV today, the percentile is null and the reason says why. Nothing here feeds the engine's
// ivPercentile; that wiring is a separate decision because it changes which contracts Exec-V1 selects.
import fs from "node:fs";
import path from "node:path";
import { dataRoot } from "../dataRoot.ts";
import type { ChainSnapshotRow } from "../engine/opportunityEngine.ts";

export const IVP_MIN_SESSIONS = 20;

export interface IvCycleRecord {
  at: string;           // ISO time the chain was evaluated (quote fetch time)
  index: string;
  day: string;          // IST date
  spot: number;
  atmStrike: number;
  atmIv: number | null; // mean of the ATM call and put IV, usable provenance only
  rows: ChainSnapshotRow[];
}

// A provenance the engine already accepts for IV: independently derived or verified. Vendor-only IV is not history.
const USABLE_IV = new Set(["INDEPENDENTLY_DERIVED", "VERIFIED"]);

export function atmIvOf(rows: ChainSnapshotRow[], atmStrike: number): number | null {
  const usable = rows
    .filter((r) => r.strike === atmStrike && r.iv !== null && Number.isFinite(r.iv) && r.iv > 0 && USABLE_IV.has(r.ivProvenance ?? ""))
    .map((r) => r.iv as number);
  if (usable.length === 0) return null;
  return Math.round((usable.reduce((a, b) => a + b, 0) / usable.length) * 100) / 100;
}

export function ivHistoryDir(): string {
  return path.join(dataRoot(), "options-audit");
}

// Appends one cycle record. Best-effort by the caller: a write fault must never block a scan.
export function appendIvCycle(dir: string, record: IvCycleRecord): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(path.join(dir, `iv-${record.index.toLowerCase()}-${record.day}.jsonl`), `${JSON.stringify(record)}\n`);
}

// One value per session: the median of that session's cycle ATM IVs. Sessions before today only.
export function dailyAtmIv(dir: string, index: string, today: string): { day: string; atmIv: number }[] {
  if (!fs.existsSync(dir)) return [];
  const prefix = `iv-${index.toLowerCase()}-`;
  const byDay = new Map<string, number[]>();
  for (const file of fs.readdirSync(dir)) {
    if (!file.startsWith(prefix) || !file.endsWith(".jsonl")) continue;
    const day = file.slice(prefix.length, -".jsonl".length);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day >= today) continue;
    for (const line of fs.readFileSync(path.join(dir, file), "utf8").split("\n")) {
      if (!line) continue;
      try {
        const rec = JSON.parse(line) as IvCycleRecord;
        if (typeof rec.atmIv === "number" && Number.isFinite(rec.atmIv) && rec.atmIv > 0) {
          byDay.set(day, [...(byDay.get(day) ?? []), rec.atmIv]);
        }
      } catch {
        // a torn line is skipped, never fatal
      }
    }
  }
  return [...byDay.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([day, values]) => {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const median = sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
    return { day, atmIv: Math.round(median * 100) / 100 };
  });
}

export interface IvpResult { value: number | null; sessions: number; reason: string | null }

// Pure. IVP = share of prior sessions whose ATM IV was at or below today's, in 0–100. Null until history is sufficient.
export function ivPercentile(history: { atmIv: number }[], currentAtmIv: number | null): IvpResult {
  const sessions = history.length;
  if (currentAtmIv === null || !Number.isFinite(currentAtmIv) || currentAtmIv <= 0) {
    return { value: null, sessions, reason: "no usable ATM IV today" };
  }
  if (sessions < IVP_MIN_SESSIONS) {
    return { value: null, sessions, reason: `INSUFFICIENT_HISTORY: ${sessions} of ${IVP_MIN_SESSIONS} sessions` };
  }
  const atOrBelow = history.filter((h) => h.atmIv <= currentAtmIv).length;
  return { value: Math.round((atOrBelow / sessions) * 100), sessions, reason: null };
}
