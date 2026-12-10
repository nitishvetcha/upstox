// Durable tally of 5m Candle Lab regime rejections, one line per unique signal. The collector re-scans a signal every cycle
// while it is fresh, so each signal is counted once per day: the key is checked before a line is appended. Persisted so a
// restart does not zero the EOD digest.
import fs from "node:fs";
import path from "node:path";
import { dataRoot } from "../dataRoot.ts";
import { REGIME_CODES, zeroRegimeCounts, type RegimeCode } from "./candleRegime.ts";

interface RegimeRow { day: string; key: string; code: RegimeCode }

export function regimeLogFile(): string {
  return path.join(dataRoot(), "lab-regime-events.jsonl");
}

function readRows(file: string): RegimeRow[] {
  if (!fs.existsSync(file)) return [];
  const rows: RegimeRow[] = [];
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line) continue;
    try {
      const r = JSON.parse(line) as RegimeRow;
      if (typeof r.day === "string" && typeof r.key === "string" && REGIME_CODES.includes(r.code)) rows.push(r);
    } catch {
      // A torn last line from a crash is skipped; the rest of the log still counts.
    }
  }
  return rows;
}

export function recordRegimeEvent(day: string, key: string, code: RegimeCode, file: string = regimeLogFile()): void {
  if (readRows(file).some((r) => r.day === day && r.key === key)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify({ day, key, code })}\n`);
}

export function regimeCountsOn(day: string, file: string = regimeLogFile()): Record<RegimeCode, number> {
  const counts = zeroRegimeCounts();
  for (const r of readRows(file)) if (r.day === day) counts[r.code]++;
  return counts;
}
