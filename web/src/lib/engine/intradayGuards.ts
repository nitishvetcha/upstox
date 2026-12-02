// Intraday entry guards for the stock scanner. Pure: no I/O, the clock is passed in.
import { istMinutes } from "../time.ts";

export const ENTRY_WINDOW_START_MIN = 9 * 60 + 30;  // 09:30 IST: skip the erratic opening range
export const ENTRY_WINDOW_END_MIN = 14 * 60 + 15;   // 14:15 IST: no late entries before the 15:15 square-off
export const NIFTY_MAX_DROP_PCT = -0.75;
export const MIN_RVOL = 1.5;
const SESSION_OPEN_MIN = 9 * 60 + 15;
const SESSION_MINUTES = 375; // 09:15 to 15:30

// Fresh entries only inside [09:30, 14:15) IST.
export function intradayEntryWindowOpen(now: Date): boolean {
  const m = istMinutes(now).minutes;
  return m >= ENTRY_WINDOW_START_MIN && m < ENTRY_WINDOW_END_MIN;
}

// Share of the session elapsed, clamped to [1 minute, full session].
export function sessionFraction(now: Date): number {
  const elapsed = Math.min(SESSION_MINUTES, Math.max(1, istMinutes(now).minutes - SESSION_OPEN_MIN));
  return elapsed / SESSION_MINUTES;
}

// Volume so far against the volume expected by this time of day: average daily volume scaled by the elapsed session.
// This is a linear pace, not a learned intraday volume curve.
export function timeOfDayRvol(volumeSoFar: number | null | undefined, avgDailyVolume: number | null | undefined, now: Date): number | null {
  if (!(volumeSoFar && volumeSoFar > 0) || !(avgDailyVolume && avgDailyVolume > 0)) return null;
  const expected = avgDailyVolume * sessionFraction(now);
  return expected > 0 ? Math.round((volumeSoFar / expected) * 100) / 100 : null;
}

export type NiftyTrend = "BULLISH" | "NEUTRAL" | "BEARISH";

export interface NiftyIntradayTrend {
  trend: NiftyTrend;
  blocksLongs: boolean;
  changePct: number | null;
  aboveVwap: boolean | null; // null when NIFTY's VWAP is not reported (index quotes carry no volume)
  reason: string;
}

// Long intraday picks are suppressed when NIFTY 50 is down more than 0.75% on the day, or trades below its VWAP.
export function niftyIntradayTrend(changePct: number | null, ltp: number | null, vwap: number | null): NiftyIntradayTrend {
  const aboveVwap = ltp != null && vwap != null && vwap > 0 ? ltp >= vwap : null;
  const droppedHard = changePct != null && changePct < NIFTY_MAX_DROP_PCT;
  const belowVwap = aboveVwap === false;
  const blocksLongs = droppedHard || belowVwap;
  const reasons: string[] = [];
  if (droppedHard) reasons.push(`NIFTY ${changePct}% on the day`);
  if (belowVwap) reasons.push("NIFTY below intraday VWAP");
  const up = changePct != null && changePct > 0;
  const trend: NiftyTrend = blocksLongs ? "BEARISH" : up ? "BULLISH" : "NEUTRAL";
  return { trend, blocksLongs, changePct, aboveVwap, reason: reasons.join("; ") };
}

// A long candidate must trade above VWAP, above the 09:15–09:30 opening-range high, with RVOL at least 1.5.
// A missing input fails the gate: an unknown level is never treated as a pass.
export function longCandidateGate(c: { ltp: number | null; vwap: number | null; orbHigh: number | null; rvol: number | null }): { pass: boolean; failures: string[] } {
  const failures: string[] = [];
  if (c.vwap == null) failures.push("intraday VWAP unavailable");
  else if (c.ltp == null || c.ltp <= c.vwap) failures.push("not above intraday VWAP");
  if (c.orbHigh == null) failures.push("opening range unavailable");
  else if (c.ltp == null || c.ltp <= c.orbHigh) failures.push("not above opening-range high");
  if (c.rvol == null) failures.push("relative volume unavailable");
  else if (c.rvol < MIN_RVOL) failures.push(`RVOL ${c.rvol}× below ${MIN_RVOL}×`);
  return { pass: failures.length === 0, failures };
}

// One line for the intraday card, e.g. "Above VWAP & ORB High · RVOL 2.1× · Nifty Bullish".
export function intradayQualityLine(q: { rvol: number; nifty: NiftyTrend }): string {
  const word = q.nifty === "BULLISH" ? "Bullish" : q.nifty === "BEARISH" ? "Bearish" : "Neutral";
  return `Above VWAP & ORB High · RVOL ${q.rvol.toFixed(1)}× · Nifty ${word}`;
}
