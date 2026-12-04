// lab-scalp-2m: two consecutive strong 2-minute candles in one direction whose second close breaks the micro-swing
// (the 5 bars before the pair). Tick volume must rise bar over bar. Index candles carry no volume, so this fails closed
// there. The option spread gate (bid-ask <= 0.8% of LTP) belongs to the live collector, which holds the quote.
import type { Candle } from "../types.ts";
import { istDate, istMinute, SQUARE_OFF_MIN } from "./bars.ts";
import type { LabSignal } from "./profiles.ts";

const STRONG_BODY_SHARE = 0.6; // body at least 60% of the bar's range
const SWING_BARS = 5;

function isStrong(bar: Candle, direction: 1 | -1): boolean {
  const range = bar.high - bar.low;
  const body = direction * (bar.close - bar.open);
  return range > 0 && body > 0 && body / range >= STRONG_BODY_SHARE;
}

// One signal per direction per session: the first qualifying pair wins.
export function scanScalp2m(session: Candle[]): LabSignal[] {
  if (session.length === 0) return [];
  const date = istDate(session[0]!.timestamp);
  const fired = { LONG: false, SHORT: false };
  const out: LabSignal[] = [];

  // The micro-swing is the SWING_BARS bars that end just before the two-candle pair (prev, bar).
  for (let i = SWING_BARS + 1; i < session.length; i++) {
    const bar = session[i]!;
    const prev = session[i - 1]!;
    if (istMinute(bar.timestamp) >= SQUARE_OFF_MIN) break;
    if (bar.volume === null || prev.volume === null || !(bar.volume > prev.volume)) continue;
    const swing = session.slice(i - 1 - SWING_BARS, i - 1);
    const swingHigh = Math.max(...swing.map((c) => c.high));
    const swingLow = Math.min(...swing.map((c) => c.low));

    if (!fired.LONG && isStrong(prev, 1) && isStrong(bar, 1) && bar.close > swingHigh) {
      const stop = Math.min(prev.low, bar.low);
      if (bar.close > stop) {
        fired.LONG = true;
        out.push({ profile: "lab-scalp-2m", date, direction: "LONG", kind: "MICRO_SWING_BREAK", signalTime: bar.timestamp, entry: bar.close, stop });
      }
    }
    if (!fired.SHORT && isStrong(prev, -1) && isStrong(bar, -1) && bar.close < swingLow) {
      const stop = Math.max(prev.high, bar.high);
      if (stop > bar.close) {
        fired.SHORT = true;
        out.push({ profile: "lab-scalp-2m", date, direction: "SHORT", kind: "MICRO_SWING_BREAK", signalTime: bar.timestamp, entry: bar.close, stop });
      }
    }
  }
  return out;
}
