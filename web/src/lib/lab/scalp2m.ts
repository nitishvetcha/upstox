// lab-scalp-2m: 2-minute momentum signals for one IST session (pure). Two patterns, one signal per direction per session:
//   MOMENTUM_SWING_2M  two consecutive strong candles (body >= 60% of range) in one direction; the second closes beyond the
//                      high (low) of the 5 bars before the pair
//   VWAP_RECLAIM_2M    a strong candle closes back through session VWAP from the other side, on more volume than the bar before
// The option spread gate (bid-ask <= 0.8% of LTP) lives in buildLabAnalysis, which holds the quote.
import type { Candle } from "../types.ts";
import { istDate, istMinute, runningVwap, SQUARE_OFF_MIN } from "./bars.ts";
import type { LabSignal } from "./profiles.ts";

const STRONG_BODY_SHARE = 0.6; // body at least 60% of the bar's range
const SWING_BARS = 5;

function isStrong(bar: Candle, direction: 1 | -1): boolean {
  const range = bar.high - bar.low;
  const body = direction * (bar.close - bar.open);
  return range > 0 && body > 0 && body / range >= STRONG_BODY_SHARE;
}

// One signal per direction per session: the first qualifying bar wins.
export function scanScalp2m(session: Candle[]): LabSignal[] {
  if (session.length === 0) return [];
  const date = istDate(session[0]!.timestamp);
  const fired = { LONG: false, SHORT: false };
  const out: LabSignal[] = [];

  const add = (direction: "LONG" | "SHORT", kind: LabSignal["kind"], patternName: LabSignal["patternName"], bar: Candle, i: number, stop: number) => {
    const risk = direction === "LONG" ? bar.close - stop : stop - bar.close;
    if (fired[direction] || !(risk > 0)) return;
    fired[direction] = true;
    out.push({
      profile: "lab-scalp-2m", date, direction, kind, patternName, signalTime: bar.timestamp,
      entry: bar.close, stop, vwap: runningVwap(session, i), orbHigh: null, orbLow: null,
    });
  };

  for (let i = 1; i < session.length; i++) {
    const bar = session[i]!;
    const prev = session[i - 1]!;
    if (istMinute(bar.timestamp) >= SQUARE_OFF_MIN) break;

    // Momentum: the pair (prev, bar) closes beyond the micro-swing of the SWING_BARS bars that end just before it.
    if (i >= SWING_BARS + 1) {
      const swing = session.slice(i - 1 - SWING_BARS, i - 1);
      const swingHigh = Math.max(...swing.map((c) => c.high));
      const swingLow = Math.min(...swing.map((c) => c.low));
      if (isStrong(prev, 1) && isStrong(bar, 1) && bar.close > swingHigh) add("LONG", "MICRO_SWING_BREAK", "MOMENTUM_SWING_2M", bar, i, Math.min(prev.low, bar.low));
      if (isStrong(prev, -1) && isStrong(bar, -1) && bar.close < swingLow) add("SHORT", "MICRO_SWING_BREAK", "MOMENTUM_SWING_2M", bar, i, Math.max(prev.high, bar.high));
    }

    // VWAP reclaim: a strong candle closes back through session VWAP on rising volume.
    const vwap = runningVwap(session, i);
    const prevVwap = runningVwap(session, i - 1);
    if (vwap !== null && prevVwap !== null && bar.volume !== null && prev.volume !== null && bar.volume > prev.volume) {
      if (isStrong(bar, 1) && prev.close <= prevVwap && bar.close > vwap) add("LONG", "VWAP_RECLAIM", "VWAP_RECLAIM_2M", bar, i, bar.low);
      if (isStrong(bar, -1) && prev.close >= prevVwap && bar.close < vwap) add("SHORT", "VWAP_RECLAIM", "VWAP_RECLAIM_2M", bar, i, bar.high);
    }
  }
  return out;
}
