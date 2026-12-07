// Conviction score (0-100) and letter grade for lab setups. Pure and deterministic: the same bars always give the same score.
// Parts: trend 25, volume 25, structure 25, RSI 15, execution 10. Scanners score the first four; the collector adds execution,
// which needs the option spread and the event level that only exist when an opportunity is created.
// Every input passes a clamped ramp, so a missing or NaN value earns zero for its part rather than breaking the total.
import type { Candle } from "../types.ts";
import { istMinute } from "./bars.ts";

export type LabGrade = "A+" | "A" | "B" | "C";

export interface SetupParts {
  trend: number;
  volume: number;
  structure: number;
  rsi: number;
}

export interface ScoreBreakdown extends SetupParts {
  execution: number;
}

export interface LabScore {
  score: number;
  grade: LabGrade;
  breakdown: ScoreBreakdown;
}

// Linear ramp from `from` (0) to `to` (1), clamped. Works in both directions: from > to for "smaller is better".
export function ramp(x: number, from: number, to: number): number {
  if (!Number.isFinite(x) || from === to) return 0;
  return Math.min(1, Math.max(0, (x - from) / (to - from)));
}

const TIMEFRAME: Record<"5m" | "2m", { volumeTop: number; bodyFull: number; wickFull: number; proximityFull: number; proximityCap: number; outerLong: [number, number]; outerShort: [number, number] }> = {
  "5m": { volumeTop: 2.0, bodyFull: 0.75, wickFull: 0.12, proximityFull: 0.7, proximityCap: 1.5, outerLong: [52, 76], outerShort: [24, 48] },
  "2m": { volumeTop: 1.8, bodyFull: 0.75, wickFull: 0.15, proximityFull: 0.8, proximityCap: 1.2, outerLong: [54, 76], outerShort: [24, 46] },
};
const CORE_LONG: [number, number] = [58, 70];
const CORE_SHORT: [number, number] = [30, 42];
const BODY_ZERO = 0.5; // a body at half the range earns nothing
const WICK_ZERO = 0.5; // an opposing wick at half the range earns nothing

// RSI: full credit inside the core impulse zone, easing to 8 at the outer edge of the allowed band, zero outside it.
export function rsiPoints(rsi: number, core: [number, number], outer: [number, number]): number {
  if (!(rsi >= outer[0] && rsi <= outer[1])) return 0;
  if (rsi >= core[0] && rsi <= core[1]) return 15;
  const edge = rsi < core[0] ? ramp(rsi, outer[0], core[0]) : ramp(rsi, outer[1], core[1]);
  return Math.round(8 + 7 * edge);
}

// Share of the bar's range that sits against the trade: upper wick for a long, lower wick for a short.
export function opposingWickShare(bar: Candle, direction: "LONG" | "SHORT"): number {
  const range = bar.high - bar.low;
  if (!(range > 0)) return 0;
  const wick = direction === "LONG" ? bar.high - Math.max(bar.open, bar.close) : Math.min(bar.open, bar.close) - bar.low;
  return wick / range;
}

export interface SetupInput {
  timeframe: "5m" | "2m";
  direction: "LONG" | "SHORT";
  hasVwap: boolean;
  volumeRatio: number | null; // null: the bar has no volume, so volume scores at its floor
  volumeFloor: number; // the pattern's minimum volume multiple
  body: number; // body share of the range, 0-1
  opposingWick: number; // opposing wick share of the range, 0-1
  distanceAtr: number; // entry distance past the breakout or reach level, in ATR
  rsi: number;
}

export function scoreSetup(i: SetupInput): SetupParts {
  const t = TIMEFRAME[i.timeframe];
  const long = i.direction === "LONG";
  const volume = i.volumeRatio === null ? 12 : 12 + 13 * ramp(i.volumeRatio, i.volumeFloor, t.volumeTop);
  const structure = 25 * (ramp(i.body, BODY_ZERO, t.bodyFull) + ramp(i.opposingWick, WICK_ZERO, t.wickFull) + ramp(i.distanceAtr, t.proximityCap, t.proximityFull)) / 3;
  return {
    trend: i.hasVwap ? 25 : 15, // no VWAP yet: the EMA trend alone earns 15
    volume: Math.round(volume),
    structure: Math.round(structure),
    rsi: rsiPoints(i.rsi, long ? CORE_LONG : CORE_SHORT, long ? t.outerLong : t.outerShort),
  };
}

export interface ExecutionInput {
  timeframe: "5m" | "2m";
  minute: number; // IST minute of day of the signal bar
  spreadPct: number | null | undefined; // option bid-ask as a fraction of LTP; undefined = not measured yet (scanner stage)
  eventRisk: string | null;
}

// Execution (0-10): tight spread, the 5m prime window, and no EXTREME event day. Undefined spread costs nothing; null costs 2.
export function executionPoints(e: ExecutionInput): number {
  let points = 10;
  if (e.spreadPct === null) points -= 2;
  else if (typeof e.spreadPct === "number") {
    if (e.spreadPct > 0.0065) points -= 4;
    else if (e.spreadPct > 0.005) points -= 2;
  }
  if (e.timeframe === "5m" && (e.minute < 9 * 60 + 30 || e.minute >= 11 * 60 + 30)) points -= 2;
  if (e.eventRisk === "EXTREME") points -= 4;
  return Math.max(0, points);
}

export function gradeOf(score: number): LabGrade {
  if (score >= 85) return "A+";
  if (score >= 75) return "A";
  if (score >= 65) return "B";
  return "C";
}

const part = (x: number, max: number) => (Number.isFinite(x) ? Math.min(max, Math.max(0, x)) : 0);

export function finishScore(parts: SetupParts, execution: number): LabScore {
  const breakdown: ScoreBreakdown = {
    trend: Math.round(part(parts.trend, 25)),
    volume: Math.round(part(parts.volume, 25)),
    structure: Math.round(part(parts.structure, 25)),
    rsi: Math.round(part(parts.rsi, 15)),
    execution: Math.round(part(execution, 10)),
  };
  const score = breakdown.trend + breakdown.volume + breakdown.structure + breakdown.rsi + breakdown.execution;
  return { score, grade: gradeOf(score), breakdown };
}

// The collector's last step: the signal's scanner-stage parts plus the execution points known only at creation.
export function scoreAtCreation(parts: ScoreBreakdown, e: Omit<ExecutionInput, "timeframe" | "minute"> & { signalTime: string; timeframe: "5m" | "2m" }): LabScore {
  const execution = executionPoints({ timeframe: e.timeframe, minute: istMinute(e.signalTime), spreadPct: e.spreadPct, eventRisk: e.eventRisk });
  return finishScore(parts, execution);
}
