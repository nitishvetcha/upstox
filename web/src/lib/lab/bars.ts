// IST session helpers and N-minute resampling for NSE bars (pure).
import type { Candle } from "../types.ts";

const IST_MS = 5.5 * 3_600_000;
export const SESSION_OPEN_MIN = 9 * 60 + 15; // 09:15 IST
export const SESSION_CLOSE_MIN = 15 * 60 + 30; // 15:30 IST
export const SQUARE_OFF_MIN = 15 * 60 + 15; // index options square off at 15:15

export function istMinute(timestamp: string): number {
  const d = new Date(Date.parse(timestamp) + IST_MS);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}

export function istDate(timestamp: string): string {
  return new Date(Date.parse(timestamp) + IST_MS).toISOString().slice(0, 10);
}

// Groups 1-minute bars (any order) into N-minute candles aligned to 09:15 IST, one array per IST session, oldest first.
// Volume stays null when every minute in the bucket has none (indices), so a volume rule can fail closed.
export function resampleSessions(bars: Candle[], minutes: number): Candle[][] {
  const sorted = [...bars].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  const buckets = new Map<string, { date: string; start: number; items: Candle[] }>();
  for (const bar of sorted) {
    const m = istMinute(bar.timestamp);
    if (m < SESSION_OPEN_MIN || m >= SESSION_CLOSE_MIN) continue;
    const start = SESSION_OPEN_MIN + Math.floor((m - SESSION_OPEN_MIN) / minutes) * minutes;
    const date = istDate(bar.timestamp);
    const key = `${date}|${start}`;
    const bucket = buckets.get(key) ?? { date, start, items: [] };
    bucket.items.push(bar);
    buckets.set(key, bucket);
  }
  const sessions = new Map<string, Candle[]>();
  for (const { date, start, items } of [...buckets.values()].sort((a, b) => a.start - b.start)) {
    const hh = String(Math.floor(start / 60)).padStart(2, "0");
    const mm = String(start % 60).padStart(2, "0");
    const volumes = items.map((c) => c.volume).filter((v): v is number => v !== null);
    const candle: Candle = {
      timestamp: `${date}T${hh}:${mm}:00+05:30`,
      open: items[0]!.open,
      high: Math.max(...items.map((c) => c.high)),
      low: Math.min(...items.map((c) => c.low)),
      close: items[items.length - 1]!.close,
      volume: volumes.length ? volumes.reduce((sum, v) => sum + v, 0) : null,
    };
    const list = sessions.get(date) ?? [];
    list.push(candle);
    sessions.set(date, list);
  }
  return [...sessions.keys()].sort().map((date) => sessions.get(date)!);
}

// previousHigh/previousLow: the single prior session (PDH/PDL). Optional so existing literals still type-check.
export interface DailyContext { priorHigh: number; priorLow: number; atr14: number; previousHigh?: number; previousLow?: number }

// Daily context for session `s`, from the sessions before it only: the high and low of the last 3 sessions, and ATR(14).
// Null until 15 earlier sessions exist. shortcut: ATR is a simple mean of true range, not Wilder smoothing; upgrade if the
// daily ATR is ever compared against a Wilder value elsewhere.
export function dailyContext(sessions: Candle[][], s: number): DailyContext | null {
  if (s < 15) return null;
  return dailyContextFromDays(sessions.slice(0, s).map((day) => ({
    high: Math.max(...day.map((c) => c.high)), low: Math.min(...day.map((c) => c.low)), close: day[day.length - 1]!.close,
  })));
}

// The same context from completed daily bars, oldest first, earlier than the session being scanned. Null with fewer than 15.
// Live uses this with Upstox daily candles; the backtest reaches it through dailyContext above.
export function dailyContextFromDays(days: { high: number; low: number; close: number }[]): DailyContext | null {
  if (days.length < 15) return null;
  let trSum = 0;
  for (let k = days.length - 14; k < days.length; k++) {
    const d = days[k]!;
    const prevClose = days[k - 1]!.close;
    trSum += Math.max(d.high - d.low, Math.abs(d.high - prevClose), Math.abs(d.low - prevClose));
  }
  const last3 = days.slice(-3);
  const previous = days[days.length - 1]!;
  return {
    priorHigh: Math.max(...last3.map((d) => d.high)), priorLow: Math.min(...last3.map((d) => d.low)), atr14: trSum / 14,
    previousHigh: previous.high, previousLow: previous.low,
  };
}

// Index spot bars carry no volume. The futures bar at the same timestamp supplies it; a spot bar with no match keeps null,
// so every volume rule fails closed on it.
// A zero-volume futures bar (e.g. a placeholder minute) is "no volume", not a volume of zero: a zero would fail every 1.3x rule.
export function withVolume(bars: Candle[], volumeBars: Candle[]): Candle[] {
  const volumeAt = new Map(volumeBars.map((c) => [c.timestamp, c.volume]));
  return bars.map((c) => {
    const v = volumeAt.get(c.timestamp);
    return { ...c, volume: v !== undefined && v !== null && v > 0 ? v : null };
  });
}

// Spot bars with futures volume copied in. Without a futures series, or one with no volume at all, the bars carry null
// volume: the scanners then run on EMA, RSI and ATR, with the VWAP and volume checks skipped.
export function spotWithFuturesVolume(spot: Candle[], futures: Candle[] | null): Candle[] {
  const hasVolume = futures !== null && futures.some((c) => (c.volume ?? 0) > 0);
  return hasVolume ? withVolume(spot, futures) : spot.map((c) => ({ ...c, volume: null }));
}

// Bars whose interval has fully ended by nowMs. A bar still forming carries partial volume and must not be scanned.
export function completedBars(bars: Candle[], barMinutes: number, nowMs: number): Candle[] {
  return bars.filter((c) => Date.parse(c.timestamp) + barMinutes * 60_000 <= nowMs);
}

// Session VWAP through bar `index`, from the bars that carry volume. Null until the first volume bar.
export function runningVwap(session: Candle[], index: number): number | null {
  let typicalVolume = 0;
  let volume = 0;
  for (let i = 0; i <= index && i < session.length; i++) {
    const c = session[i]!;
    if (c.volume === null) continue;
    typicalVolume += ((c.high + c.low + c.close) / 3) * c.volume;
    volume += c.volume;
  }
  return volume > 0 ? typicalVolume / volume : null;
}

// Chart indicators on a session. Each series lines up with the session bars. Early values use only the bars seen so
// far (expanding warmup), so the 09:15 opening range can trade from its first bars. A non-finite input nulls the
// whole series, so a rule that needs it fails closed.
export function emaSeries(values: number[], period: number): (number | null)[] {
  if (values.length === 0 || values.some((v) => !Number.isFinite(v))) return values.map(() => null);
  const k = 2 / (period + 1);
  let ema = values[0]!;
  return values.map((v, i) => {
    if (i > 0) ema = v * k + ema * (1 - k);
    return ema;
  });
}

function rsiOf(avgGain: number, avgLoss: number): number {
  if (avgGain === 0 && avgLoss === 0) return 50;
  return avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
}

// Wilder RSI. The first `period` changes are averaged as they arrive; after that the Wilder recursion applies.
export function rsiSeries(values: number[], period = 14): (number | null)[] {
  const out: (number | null)[] = values.map(() => null);
  if (values.length < 2 || values.some((v) => !Number.isFinite(v))) return out;
  let gainSum = 0;
  let lossSum = 0;
  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i < values.length; i++) {
    const d = values[i]! - values[i - 1]!;
    const gain = Math.max(d, 0);
    const loss = Math.max(-d, 0);
    if (i <= period) {
      gainSum += gain;
      lossSum += loss;
      avgGain = gainSum / i;
      avgLoss = lossSum / i;
    } else {
      avgGain = (avgGain * (period - 1) + gain) / period;
      avgLoss = (avgLoss * (period - 1) + loss) / period;
    }
    out[i] = rsiOf(avgGain, avgLoss);
  }
  return out;
}

// Wilder ATR over true range. The first `period` bars are averaged as they arrive; after that the Wilder recursion applies.
export function atrSeries(session: Candle[], period = 14): (number | null)[] {
  const out: (number | null)[] = session.map(() => null);
  const tr = session.map((c, i) => {
    const range = c.high - c.low;
    if (i === 0) return range;
    const prevClose = session[i - 1]!.close;
    return Math.max(range, Math.abs(c.high - prevClose), Math.abs(c.low - prevClose));
  });
  if (tr.some((v) => !Number.isFinite(v))) return out;
  let sum = 0;
  let atr = 0;
  for (let i = 0; i < tr.length; i++) {
    if (i < period) {
      sum += tr[i]!;
      atr = sum / (i + 1);
    } else {
      atr = (atr * (period - 1) + tr[i]!) / period;
    }
    out[i] = atr;
  }
  return out;
}

export interface SessionIndicators {
  ema9: (number | null)[];
  ema21: (number | null)[];
  rsi: (number | null)[];
  atr: (number | null)[];
}

export function sessionIndicators(session: Candle[]): SessionIndicators {
  const closes = session.map((c) => c.close);
  return { ema9: emaSeries(closes, 9), ema21: emaSeries(closes, 21), rsi: rsiSeries(closes, 14), atr: atrSeries(session, 14) };
}

// Mean volume of the bars before `index`. Null without enough volume history.
export function averageVolume(session: Candle[], index: number, lookback: number, minHistory: number): number | null {
  const prior = session.slice(Math.max(0, index - lookback), index).map((c) => c.volume).filter((v): v is number => v !== null);
  if (prior.length < minHistory) return null;
  return prior.reduce((sum, v) => sum + v, 0) / prior.length;
}

// Body as a share of the bar's range (0 for a flat bar).
export function bodyShare(c: Candle): number {
  const range = c.high - c.low;
  return range > 0 ? Math.abs(c.close - c.open) / range : 0;
}

// Structural stop, never further than capAtr x ATR from the entry close.
export function boundStop(direction: "LONG" | "SHORT", structural: number, close: number, atr: number, capAtr: number): number {
  return direction === "LONG" ? Math.max(structural, close - capAtr * atr) : Math.min(structural, close + capAtr * atr);
}

// Short labels for the chart qualities a setup passed. Shown on /opportunities so a reader sees why it qualified.
// `hasVwap` is false while no futures volume has arrived: the card then says the VWAP test was skipped.
export function confluenceReasons(direction: "LONG" | "SHORT", rsi: number, volumeRatio: number | null, atr: number, hasVwap = true): string[] {
  const up = direction === "LONG";
  const vwapLabel = hasVwap ? (up ? "Above VWAP" : "Below VWAP") : "No VWAP (no volume yet)";
  const reasons = [up ? "EMA9>EMA21" : "EMA9<EMA21", vwapLabel, `RSI ${Math.round(rsi)}`, `ATR ${atr.toFixed(2)}`];
  if (volumeRatio !== null) reasons.push(`${volumeRatio.toFixed(1)}x Vol`);
  return reasons;
}
