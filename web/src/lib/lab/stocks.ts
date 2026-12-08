// Lab Stocks Intraday: NSE equity 5-minute breakouts, paper-traded intraday with a 15:15 IST square-off. Pure: the scanner,
// sizing, exit steps and the replay run on bars the caller already has. The live engine and the backtest share these rules.
import type { Candle } from "../types.ts";
import { istDate, istMinute } from "./bars.ts";
import { gradeOf, type LabGrade } from "./scoring.ts";
import { intradayCosts } from "../research/intradayHourly.ts";

export const STOCK_RISK_RUPEES = 5_000;          // 1% of the ₹5,00,000 lab capital, per trade
export const STOCK_NOTIONAL_CAP = 500_000;       // one position never exceeds the lab capital
export const STOCK_MAX_OPEN = 5;
export const STOCK_STOP_ATR = 1.5;               // initial stop distance: 1.5 x ATR(14) ...
export const STOCK_STOP_FLOOR = 0.008;           // ... clamped to at least 0.8% of the entry price (5m noise stop-outs)
export const STOCK_STOP_CAP = 0.018;             // ... and at most 1.8%
export const STOCK_T1_R = 2.5;
export const STOCK_BREAKEVEN_R = 1.0;            // stop to entry once the peak reaches +1R
export const STOCK_TRAIL_FROM_R = 1.5;           // trailing stop starts once the peak reaches +1.5R
export const STOCK_TRAIL_ATR = 0.8;              // trail 0.8 x ATR behind the peak
export const STOCK_SQUARE_OFF_MIN = 15 * 60 + 15; // flat by 15:15 IST
export const STOCK_MIN_SCORE = 82;               // conviction floor; the lane also takes A+ only (score >= 85, scoring.gradeOf)
export const STOCK_BROKERAGE_PER_ORDER = 20;     // intraday charges: see intradayHourly RATES (to verify against the schedule)
// Morning opening-range breakout only: entries open 09:30 and stop at 10:45 IST.
export const STOCK_WINDOWS: readonly (readonly [number, number])[] = [[9 * 60 + 30, 10 * 60 + 45]];
const LEVEL_BARS = 6;                            // breakout level: the high (low) of the previous six 5m bars, 30 minutes
const RVOL_MIN = 2.2;
const BODY_MIN = 0.7;
const RSI_LONG: readonly [number, number] = [58, 74];
const RSI_SHORT: readonly [number, number] = [26, 42];
const RVOL_BASELINE = 20;
const MIN_BARS = 5;                              // indicators seed on the bars available today, so the first ones run from the first few bars

export interface StockBar { timestamp: string; open: number; high: number; low: number; close: number }

export interface StockSetup {
  direction: "LONG" | "SHORT";
  signalTime: string;
  entry: number;      // bar close
  stop: number;       // initial stop: entry minus (plus) the stop distance
  target: number;     // entry plus (minus) 2.2R
  atr: number;
  riskPerShare: number;
  quantity: number;
  rvol: number;
  score: number;
  grade: LabGrade;
  reasons: string[];
}

// Seeded EMA of the values seen so far: the seed is the mean of the first min(n, length) values.
export function emaLast(values: number[], n: number): number | null {
  const seed = Math.min(n, values.length);
  if (seed === 0) return null;
  let e = values.slice(0, seed).reduce((s, v) => s + v, 0) / seed;
  const a = 2 / (n + 1);
  for (let i = seed; i < values.length; i++) e = values[i]! * a + e * (1 - a);
  return e;
}

// Wilder RSI over the closes seen so far; null with fewer than MIN_BARS closes.
export function rsiLast(closes: number[], n = 14): number | null {
  if (closes.length < MIN_BARS) return null;
  const span = Math.min(n, closes.length - 1);
  let ag = 0, al = 0;
  for (let i = 1; i <= span; i++) {
    const d = closes[i]! - closes[i - 1]!;
    if (d >= 0) ag += d; else al -= d;
  }
  ag /= span; al /= span;
  for (let i = span + 1; i < closes.length; i++) {
    const d = closes[i]! - closes[i - 1]!;
    ag = (ag * (span - 1) + Math.max(d, 0)) / span;
    al = (al * (span - 1) + Math.max(-d, 0)) / span;
  }
  return al === 0 ? 100 : 100 - 100 / (1 + ag / al);
}

// Wilder ATR over the bars seen so far; null with fewer than MIN_BARS bars.
export function atrLast(bars: StockBar[], n = 14): number | null {
  if (bars.length < MIN_BARS) return null;
  const tr = bars.map((b, i) =>
    i === 0 ? b.high - b.low : Math.max(b.high - b.low, Math.abs(b.high - bars[i - 1]!.close), Math.abs(b.low - bars[i - 1]!.close)));
  const span = Math.min(n, tr.length - 1);
  let a = tr.slice(1, span + 1).reduce((s, v) => s + v, 0) / span;
  for (let i = span + 1; i < tr.length; i++) a = (a * (span - 1) + tr[i]!) / span;
  return a;
}

// Session VWAP up to and including bar i. Null when the bars carry no volume.
export function sessionVwap(bars: Candle[], i: number): number | null {
  let pv = 0, v = 0;
  for (let k = 0; k <= i; k++) {
    const b = bars[k]!;
    if (b.volume === null) return null;
    pv += ((b.high + b.low + b.close) / 3) * b.volume;
    v += b.volume;
  }
  return v > 0 ? pv / v : null;
}

// Last close of each 15-minute bucket (anchored on 09:15) across a whole session. The live runner stores this per symbol
// as the next session's prior15m seed.
export function closes15mOf(bars: StockBar[]): number[] {
  const out: number[] = [];
  let bucket = -1;
  for (const b of bars) {
    const k = Math.floor((istMinute(b.timestamp) - 555) / 15);
    if (k !== bucket) out.push(b.close);
    else out[out.length - 1] = b.close;
    bucket = k;
  }
  return out;
}

// Closes of the 15-minute buckets that finished before bar i (buckets anchored on 09:15).
export function closed15mCloses(bars: StockBar[], i: number): number[] {
  const current = Math.floor((istMinute(bars[i]!.timestamp) - 555) / 15);
  const out: number[] = [];
  let bucket = -1;
  for (let k = 0; k <= i; k++) {
    const b = Math.floor((istMinute(bars[k]!.timestamp) - 555) / 15);
    if (b >= current) break;
    if (b !== bucket) out.push(bars[k]!.close);
    else out[out.length - 1] = bars[k]!.close;
    bucket = b;
  }
  return out;
}

// Stop distance (1.0 x ATR, capped at 1.2% of price) and quantity: qty x stop <= ₹5,000 and qty x entry <= the lab capital.
export function sizeStock(entry: number, atr: number): { riskPerShare: number; quantity: number } | null {
  const riskPerShare = Math.min(Math.max(STOCK_STOP_ATR * atr, STOCK_STOP_FLOOR * entry), STOCK_STOP_CAP * entry);
  if (!(riskPerShare > 0)) return null;
  const quantity = Math.min(Math.floor(STOCK_RISK_RUPEES / riskPerShare), Math.floor(STOCK_NOTIONAL_CAP / entry));
  return quantity >= 1 ? { riskPerShare: round2(riskPerShare), quantity } : null;
}

const ramp = (v: number, lo: number, hi: number) => Math.max(0, Math.min(1, (v - lo) / (hi - lo)));

// Scans the completed bar at index i. `niftyAligned` says whether NIFTY 50 sits on the same side of its session VWAP.
// The backtest has no stored NIFTY intraday history, so it passes () => true and says so in its report.
// The previous session's closes, the seed for the EMAs and RSI: `m5` the 5m closes, `m15` the 15m closes (closes15mOf).
// Without it the EMAs are flat means in the first hour and the 15m stack is pending, so the morning window cannot trade.
// Relative strength vs NIFTY 50: the stock's 60-minute return beats NIFTY's over the same window by at least RS_MARGIN for a long
// (trails it by that much for a short). Missing NIFTY bars block the entry: the gate cannot be checked.
export const RS_LOOKBACK_BARS = 12; // 12 five-minute bars = 60 minutes
export const RS_MARGIN = 0.005;
export function niftyCloseByTime(bars: Candle[]): Map<string, number> {
  return new Map(bars.map((b) => [b.timestamp, b.close]));
}
export function relativeStrengthOk(stock: Candle[], i: number, nifty: Map<string, number>, dir: "LONG" | "SHORT"): boolean {
  if (i < RS_LOOKBACK_BARS) return false;
  const past = stock[i - RS_LOOKBACK_BARS]!;
  const now = stock[i]!;
  const niftyPast = nifty.get(past.timestamp);
  const niftyNow = nifty.get(now.timestamp);
  if (niftyPast === undefined || niftyNow === undefined || !(past.close > 0) || !(niftyPast > 0)) return false;
  const relative = (now.close / past.close - 1) - (niftyNow / niftyPast - 1);
  return dir === "LONG" ? relative >= RS_MARGIN : relative <= -RS_MARGIN;
}

export interface StockPrior { m5: number[]; m15: number[] }
export const NO_PRIOR: StockPrior = { m5: [], m15: [] };

export function scanStockBar(
  bars: Candle[],
  i: number,
  niftyAligned: (dir: "LONG" | "SHORT") => boolean,
  prior: StockPrior = NO_PRIOR,
): StockSetup | null {
  const bar = bars[i];
  if (!bar || i < MIN_BARS - 1 || bar.volume === null) return null;
  const minute = istMinute(bar.timestamp);
  if (!STOCK_WINDOWS.some(([from, to]) => minute >= from && minute < to)) return null;
  const range = bar.high - bar.low;
  if (!(range > 0)) return null;

  const history = bars.slice(0, i + 1);
  const closes = [...prior.m5, ...history.map((b) => b.close)];
  const baseline = history.slice(Math.max(0, i - RVOL_BASELINE), i).map((b) => b.volume);
  if (baseline.some((v) => v === null) || baseline.length < MIN_BARS) return null;
  const meanVol = (baseline as number[]).reduce((s, v) => s + v, 0) / baseline.length;
  const rvol = meanVol > 0 ? bar.volume / meanVol : 0;
  if (rvol < RVOL_MIN) return null;

  const vwap = sessionVwap(bars, i);
  const ema9 = emaLast(closes, 9);
  const ema21 = emaLast(closes, 21);
  const rsi = rsiLast(closes);
  const atr = atrLast(history);
  if (vwap === null || ema9 === null || ema21 === null || rsi === null || atr === null || !(atr > 0)) return null;
  // The 15m EMA9 needs nine finished buckets (about 2h15m) of today's bars. Before that the stack is pending: it scores 5 of
  // its 10 points and does not block the entry (the same rule as the 15m fix in htf.ts). Shortcut: seed the 15m stack with
  // the prior session's bars once they are stored.
  const h = [...prior.m15, ...closed15mCloses(bars, i)];
  const htfReady = h.length >= 9;
  const f9 = htfReady ? emaLast(h, 9) : null;
  const f21 = htfReady ? emaLast(h, 21) : null;
  const body = Math.abs(bar.close - bar.open) / range;
  const level = {
    high: Math.max(...history.slice(Math.max(0, i - LEVEL_BARS), i).map((b) => b.high)),
    low: Math.min(...history.slice(Math.max(0, i - LEVEL_BARS), i).map((b) => b.low)),
  };
  if (!Number.isFinite(level.high) || !Number.isFinite(level.low)) return null;

  const htfLongOk = f9 === null || f21 === null || f9 > f21;
  const htfShortOk = f9 === null || f21 === null || f9 < f21;
  const long =
    bar.close > bar.open && body >= BODY_MIN && bar.close > level.high && ema9 > ema21 && ema21 > vwap &&
    rsi >= RSI_LONG[0] && rsi <= RSI_LONG[1] && htfLongOk && niftyAligned("LONG");
  const short =
    bar.close < bar.open && body >= BODY_MIN && bar.close < level.low && ema9 < ema21 && ema21 < vwap &&
    rsi >= RSI_SHORT[0] && rsi <= RSI_SHORT[1] && htfShortOk && niftyAligned("SHORT");
  if (!long && !short) return null;
  const direction = long ? "LONG" : "SHORT";

  const trend = htfReady ? 25 : 20; // 5m stack 15 + 15m stack 10 (pending: 5 of the 10 while the buckets form)
  const volume = 12 + 8 * ramp(rvol, RVOL_MIN, 3);
  const center = direction === "LONG" ? rsi >= 60 && rsi <= 70 : rsi >= 30 && rsi <= 40;
  const momentum = center ? 15 : 8;
  const candle = 8 + 7 * ramp(body, BODY_MIN, 0.9);
  const distance = direction === "LONG" ? bar.close - level.high : level.low - bar.close;
  const structure = distance <= 0.5 * atr ? 10 : 5;
  const score = Math.round(trend + volume + momentum + candle + 15 + structure);
  if (score < STOCK_MIN_SCORE || gradeOf(score) !== "A+") return null;

  const sized = sizeStock(bar.close, atr);
  if (!sized) return null;
  const { riskPerShare: stopDistance, quantity } = sized;
  const sign = direction === "LONG" ? 1 : -1;
  return {
    direction,
    signalTime: bar.timestamp,
    entry: bar.close,
    stop: round2(bar.close - sign * stopDistance),
    target: round2(bar.close + sign * STOCK_T1_R * stopDistance),
    atr: round2(atr),
    riskPerShare: round2(stopDistance),
    quantity,
    rvol: round2(rvol),
    score,
    grade: gradeOf(score),
    reasons: [
      `${direction === "LONG" ? "Breakout above" : "Breakdown below"} the last ${LEVEL_BARS} bars`,
      `RVOL ${round2(rvol)}x`,
      `RSI ${round2(rsi)}`,
      htfReady ? "15m and 5m EMA stack aligned" : "5m EMA stack aligned (15m stack still forming)",
    ],
  };
}

export interface StockPosition {
  direction: "LONG" | "SHORT";
  entry: number;
  stop: number;
  target: number;
  riskPerShare: number;
  atr: number;
  peak: number;                       // highest high (lowest low for a short) since entry
  stopKind: "INITIAL" | "BREAKEVEN" | "TRAIL";
}

export type StockExitReason = "STOP_LOSS" | "BREAKEVEN_STOP" | "TRAILING_SL" | "TARGET" | "EOD_SQUARE_OFF";
export interface StockExit { reason: StockExitReason; price: number; }

// One completed 5m bar of an open position. A stop or target is checked against the stop in force at the bar's open, so a bar
// cannot trail the stop and then hit it on the same bar. The square-off fires on the bar that closes at 15:15 IST.
export function stepStockPosition(p: StockPosition, bar: StockBar): { position: StockPosition; exit: StockExit | null } {
  const s = p.direction === "LONG" ? 1 : -1;
  const stopHit = s === 1 ? bar.low <= p.stop : bar.high >= p.stop;
  if (stopHit) {
    const reason: StockExitReason = p.stopKind === "INITIAL" ? "STOP_LOSS" : p.stopKind === "BREAKEVEN" ? "BREAKEVEN_STOP" : "TRAILING_SL";
    return { position: p, exit: { reason, price: round2(s === 1 ? Math.min(bar.open, p.stop) : Math.max(bar.open, p.stop)) } };
  }
  const targetHit = s === 1 ? bar.high >= p.target : bar.low <= p.target;
  if (targetHit) {
    return { position: p, exit: { reason: "TARGET", price: round2(s === 1 ? Math.max(bar.open, p.target) : Math.min(bar.open, p.target)) } };
  }

  const peak = s === 1 ? Math.max(p.peak, bar.high) : Math.min(p.peak, bar.low);
  const moveR = (s * (peak - p.entry)) / p.riskPerShare;
  let stop = p.stop;
  let stopKind = p.stopKind;
  const better = (candidate: number) => (s === 1 ? candidate > stop : candidate < stop);
  if (moveR >= STOCK_BREAKEVEN_R && better(p.entry)) {
    stop = p.entry;
    stopKind = "BREAKEVEN";
  }
  if (moveR >= STOCK_TRAIL_FROM_R) {
    const trailed = peak - s * STOCK_TRAIL_ATR * p.atr;
    if (better(trailed)) {
      stop = round2(trailed);
      stopKind = "TRAIL";
    }
  }
  const position: StockPosition = { ...p, peak, stop, stopKind };
  // The 15:10 bar closes at 15:15, so the book is flat when that bar closes.
  if (minute5End(bar.timestamp) >= STOCK_SQUARE_OFF_MIN) {
    return { position, exit: { reason: "EOD_SQUARE_OFF", price: bar.close } };
  }
  return { position, exit: null };
}

// Minute of day (IST) at which a 5m bar that starts at `timestamp` closes.
export function minute5End(timestamp: string): number {
  return istMinute(timestamp) + 5;
}

// Modeled intraday round-trip charges for one position, by component.
export function stockChargeBreakdown(direction: "LONG" | "SHORT", entry: number, exit: number, quantity: number) {
  const buy = direction === "LONG" ? entry * quantity : exit * quantity;
  const sell = direction === "LONG" ? exit * quantity : entry * quantity;
  const c = intradayCosts(buy, sell, STOCK_BROKERAGE_PER_ORDER);
  return { brokerage: round2(c.brokerage), stt: round2(c.stt), exchange: round2(c.exchange), sebi: round2(c.sebi), stamp: round2(c.stamp), gst: round2(c.gst), total: round2(c.total) };
}

export function stockCharges(direction: "LONG" | "SHORT", entry: number, exit: number, quantity: number): number {
  return stockChargeBreakdown(direction, entry, exit, quantity).total;
}

export interface StockReplayTrade {
  symbol: string;
  date: string;
  direction: "LONG" | "SHORT";
  signalTime: string;
  exitTime: string;
  entry: number;
  exitPrice: number;
  exitReason: StockExitReason;
  grade: LabGrade;
  quantity: number;
  grossR: number;
  netR: number;
}

// Replays the intraday rules over stored 5m bars for many symbols at once. Positions are capped at STOCK_MAX_OPEN across
// symbols, one per symbol, and each session is flat by the square-off. The replay applies the relative-strength gate against
// NIFTY when NIFTY bars are passed. It does not apply the live VWAP-side alignment, so it is looser than the live scan on that.
export function replayStockIntraday(barsBySymbol: Map<string, Candle[]>, niftyBars?: Candle[]): StockReplayTrade[] {
  // With NIFTY 5m bars the relative-strength gate runs; without them the entry is not gated (the older, looser replay).
  const nifty = niftyBars ? niftyCloseByTime(niftyBars) : null;
  const byDay = new Map<string, Map<string, Candle[]>>();
  for (const [symbol, bars] of barsBySymbol) {
    for (const bar of bars) {
      const day = istDate(bar.timestamp);
      const perSymbol = byDay.get(day) ?? new Map<string, Candle[]>();
      perSymbol.set(symbol, [...(perSymbol.get(symbol) ?? []), bar]);
      byDay.set(day, perSymbol);
    }
  }

  const trades: StockReplayTrade[] = [];
  const seeds = new Map<string, StockPrior>(); // previous session's closes per symbol, the live seed
  for (const [date, perSymbol] of [...byDay.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const sessions = new Map<string, Candle[]>();
    for (const [symbol, bars] of perSymbol) sessions.set(symbol, [...bars].sort((x, y) => (x.timestamp < y.timestamp ? -1 : 1)));
    const times = [...new Set([...sessions.values()].flat().map((b) => b.timestamp))].sort();
    const open = new Map<string, { position: StockPosition; entryIndex: number; setup: StockSetup; quantity: number; symbolBars: Candle[] }>();

    for (const ts of times) {
      // Exits first, so a freed slot can take a new entry on the same bar.
      for (const [symbol, state] of [...open.entries()]) {
        const idx = state.symbolBars.findIndex((b) => b.timestamp === ts);
        if (idx < 0 || idx <= state.entryIndex) continue;
        const { position, exit } = stepStockPosition(state.position, state.symbolBars[idx]!);
        state.position = position;
        if (exit) {
          trades.push(toReplayTrade(symbol, date, state, exit.reason, exit.price, state.symbolBars[idx]!.timestamp));
          open.delete(symbol);
        }
      }

      const candidates: { symbol: string; setup: StockSetup; index: number; symbolBars: Candle[] }[] = [];
      for (const [symbol, symbolBars] of sessions) {
        if (open.has(symbol)) continue;
        const index = symbolBars.findIndex((b) => b.timestamp === ts);
        if (index < 0) continue;
        const aligned = (dir: "LONG" | "SHORT") => (nifty ? relativeStrengthOk(symbolBars, index, nifty, dir) : true);
        const setup = scanStockBar(symbolBars, index, aligned, seeds.get(symbol) ?? NO_PRIOR);
        if (setup) candidates.push({ symbol, setup, index, symbolBars });
      }
      candidates.sort((a, b) => b.setup.score - a.setup.score);
      for (const c of candidates) {
        if (open.size >= STOCK_MAX_OPEN) break;
        const position: StockPosition = {
          direction: c.setup.direction,
          entry: c.setup.entry,
          stop: c.setup.stop,
          target: c.setup.target,
          riskPerShare: c.setup.riskPerShare,
          atr: c.setup.atr,
          peak: c.setup.entry,
          stopKind: "INITIAL",
        };
        open.set(c.symbol, { position, entryIndex: c.index, setup: c.setup, quantity: c.setup.quantity, symbolBars: c.symbolBars });
      }
    }

    for (const [symbol, symbolBars] of sessions) seeds.set(symbol, { m5: symbolBars.map((b) => b.close), m15: closes15mOf(symbolBars) });
    // Any position still open at the last bar of the session closes there.
    for (const [symbol, state] of open) {
      const last = state.symbolBars[state.symbolBars.length - 1]!;
      trades.push(toReplayTrade(symbol, date, state, "EOD_SQUARE_OFF", last.close, last.timestamp));
    }
  }
  return trades;
}

function toReplayTrade(
  symbol: string,
  date: string,
  state: { position: StockPosition; setup: StockSetup; quantity: number },
  reason: StockExitReason,
  price: number,
  exitTime: string,
): StockReplayTrade {
  const { position, setup, quantity } = state;
  const sign = position.direction === "LONG" ? 1 : -1;
  const risk = position.riskPerShare;
  const grossR = round2((sign * (price - position.entry)) / risk);
  const charges = stockCharges(position.direction, position.entry, price, quantity);
  const netR = round2((sign * (price - position.entry) * quantity - charges) / (risk * quantity));
  return {
    symbol,
    date,
    direction: position.direction,
    signalTime: setup.signalTime,
    exitTime,
    entry: position.entry,
    exitPrice: price,
    exitReason: reason,
    grade: setup.grade,
    quantity,
    grossR,
    netR,
  };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
