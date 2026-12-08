// A 5m equity session that breaks out on its last bar: 22 oscillating bars that drift up 0.03 a bar, then a 3x-volume
// bar closing 0.4 above the prior six highs. Every scanner gate passes when the breakout sits inside a window.
import type { Candle } from "../../types.ts";

export function istStamp(minute: number): string {
  return `2026-12-03T${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}:00+05:30`;
}

// `startMinute` is the first bar's IST minute (09:15 by default). `warm` bars come before the breakout: 12 puts it at 10:15
// from a 09:15 start, inside the 09:30-10:45 window.
export function breakoutBars(startMinute = 9 * 60 + 15, warm = 12, drift = 0.03, amp = 0.15, spike = 3000): Candle[] {
  const bars: Candle[] = [];
  const closes: number[] = [];
  for (let k = 0; k < warm; k++) closes.push(100 + drift * k + (k % 2 === 0 ? amp : -amp));
  for (let k = 0; k < warm; k++) {
    const c = closes[k]!;
    const o = k === 0 ? c : closes[k - 1]!;
    bars.push({ timestamp: istStamp(startMinute + 5 * k), open: o, high: Math.max(o, c) + 0.05, low: Math.min(o, c) - 0.05, close: c, volume: 1000 });
  }
  const close = Math.max(...bars.slice(-6).map((b) => b.high)) + 0.4;
  bars.push({ timestamp: istStamp(startMinute + 5 * warm), open: close - 0.8, high: close + 0.05, low: close - 0.85, close, volume: spike });
  return bars;
}

// A previous session that closed level with today's open: 5m closes alternate 100.2 / 100.4, 15m closes climb from 99.9.
export const PRIOR_SESSION = {
  m5: Array.from({ length: 30 }, (_, k) => 100.3 + (k % 2 === 0 ? 0.1 : -0.1)),
  m15: Array.from({ length: 12 }, (_, k) => 99.9 + 0.03 * k),
};
