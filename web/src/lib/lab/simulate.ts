// Bar-by-bar exit simulation for a lab signal, measured in R on the signal's own price series (pure).
// Within one bar the stop is checked before the target, so an ambiguous bar is booked as a loss (conservative).
// The breakeven stop arms only after a bar closes past +1R, so it never acts on the bar that armed it.
import type { Candle } from "../types.ts";
import { istDate, istMinute, SQUARE_OFF_MIN } from "./bars.ts";
import { PROFILE_TIME_EXIT, type LabProfile, type LabSignal } from "./profiles.ts";

const TARGET_R: Record<LabProfile, number> = { "lab-candle-5m": 1.5, "lab-scalp-2m": 1.2 };
const BREAKEVEN_R: Record<LabProfile, number | null> = { "lab-candle-5m": 1.0, "lab-scalp-2m": null };

export interface LabTradeResult extends LabSignal {
  exitTime: string;
  exitPrice: number;
  exitReason: "TARGET" | "STOP_LOSS" | "BREAKEVEN_STOP" | "TIME_EXIT_25M" | "TIME_EXIT_8M" | "EOD_SQUARE_OFF";
  grossR: number;
  minutesHeld: number;
}

// `session` holds the signal's bars at the scanner's granularity, oldest first; `barMinutes` is that granularity.
export function simulateLabSignal(signal: LabSignal, session: Candle[], barMinutes: number): LabTradeResult | null {
  const k = session.findIndex((c) => c.timestamp === signal.signalTime);
  if (k < 0) return null;
  const dir = signal.direction === "LONG" ? 1 : -1;
  const risk = dir * (signal.entry - signal.stop);
  if (!(risk > 0)) return null;
  const barMs = barMinutes * 60_000;
  const entryMs = Date.parse(signal.signalTime) + barMs;
  const rOf = (price: number) => (dir * (price - signal.entry)) / risk;
  const priceAt = (r: number) => signal.entry + dir * r * risk;
  const minutesAt = (ts: string) => (Date.parse(ts) + barMs - entryMs) / 60_000;
  const { minutes: limit, reason: timeReason } = PROFILE_TIME_EXIT[signal.profile];
  const targetR = TARGET_R[signal.profile];
  const breakevenR = BREAKEVEN_R[signal.profile];
  let stopR = -1;

  const exit = (bar: Candle, price: number, reason: LabTradeResult["exitReason"], r: number): LabTradeResult => ({
    ...signal,
    exitTime: bar.timestamp,
    exitPrice: price,
    exitReason: reason,
    grossR: r,
    minutesHeld: minutesAt(bar.timestamp),
  });

  for (let j = k + 1; j < session.length; j++) {
    const bar = session[j]!;
    if (istMinute(bar.timestamp) >= SQUARE_OFF_MIN || istDate(bar.timestamp) !== signal.date) {
      const last = session[j - 1]!;
      return exit(last, last.close, "EOD_SQUARE_OFF", rOf(last.close));
    }
    const worstR = rOf(dir > 0 ? bar.low : bar.high);
    const bestR = rOf(dir > 0 ? bar.high : bar.low);
    if (worstR <= stopR) return exit(bar, priceAt(stopR), stopR < 0 ? "STOP_LOSS" : "BREAKEVEN_STOP", stopR);
    if (bestR >= targetR) return exit(bar, priceAt(targetR), "TARGET", targetR);
    if (breakevenR !== null && bestR >= breakevenR && stopR < 0) stopR = 0;
    if (minutesAt(bar.timestamp) >= limit) return exit(bar, bar.close, timeReason, rOf(bar.close));
  }
  const last = session[session.length - 1]!;
  return exit(last, last.close, "EOD_SQUARE_OFF", rOf(last.close));
}
