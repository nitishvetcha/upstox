// lab-candle-5m: 5-minute candle signals for one IST session (pure).
// Opening Range = the three 5-minute bars 09:15-09:30. A signal needs a close beyond it, or a VWAP-rejection engulfing
// bar with at least 1.5x the average 5-minute volume. Index candles carry no volume, so the engulfing branch fails
// closed there and only the breakout branch can fire.
import type { Candle } from "../types.ts";
import { istDate, istMinute, SESSION_OPEN_MIN, SQUARE_OFF_MIN } from "./bars.ts";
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
  const orHigh = Math.max(...opening.map((c) => c.high));
  const orLow = Math.min(...opening.map((c) => c.low));
  const fired = { LONG: false, SHORT: false };
  const out: LabSignal[] = [];
  let typicalVolume = 0;
  let volumeSum = 0;

  const fire = (direction: "LONG" | "SHORT", kind: LabSignal["kind"], bar: Candle, stop: number) => {
    const risk = direction === "LONG" ? bar.close - stop : stop - bar.close;
    if (fired[direction] || !(risk > 0)) return;
    fired[direction] = true;
    out.push({ profile: "lab-candle-5m", date, direction, kind, signalTime: bar.timestamp, entry: bar.close, stop });
  };

  for (let i = 0; i < session.length; i++) {
    const bar = session[i]!;
    if (bar.volume !== null) {
      typicalVolume += ((bar.high + bar.low + bar.close) / 3) * bar.volume;
      volumeSum += bar.volume;
    }
    const m = istMinute(bar.timestamp);
    const prev = session[i - 1];
    if (m < OR_END || m >= SQUARE_OFF_MIN || !prev) continue;

    if (bar.close > orHigh && prev.close <= orHigh) fire("LONG", "OR_BREAKOUT", bar, bar.low);
    if (bar.close < orLow && prev.close >= orLow) fire("SHORT", "OR_BREAKOUT", bar, bar.high);

    const vwap = volumeSum > 0 ? typicalVolume / volumeSum : null;
    const avg = averageVolume(session, i);
    if (vwap === null || avg === null || bar.volume === null || bar.volume < VOLUME_MULTIPLE * avg) continue;
    const bullishEngulf = prev.close < prev.open && bar.close > bar.open && bar.open <= prev.close && bar.close >= prev.open;
    const bearishEngulf = prev.close > prev.open && bar.close < bar.open && bar.open >= prev.close && bar.close <= prev.open;
    if (bullishEngulf && bar.low <= vwap && bar.close > vwap) fire("LONG", "ENGULF_VWAP", bar, bar.low);
    if (bearishEngulf && bar.high >= vwap && bar.close < vwap) fire("SHORT", "ENGULF_VWAP", bar, bar.high);
  }
  return out;
}
