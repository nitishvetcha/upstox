// lab-candle-5m: 5-minute signals for one IST session (pure). Three patterns, one signal per direction per session:
//   ORB_5M_BREAKOUT         a 5m close beyond the 09:15-09:30 opening range
//   VWAP_ENGULFING_5M       an engulfing bar that rejects session VWAP on >= 1.5x the 20-bar average volume
//   INSIDE_BAR_5M_BREAKOUT  a close beyond an inside bar's range on >= 1.5x the 20-bar average volume
// Index spot carries no volume, so the collector supplies futures volume. Without volume only the ORB branch can fire.
import type { Candle } from "../types.ts";
import { istDate, istMinute, runningVwap, SESSION_OPEN_MIN, SQUARE_OFF_MIN } from "./bars.ts";
import type { LabSignal } from "./profiles.ts";

const OR_END = SESSION_OPEN_MIN + 15; // 09:30
const VOLUME_LOOKBACK = 20;
const MIN_VOLUME_HISTORY = 10;
const VOLUME_MULTIPLE = 1.5;

function averageVolume(session: Candle[], index: number): number | null {
  const prior = session.slice(Math.max(0, index - VOLUME_LOOKBACK), index).map((c) => c.volume).filter((v): v is number => v !== null);
  if (prior.length < MIN_VOLUME_HISTORY) return null;
  return prior.reduce((sum, v) => sum + v, 0) / prior.length;
}

// One signal per direction per session: the first qualifying bar wins.
export function scanCandle5m(session: Candle[]): LabSignal[] {
  if (session.length === 0) return [];
  const date = istDate(session[0]!.timestamp);
  const opening = session.filter((c) => istMinute(c.timestamp) < OR_END);
  if (opening.length < 3) return [];
  const orbHigh = Math.max(...opening.map((c) => c.high));
  const orbLow = Math.min(...opening.map((c) => c.low));
  const fired = { LONG: false, SHORT: false };
  const out: LabSignal[] = [];

  const fire = (direction: "LONG" | "SHORT", kind: LabSignal["kind"], patternName: LabSignal["patternName"], bar: Candle, i: number, stop: number) => {
    const risk = direction === "LONG" ? bar.close - stop : stop - bar.close;
    if (fired[direction] || !(risk > 0)) return;
    fired[direction] = true;
    out.push({
      profile: "lab-candle-5m", date, direction, kind, patternName, signalTime: bar.timestamp,
      entry: bar.close, stop, vwap: runningVwap(session, i), orbHigh, orbLow,
    });
  };

  for (let i = 0; i < session.length; i++) {
    const bar = session[i]!;
    const m = istMinute(bar.timestamp);
    const prev = session[i - 1];
    if (m < OR_END || m >= SQUARE_OFF_MIN || !prev) continue;

    if (bar.close > orbHigh && prev.close <= orbHigh) fire("LONG", "OR_BREAKOUT", "ORB_5M_BREAKOUT", bar, i, bar.low);
    if (bar.close < orbLow && prev.close >= orbLow) fire("SHORT", "OR_BREAKOUT", "ORB_5M_BREAKOUT", bar, i, bar.high);

    const avg = averageVolume(session, i);
    const surge = avg !== null && bar.volume !== null && bar.volume >= VOLUME_MULTIPLE * avg;
    const vwap = runningVwap(session, i);
    if (!surge || vwap === null) continue;

    const bullishEngulf = prev.close < prev.open && bar.close > bar.open && bar.open <= prev.close && bar.close >= prev.open;
    const bearishEngulf = prev.close > prev.open && bar.close < bar.open && bar.open >= prev.close && bar.close <= prev.open;
    if (bullishEngulf && bar.low <= vwap && bar.close > vwap) fire("LONG", "ENGULF_VWAP", "VWAP_ENGULFING_5M", bar, i, bar.low);
    if (bearishEngulf && bar.high >= vwap && bar.close < vwap) fire("SHORT", "ENGULF_VWAP", "VWAP_ENGULFING_5M", bar, i, bar.high);

    // Inside bar: prev sits inside the bar before it, and this bar closes beyond prev's range.
    const mother = session[i - 2];
    if (mother && prev.high <= mother.high && prev.low >= mother.low) {
      if (bar.close > prev.high) fire("LONG", "INSIDE_BAR_BREAK", "INSIDE_BAR_5M_BREAKOUT", bar, i, prev.low);
      if (bar.close < prev.low) fire("SHORT", "INSIDE_BAR_BREAK", "INSIDE_BAR_5M_BREAKOUT", bar, i, prev.high);
    }
  }
  return out;
}
