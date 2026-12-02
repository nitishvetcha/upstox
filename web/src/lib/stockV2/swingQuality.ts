// Session-quality helpers for the EOD swing scan. Pure: no I/O. Entry math lives in swingV1.ts and is not changed here.
import type { DailyBar } from "./swingV1.ts";
import { atr14, sma } from "../services/longTermEvaluator.ts";
import { istMinutes } from "../time.ts";

export const MIN_CLOSE_STRENGTH = 0.65;   // close in the top 35% of the day's range
export const MAX_ATR_PCT = 3.2;           // 14-day ATR / close; keeps a -4.5% stop outside 1.4× normal noise
export const NIFTY_RISK_OFF_DROP_PCT = -1.0;

// Today's bar is added from a live quote only once the session has closed (15:30 IST), so it is never partial.
export function isAfterSessionClose(now: Date): boolean {
  return istMinutes(now).minutes >= 15 * 60 + 30;
}

export interface SessionQuote {
  open?: number;
  high?: number;
  low?: number;
  ltp: number | null;
  volume?: number;
  sessionDate?: string | null;
  changePercent?: number;
}

// Appends today's finalized bar when the historical series still ends on an earlier date. Anything that is not
// a complete, same-session quote for `today` leaves the series unchanged.
export function synthesizeTodayBar(bars: DailyBar[], quote: SessionQuote | null, today: string): { bars: DailyBar[]; synthesized: boolean } {
  if (!quote || bars.length === 0) return { bars, synthesized: false };
  const last = bars[bars.length - 1]!;
  if (last.date >= today) return { bars, synthesized: false };
  if (quote.sessionDate !== today) return { bars, synthesized: false };
  const { open, high, low, ltp } = quote;
  if (!(open && open > 0) || !(high && high > 0) || !(low && low > 0) || !(ltp && ltp > 0)) return { bars, synthesized: false };
  if (high < low) return { bars, synthesized: false };
  const bar: DailyBar = {
    date: today,
    open,
    high: Math.max(high, ltp),
    low: Math.min(low, ltp),
    close: ltp,
    volume: quote.volume ?? 0,
  };
  return { bars: [...bars, bar], synthesized: true };
}

// Where the close sits in the day's range: 1 = at the high, 0 = at the low.
export function closeStrength(bar: DailyBar): number | null {
  const range = bar.high - bar.low;
  if (!(range > 0)) return null;
  return (bar.close - bar.low) / range;
}

export function atrPctOf(bars: DailyBar[]): number | null {
  const atr = atr14(bars);
  const close = bars.length ? bars[bars.length - 1]!.close : 0;
  if (atr == null || !(close > 0)) return null;
  return Math.round((atr / close) * 10_000) / 100;
}

export type NiftyStatus = "BULLISH" | "NEUTRAL" | "BEARISH / RISK-OFF";

export interface NiftyRegime {
  status: NiftyStatus;
  riskOff: boolean;
  close: number | null;
  dma20: number | null;
  dma50: number | null;
  changePct: number | null;
  reason: string;
}

// Risk-off when NIFTY 50 falls more than 1.0% on the day, or closes below both its 20 and 50 day averages.
export function niftyRegime(niftyBars: DailyBar[], changePctOverride?: number | null): NiftyRegime {
  const closes = niftyBars.map((b) => b.close);
  const close = closes.length ? closes[closes.length - 1]! : null;
  const dma20 = sma(niftyBars, 20);
  const dma50 = sma(niftyBars, 50);
  let changePct = changePctOverride ?? null;
  if (changePct == null && closes.length >= 2) {
    const prev = closes[closes.length - 2]!;
    changePct = Math.round((((close as number) / prev - 1) * 100) * 100) / 100;
  }
  const belowBoth = close != null && dma20 != null && dma50 != null && close < dma20 && close < dma50;
  const droppedHard = changePct != null && changePct < NIFTY_RISK_OFF_DROP_PCT;
  const riskOff = belowBoth || droppedHard;
  const bullish = close != null && dma20 != null && dma50 != null && close > dma20 && dma20 > dma50;
  const status: NiftyStatus = riskOff ? "BEARISH / RISK-OFF" : bullish ? "BULLISH" : "NEUTRAL";
  const reasons: string[] = [];
  if (droppedHard) reasons.push(`NIFTY ${changePct}% on the day`);
  if (belowBoth) reasons.push("NIFTY below its 20 and 50 day averages");
  return { status, riskOff, close, dma20, dma50, changePct, reason: reasons.join("; ") };
}

// The one-line quality summary shown on the swing card.
export function qualityLine(q: { volumeRatio: number; closeStrength: number; atrPct: number; regime: NiftyStatus }): string {
  const topPct = Math.max(1, Math.round((1 - q.closeStrength) * 100));
  const word = q.regime === "BULLISH" ? "Bullish" : q.regime === "BEARISH / RISK-OFF" ? "Bearish" : "Neutral";
  return `Vol ${q.volumeRatio.toFixed(1)}× avg · Closed top ${topPct}% of range · ATR ${q.atrPct.toFixed(1)}% · Nifty ${word}`;
}
