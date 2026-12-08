// Bar-by-bar exit simulation for a lab signal, measured in R on the signal's own price series (pure).
// Within one bar the stop is checked before the target, so an ambiguous bar is booked as a loss (conservative).
// The breakeven stop arms only after a bar closes past +1R, so it never acts on the bar that armed it.
// Live trading arms it on the first tick past +1R, so live trails sooner. This simulator books the initial stop
// where live would already sit at entry: the conservative side of that difference, documented, not closed.
// A bar that opens through the stop fills at its open, as a stop order does in a gap.
import type { Candle } from "../types.ts";
import { istDate, istMinute, SQUARE_OFF_MIN } from "./bars.ts";
import { LAB_RULES, targetRFor, type LabSignal } from "./profiles.ts";

export interface LabTradeResult extends LabSignal {
  exitTime: string;
  exitPrice: number;
  exitReason: "TARGET" | "STOP_LOSS" | "BREAKEVEN_STOP" | "TIME_EXIT_25M" | "TIME_EXIT_45M" | "EOD_SQUARE_OFF";
  grossR: number;
  minutesHeld: number;
}

// `session` holds the signal's bars at the scanner's granularity, oldest first; `barMinutes` is that granularity.
// `timed` switches the hold limit on or off, so the A/B backtest can run both modes on the same bars.
// Not modelled: the trailing peak stop. The stored history is underlying price only, so a trail measured on it would
// not match the option-premium trail the live engine uses.
export function simulateLabSignal(signal: LabSignal, session: Candle[], barMinutes: number, timed: boolean): LabTradeResult | null {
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
  const { timeExitMinutes: limit, timeExitReason: timeReason } = LAB_RULES[signal.profile];
  const targetR = targetRFor(signal.profile);
  const breakevenR = LAB_RULES[signal.profile].breakevenR;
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
    if (worstR <= stopR) {
      const openR = rOf(bar.open);
      const gapped = openR <= stopR; // the bar opened through the stop: the fill is the open, not the stop level
      return exit(bar, gapped ? bar.open : priceAt(stopR), stopR < 0 ? "STOP_LOSS" : "BREAKEVEN_STOP", gapped ? openR : stopR);
    }
    if (bestR >= targetR) return exit(bar, priceAt(targetR), "TARGET", targetR);
    // Arms on the bar's close, as the header states: an intrabar touch of +1R does not move the stop to entry.
    if (breakevenR !== null && rOf(bar.close) >= breakevenR && stopR < 0) stopR = 0;
    if (timed && minutesAt(bar.timestamp) >= limit) return exit(bar, bar.close, timeReason, rOf(bar.close));
  }
  const last = session[session.length - 1]!;
  return exit(last, last.close, "EOD_SQUARE_OFF", rOf(last.close));
}
