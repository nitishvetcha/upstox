// lab-candle-5m: 5-minute signals for one IST session (pure). Signals repeat through the session, at least 4 bars apart per direction.
// Every pattern needs the same trend confluence. LONG: EMA9 >= EMA21 and EMA9 rising, and close > VWAP when a session VWAP exists. SHORT: the mirror.
//   ORB_5M_BREAKOUT         fresh 5m close beyond the 09:15-09:30 range, body >= 55%, volume >= 1.3x when present,
//                           RSI 52-76 (24-48 short), close within 1.5 ATR of the range edge (anti-chase)
//   VWAP_ENGULFING_5M       engulfing bar, body >= 60%, reaches VWAP (EMA21 when there is no VWAP) and closes back in trend, volume >= 1.4x when present
//   INSIDE_BAR_5M_BREAKOUT  inside bar narrower than 0.8 ATR after a directional mother bar, broken out in trend, volume >= 1.3x when present
// Engulfing and inside-bar signals also need a fresh level: their stop sits at least 0.25 ATR from the last stop in that direction.
// RSI above 78 blocks new longs on those two patterns, RSI below 22 blocks new shorts. Stops are structural, capped at 2.5 ATR.
// VWAP and volume are optional: with no futures volume yet (partial live data) the price, EMA and RSI rules still evaluate.
// Upgrade (backtest-led): entries only 09:30–11:30 IST (the opening range completes at 09:30), the 15m close must sit on the
// trend side of its EMA 20 with the EMA turning the same way (htf.ts), and only A+ / A setups (score >= 75) open.
import type { Candle } from "../types.ts";
import {
  averageVolume, bodyShare, boundStop, confluenceReasons, istDate, istMinute, runningVwap, sessionIndicators,
  SESSION_OPEN_MIN,
} from "./bars.ts";
import { htfPasses, htfSeries } from "./htf.ts";
import type { LabSignal } from "./profiles.ts";
import { executionPoints, finishScore, opposingWickShare, scoreSetup, type SetupInput } from "./scoring.ts";

const OR_END = SESSION_OPEN_MIN + 15; // 09:30
// Last entry minute: 11:30 IST. Midday breakouts after this had no follow-through on the stored history.
export const ENTRY_CUTOFF_MIN = 11 * 60 + 30;
// Signals below this score (grades B and C) are dropped before they reach the ledger.
const MIN_SCORE = 75;
const MIN_SCORE_NO_VOLUME = 72;
const COOLDOWN_BARS = 4;
const FRESH_LEVEL_ATR = 0.25;
const ANTI_CHASE_ATR = 1.5;
const STOP_CAP_ATR = 2.5;
const EXHAUSTED_LONG_RSI = 78;
const EXHAUSTED_SHORT_RSI = 22;
const PATTERN_VOLUME = 1.3;
// Engulfing keeps the stricter 1.4x: at 1.15x it doubled the losing trades (backtest 2026-12-07, 7fc75a31 vs the 1.4x A/B).
const ENGULF_VOLUME = 1.4;

type Direction = "LONG" | "SHORT";

export function scanCandle5m(session: Candle[]): LabSignal[] {
  if (session.length === 0) return [];
  const date = istDate(session[0]!.timestamp);
  const opening = session.filter((c) => istMinute(c.timestamp) < OR_END);
  if (opening.length < 3) return [];
  const orbHigh = Math.max(...opening.map((c) => c.high));
  const orbLow = Math.min(...opening.map((c) => c.low));
  const ind = sessionIndicators(session);
  const htf = htfSeries(session, 5);
  const lastBar: Record<Direction, number> = { LONG: -Infinity, SHORT: -Infinity };
  const lastStop: Record<Direction, number | null> = { LONG: null, SHORT: null };
  const out: LabSignal[] = [];

  const fire = (direction: Direction, kind: LabSignal["kind"], patternName: LabSignal["patternName"], bar: Candle, i: number, stop: number, reasons: string[], setup: SetupInput) => {
    const risk = direction === "LONG" ? bar.close - stop : stop - bar.close;
    if (i - lastBar[direction] < COOLDOWN_BARS || !(risk > 0)) return;
    // Execution is not known until the collector has the option quote, so the scanner scores the first four parts only.
    const scored = finishScore(scoreSetup(setup), executionPoints({ timeframe: "5m", minute: istMinute(bar.timestamp), spreadPct: undefined, eventRisk: null }));
    // Without futures volume the volume points are missing, so the same setup tops out in the 70s: the bar is judged at 72.
    if (scored.score < (bar.volume === null ? MIN_SCORE_NO_VOLUME : MIN_SCORE)) return;
    lastBar[direction] = i;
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

    // ORB: a fresh cross of the opening range, not already extended beyond the anti-chase distance.
    if (prev.close <= orbHigh && bar.close > orbHigh && longTrend && bar.close > bar.open && body >= 0.55 &&
        rsi >= 52 && rsi <= 76 && bar.close - orbHigh <= ANTI_CHASE_ATR * atr && volumeOk(PATTERN_VOLUME)) {
      fire("LONG", "OR_BREAKOUT", "ORB_5M_BREAKOUT", bar, i, boundStop("LONG", bar.low, bar.close, atr, STOP_CAP_ATR), longReasons, setupFor("LONG", PATTERN_VOLUME, (bar.close - orbHigh) / atr));
    }
    if (prev.close >= orbLow && bar.close < orbLow && shortTrend && bar.close < bar.open && body >= 0.55 &&
        rsi >= 24 && rsi <= 48 && orbLow - bar.close <= ANTI_CHASE_ATR * atr && volumeOk(PATTERN_VOLUME)) {
      fire("SHORT", "OR_BREAKOUT", "ORB_5M_BREAKOUT", bar, i, boundStop("SHORT", bar.high, bar.close, atr, STOP_CAP_ATR), shortReasons, setupFor("SHORT", PATTERN_VOLUME, (orbLow - bar.close) / atr));
    }

    // Engulfing: the pullback reached VWAP (or EMA21 without one), then a decisive bar closes back in trend.
    const bullishEngulf = prev.close < prev.open && bar.close > bar.open && bar.open <= prev.close && bar.close >= prev.open;
    const bearishEngulf = prev.close > prev.open && bar.close < bar.open && bar.open >= prev.close && bar.close <= prev.open;
    const longReach = vwap === null ? e21 : Math.max(vwap, e21);
    const shortReach = vwap === null ? e21 : Math.min(vwap, e21);
    if (bullishEngulf && body >= 0.6 && bar.low <= longReach && longTrend && rsi <= EXHAUSTED_LONG_RSI && volumeOk(ENGULF_VOLUME)) {
      const stop = boundStop("LONG", bar.low, bar.close, atr, STOP_CAP_ATR);
      if (freshLevel("LONG", stop, atr)) fire("LONG", "ENGULF_VWAP", "VWAP_ENGULFING_5M", bar, i, stop, longReasons, setupFor("LONG", ENGULF_VOLUME, (bar.close - longReach) / atr));
    }
    if (bearishEngulf && body >= 0.6 && bar.high >= shortReach && shortTrend && rsi >= EXHAUSTED_SHORT_RSI && volumeOk(ENGULF_VOLUME)) {
      const stop = boundStop("SHORT", bar.high, bar.close, atr, STOP_CAP_ATR);
      if (freshLevel("SHORT", stop, atr)) fire("SHORT", "ENGULF_VWAP", "VWAP_ENGULFING_5M", bar, i, stop, shortReasons, setupFor("SHORT", ENGULF_VOLUME, (shortReach - bar.close) / atr));
    }

    // Inside bar: prev is narrow and sits inside a directional mother bar; this bar closes beyond prev's range.
    const mother = session[i - 2];
    if (mother && prev.high <= mother.high && prev.low >= mother.low && prev.high - prev.low < 0.8 * atr && bodyShare(mother) >= 0.5) {
      const motherBullish = mother.close > mother.open;
      if (motherBullish && bar.close > prev.high && bar.close > bar.open && longTrend && rsi <= EXHAUSTED_LONG_RSI && volumeOk(PATTERN_VOLUME)) {
        const stop = boundStop("LONG", prev.low, bar.close, atr, STOP_CAP_ATR);
        if (freshLevel("LONG", stop, atr)) fire("LONG", "INSIDE_BAR_BREAK", "INSIDE_BAR_5M_BREAKOUT", bar, i, stop, longReasons, setupFor("LONG", PATTERN_VOLUME, (bar.close - prev.high) / atr));
      }
      if (!motherBullish && bar.close < prev.low && bar.close < bar.open && shortTrend && rsi >= EXHAUSTED_SHORT_RSI && volumeOk(PATTERN_VOLUME)) {
        const stop = boundStop("SHORT", prev.high, bar.close, atr, STOP_CAP_ATR);
        if (freshLevel("SHORT", stop, atr)) fire("SHORT", "INSIDE_BAR_BREAK", "INSIDE_BAR_5M_BREAKOUT", bar, i, stop, shortReasons, setupFor("SHORT", PATTERN_VOLUME, (prev.low - bar.close) / atr));
      }
    }
  }
  return out;
}
