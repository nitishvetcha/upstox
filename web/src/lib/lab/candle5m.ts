// lab-candle-5m: 5-minute signals for one IST session (pure). Signals repeat through the session, at least 4 bars apart per direction.
// Every pattern needs the same trend confluence. LONG: EMA9 >= EMA21 and EMA9 rising, and close > VWAP when a session VWAP exists. SHORT: the mirror.
// The 09:15-09:30 range must be 0.35x to 1.20x the daily ATR(14) (dailyContext in bars.ts); without it no signal.
//   ORB_5M_BREAKOUT         fresh 5m close beyond the 09:15-09:30 range, then a first-pullback confirmation: a later bar within
//                           6 bars whose low stays within 0.25 ATR of the range edge (no lower than edge - 0.25 ATR) and closes
//                           bullish back above it. Body >= 55%, volume >= 1.3x when present, RSI 52-76 (24-48 short),
//                           breakout close within 1.5 ATR of the range edge (anti-chase). Stop: pullback low, capped at 1.5 ATR.
//   INSIDE_BAR_5M_BREAKOUT  inside bar narrower than 0.8 ATR after a directional mother bar, broken out in trend, volume >= 1.3x when present
// The inside-bar signal needs a fresh level: its stop sits at least 0.25 ATR from the last stop in that direction.
// RSI above 78 blocks new longs on that pattern, RSI below 22 blocks new shorts. Stops are structural, capped at 2.5 ATR.
// VWAP and volume are optional: with no futures volume yet (partial live data) the price, EMA and RSI rules still evaluate.
// Entries 09:30–13:30 IST, one score floor all session (75 with volume, 72 without). 10:00–11:00 takes only A+ (score >= 85):
// that hour is the stored history's loss cluster. Restored 2026-12-09 after the A/B on OOS 25-26 (PF 1.04 vs 0.64, DD 3.8R vs 10.7R).
// The 15m close must sit on the trend side of its EMA 20 (htf.ts).
// VWAP_ENGULFING_5M was removed: on the stored history it was the worst pattern (PF 0.84, -72.5R over 1,140 trades).
import type { Candle } from "../types.ts";
import {
  averageVolume, bodyShare, boundStop, confluenceReasons, istDate, istMinute, runningVwap, sessionIndicators,
  SESSION_OPEN_MIN, type DailyContext,
} from "./bars.ts";
import { htfPasses, htfSeries } from "./htf.ts";
import type { LabSignal } from "./profiles.ts";
import { executionPoints, finishScore, opposingWickShare, scoreSetup, type SetupInput } from "./scoring.ts";

const OR_END = SESSION_OPEN_MIN + 15; // 09:30
const OR_MIN_ATR = 0.35;             // opening range width, as a multiple of the daily ATR(14)
const OR_MAX_ATR = 1.20;
// Last entry minute: 13:30 IST.
export const ENTRY_CUTOFF_MIN = 13 * 60 + 30;
// Signals below this score (grades B and C) are dropped before they reach the ledger.
const MIN_SCORE = 75;
const MIN_SCORE_NO_VOLUME = 72;
const DRAIN_FROM_MIN = 10 * 60;      // 10:00 IST: the hour the stored history lost in
const DRAIN_TO_MIN = 11 * 60;        // 11:00 IST
const A_PLUS_SCORE = 85;
const COOLDOWN_BARS = 4;
const FRESH_LEVEL_ATR = 0.25;
const ANTI_CHASE_ATR = 1.5;
const PULLBACK_WAIT_BARS = 6;        // the first pullback must come within 30 minutes of the breakout
const PULLBACK_ATR = 0.25;
const STOP_CAP_ATR = 2.5;
const ORB_STOP_CAP_ATR = 1.5;
const EXHAUSTED_LONG_RSI = 78;
const EXHAUSTED_SHORT_RSI = 22;
const PATTERN_VOLUME = 1.3;

type Direction = "LONG" | "SHORT";

// Per-gate counts for the latest-check line. Each count is one bar (or one lapsed breakout) that failed at that gate, not a trade.
export interface CandleGates { no_daily_ctx: number; or_width: number; no_pullback: number; htf_15m: number; score_gate: number; rvol_gate: number }
export const emptyCandleGates = (): CandleGates => ({ no_daily_ctx: 0, or_width: 0, no_pullback: 0, htf_15m: 0, score_gate: 0, rvol_gate: 0 });

export function scanCandle5m(session: Candle[], daily: DailyContext | null = null, gates: CandleGates = emptyCandleGates()): LabSignal[] {
  if (session.length === 0) return [];
  const date = istDate(session[0]!.timestamp);
  const opening = session.filter((c) => istMinute(c.timestamp) < OR_END);
  if (opening.length < 3) return [];
  const orbHigh = Math.max(...opening.map((c) => c.high));
  const orbLow = Math.min(...opening.map((c) => c.low));
  // The opening range must be 0.35x to 1.20x the daily ATR(14). Without daily context the width cannot be checked: no signal.
  if (!daily) { gates.no_daily_ctx += 1; return []; }
  const width = orbHigh - orbLow;
  if (width < OR_MIN_ATR * daily.atr14 || width > OR_MAX_ATR * daily.atr14) { gates.or_width += 1; return []; }
  const ind = sessionIndicators(session);
  const htf = htfSeries(session, 5);
  // Cooldown per direction and pattern: an inside-bar fire on the breakout bar must not block the ORB pullback that follows it.
  const lastBar: Record<string, number> = {};
  const lastStop: Record<Direction, number | null> = { LONG: null, SHORT: null };
  // The breakout bar index awaiting its first pullback, per direction (null: none).
  const armed: Record<Direction, number | null> = { LONG: null, SHORT: null };
  const out: LabSignal[] = [];

  const fire = (direction: Direction, kind: LabSignal["kind"], patternName: LabSignal["patternName"], bar: Candle, i: number, stop: number, reasons: string[], setup: SetupInput) => {
    const risk = direction === "LONG" ? bar.close - stop : stop - bar.close;
    const key = `${direction}:${kind}`;
    if (i - (lastBar[key] ?? -Infinity) < COOLDOWN_BARS || !(risk > 0)) return;
    // Execution is not known until the collector has the option quote, so the scanner scores the first four parts only.
    const scored = finishScore(scoreSetup(setup), executionPoints({ timeframe: "5m", minute: istMinute(bar.timestamp), spreadPct: undefined, eventRisk: null }));
    // Without futures volume the volume points are missing, so the same setup tops out in the 70s: the bar is judged at 72.
    if (scored.score < (bar.volume === null ? MIN_SCORE_NO_VOLUME : MIN_SCORE)) { gates.score_gate += 1; return; }
    const m = istMinute(bar.timestamp);
    if (m >= DRAIN_FROM_MIN && m < DRAIN_TO_MIN && scored.score < A_PLUS_SCORE) { gates.score_gate += 1; return; }
    lastBar[key] = i;
    lastStop[direction] = stop;
    out.push({
      profile: "lab-candle-5m", date, direction, kind, patternName, signalTime: bar.timestamp,
      entry: bar.close, stop, vwap: runningVwap(session, i), orbHigh, orbLow, reasons,
      score: scored.score, grade: scored.grade, scoreBreakdown: scored.breakdown,
    });
  };
  // A stop away from the last signal's stop: a new level, not a re-trigger on the same price.
  const freshLevel = (direction: Direction, stop: number, atr: number): boolean => {
    const last = lastStop[direction];
    return last === null || Math.abs(stop - last) >= FRESH_LEVEL_ATR * atr;
  };

  for (let i = 1; i < session.length; i++) {
    const bar = session[i]!;
    const prev = session[i - 1]!;
    const m = istMinute(bar.timestamp);
    if (m < OR_END || m >= ENTRY_CUTOFF_MIN) continue;

    const vwap = runningVwap(session, i);
    const atr = ind.atr[i] ?? null;
    const rsi = ind.rsi[i] ?? null;
    const e9 = ind.ema9[i] ?? null;
    const e21 = ind.ema21[i] ?? null;
    const e9Prev = ind.ema9[i - 1] ?? null;
    if (atr === null || atr <= 0 || rsi === null || e9 === null || e21 === null || e9Prev === null) continue;

    const avg = averageVolume(session, i, 20, 1);
    const volumeRatio = bar.volume !== null && avg !== null && avg > 0 ? bar.volume / avg : null;
    // Volume must confirm when the bar carries it; a bar with no volume (partial live data) is judged on price alone.
    const volumeOk = (min: number) => bar.volume === null || (volumeRatio !== null && volumeRatio >= min);
    const longTrend = (vwap === null || bar.close > vwap) && e9 >= e21 && e9 > e9Prev && htfPasses(htf[i] ?? null, "LONG");
    const shortTrend = (vwap === null || bar.close < vwap) && e9 <= e21 && e9 < e9Prev && htfPasses(htf[i] ?? null, "SHORT");
    const longReasons = confluenceReasons("LONG", rsi, volumeRatio, atr, vwap !== null);
    const shortReasons = confluenceReasons("SHORT", rsi, volumeRatio, atr, vwap !== null);
    const body = bodyShare(bar);
    const setupFor = (direction: Direction, volumeFloor: number, distanceAtr: number): SetupInput => ({
      timeframe: "5m", direction, hasVwap: vwap !== null, volumeRatio, volumeFloor, body,
      opposingWick: opposingWickShare(bar, direction), distanceAtr, rsi,
    });

    // ORB, first pullback: a qualifying cross of the opening range arms the direction. It fires on the first later bar that
    // pulls back to within 0.25 ATR of the range edge and closes back beyond it, within PULLBACK_WAIT_BARS. The breakout bar
    // itself never fires, and the setup lapses if price closes back through the edge first.
    const crossUp = prev.close <= orbHigh && bar.close > orbHigh && bar.close > bar.open && body >= 0.55 &&
      rsi >= 52 && rsi <= 76 && bar.close - orbHigh <= ANTI_CHASE_ATR * atr && volumeOk(PATTERN_VOLUME);
    const crossDown = prev.close >= orbLow && bar.close < orbLow && bar.close < bar.open && body >= 0.55 &&
      rsi >= 24 && rsi <= 48 && orbLow - bar.close <= ANTI_CHASE_ATR * atr && volumeOk(PATTERN_VOLUME);
    const lapsed = (d: Direction, level: number) => (d === "LONG" ? bar.close < level : bar.close > level);
    if (armed.LONG !== null && (i - armed.LONG > PULLBACK_WAIT_BARS || lapsed("LONG", orbHigh))) { armed.LONG = null; gates.no_pullback += 1; }
    if (armed.SHORT !== null && (i - armed.SHORT > PULLBACK_WAIT_BARS || lapsed("SHORT", orbLow))) { armed.SHORT = null; gates.no_pullback += 1; }
    const longPullback = armed.LONG !== null && i > armed.LONG && bar.low <= orbHigh + PULLBACK_ATR * atr &&
      bar.low >= orbHigh - PULLBACK_ATR * atr && bar.close > bar.open && bar.close > orbHigh && body >= 0.55 && longTrend && volumeOk(PATTERN_VOLUME);
    const shortPullback = armed.SHORT !== null && i > armed.SHORT && bar.high >= orbLow - PULLBACK_ATR * atr &&
      bar.high <= orbLow + PULLBACK_ATR * atr && bar.close < bar.open && bar.close < orbLow && body >= 0.55 && shortTrend && volumeOk(PATTERN_VOLUME);
    // Gate counts: a breakout bar whose price structure passes but fails on volume, or on the 15m trend.
    const upStructure = bar.close > orbHigh && bar.close > bar.open && body >= 0.55 && rsi >= 52 && rsi <= 76 && bar.close - orbHigh <= ANTI_CHASE_ATR * atr;
    const downStructure = bar.close < orbLow && bar.close < bar.open && body >= 0.55 && rsi >= 24 && rsi <= 48 && orbLow - bar.close <= ANTI_CHASE_ATR * atr;
    if ((upStructure || downStructure) && !volumeOk(PATTERN_VOLUME)) gates.rvol_gate += 1;
    if ((upStructure || downStructure) && !htfPasses(htf[i] ?? null, upStructure ? "LONG" : "SHORT")) gates.htf_15m += 1;
    if (longPullback) {
      fire("LONG", "OR_BREAKOUT", "ORB_5M_BREAKOUT", bar, i, boundStop("LONG", bar.low, bar.close, atr, ORB_STOP_CAP_ATR), longReasons, setupFor("LONG", PATTERN_VOLUME, (bar.close - orbHigh) / atr));
      armed.LONG = null;
    } else if (crossUp) {
      armed.LONG = i;
    }
    if (shortPullback) {
      fire("SHORT", "OR_BREAKOUT", "ORB_5M_BREAKOUT", bar, i, boundStop("SHORT", bar.high, bar.close, atr, ORB_STOP_CAP_ATR), shortReasons, setupFor("SHORT", PATTERN_VOLUME, (orbLow - bar.close) / atr));
      armed.SHORT = null;
    } else if (crossDown) {
      armed.SHORT = i;
    }

    // Inside bar: prev is narrow and sits inside a directional mother bar; this bar closes beyond prev's range.
    const mother = session[i - 2];
    // An ORB breakout armed on this or an earlier bar takes the move: its first pullback is the entry, so the inside-bar
    // break on the same move is skipped (one entry per move, ORB preferred).
    if (mother && prev.high <= mother.high && prev.low >= mother.low && prev.high - prev.low < 0.8 * atr && bodyShare(mother) >= 0.5) {
      const motherBullish = mother.close > mother.open;
      if (motherBullish && armed.LONG === null && bar.close > prev.high && bar.close > bar.open && longTrend && rsi <= EXHAUSTED_LONG_RSI && volumeOk(PATTERN_VOLUME)) {
        const stop = boundStop("LONG", prev.low, bar.close, atr, STOP_CAP_ATR);
        if (freshLevel("LONG", stop, atr)) fire("LONG", "INSIDE_BAR_BREAK", "INSIDE_BAR_5M_BREAKOUT", bar, i, stop, longReasons, setupFor("LONG", PATTERN_VOLUME, (bar.close - prev.high) / atr));
      }
      if (!motherBullish && armed.SHORT === null && bar.close < prev.low && bar.close < bar.open && shortTrend && rsi >= EXHAUSTED_SHORT_RSI && volumeOk(PATTERN_VOLUME)) {
        const stop = boundStop("SHORT", prev.high, bar.close, atr, STOP_CAP_ATR);
        if (freshLevel("SHORT", stop, atr)) fire("SHORT", "INSIDE_BAR_BREAK", "INSIDE_BAR_5M_BREAKOUT", bar, i, stop, shortReasons, setupFor("SHORT", PATTERN_VOLUME, (prev.low - bar.close) / atr));
      }
    }
  }
  return out;
}
