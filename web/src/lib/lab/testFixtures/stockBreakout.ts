// A 5m equity session that breaks out on its last bar: 22 oscillating bars that drift up 0.03 a bar, then a 3x-volume
// bar closing 0.4 above the prior six highs. Every scanner gate passes when the breakout sits inside a window.
import type { Candle } from "../../types.ts";

export function istStamp(minute: number): string {
  return `2026-12-03T${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}:00+05:30`;
}

// `startMinute` is the first bar's IST minute (09:15 by default). The breakout is the 23rd bar.
export function breakoutBars(startMinute = 9 * 60 + 15): Candle[] {
  const bars: Candle[] = [];
  const closes: number[] = [];
  for (let k = 0; k < 22; k++) closes.push(100 + 0.03 * k + (k % 2 === 0 ? 0.15 : -0.15));
  for (let k = 0; k < 22; k++) {
    const c = closes[k]!;
    const o = k === 0 ? c : closes[k - 1]!;
    bars.push({ timestamp: istStamp(startMinute + 5 * k), open: o, high: Math.max(o, c) + 0.05, low: Math.min(o, c) - 0.05, close: c, volume: 1000 });
  }
  const close = Math.max(...bars.slice(-6).map((b) => b.high)) + 0.4;
  bars.push({ timestamp: istStamp(startMinute + 5 * 22), open: close - 0.8, high: close + 0.05, low: close - 0.85, close, volume: 3000 });
  return bars;
}
