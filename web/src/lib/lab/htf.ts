// Higher-timeframe trend for the lab scanners: 15-minute closes and their EMA 20, from the session's own bars (pure, causal).
// A 15m bucket counts only once a bar has closed its last minute, so bar i never sees a bucket that is still forming.
// shortcut: the EMA is seeded from the first 15m close of the session, so it is noisy until about 10:00 IST and the
// filter stays off until MIN_HTF_BARS buckets have closed. Upgrade: seed from the prior session's 15m closes.
import type { Candle } from "../types.ts";
import { istMinute, SESSION_OPEN_MIN } from "./bars.ts";

const BUCKET_MIN = 15;
const EMA_PERIOD = 20;
const MIN_HTF_BARS = 3;

export interface HtfState {
  close: number;  // last completed 15m close
  ema20: number;  // EMA 20 of 15m closes, through that close
  slope: number;  // ema20 minus the previous 15m EMA: positive rising, negative falling
}

// One entry per session bar: the latest completed 15m state at that bar, or null while too few buckets have closed.
export function htfSeries(session: Candle[], barMinutes: number): (HtfState | null)[] {
  const k = 2 / (EMA_PERIOD + 1);
  const bucket = (minute: number) => Math.floor((minute - SESSION_OPEN_MIN) / BUCKET_MIN);
  const out: (HtfState | null)[] = [];
  let ema: number | null = null;
  let count = 0;
  let state: HtfState | null = null;
  for (const bar of session) {
    const m = istMinute(bar.timestamp);
    // The bar's last minute is m + barMinutes - 1: the bucket closes when the next minute starts a new bucket.
    if (bucket(m + barMinutes) > bucket(m)) {
      const prev: number | null = ema;
      ema = ema === null ? bar.close : bar.close * k + ema * (1 - k);
      count += 1;
      state = { close: bar.close, ema20: ema, slope: prev === null ? 0 : ema - prev };
    }
    out.push(count >= MIN_HTF_BARS ? state : null);
  }
  return out;
}

// LONG needs the 15m close above its EMA 20 with the EMA rising; SHORT the mirror.
export function htfAligned(state: HtfState | null, direction: "LONG" | "SHORT"): boolean {
  if (!state) return false;
  return direction === "LONG" ? state.close > state.ema20 && state.slope > 0 : state.close < state.ema20 && state.slope < 0;
}

// The gate the scanners use. Before three 15m buckets have closed (about 09:58) there is no 15m trend to test, so the setup
// rests on the intraday EMA 9/21 and session VWAP alone. That keeps the 09:30-10:00 opening breakouts open.
export function htfPasses(state: HtfState | null, direction: "LONG" | "SHORT"): boolean {
  return state === null || htfAligned(state, direction);
}
