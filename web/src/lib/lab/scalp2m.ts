// lab-scalp-2m: 2-minute momentum signals for one IST session (pure). Signals repeat through the session, at least 4 bars apart per direction.
// Trend confluence. LONG: EMA9 > EMA21, RSI 54-76, and close > VWAP when a session VWAP exists. SHORT: EMA9 < EMA21, RSI 24-46, close < VWAP.
//   MOMENTUM_SWING_2M  two strong candles (body >= 60% of range, opposing wick <= 25%) closing beyond the 5-bar swing high (low);
//                      the break is at most 1.2 ATR past the swing, and the breakout bar's volume is >= 1.2x its 10-bar average when volume is present
// VWAP is optional: with no futures volume yet (partial live data) the trend runs on EMA and RSI alone, and the volume check passes.
// VWAP_RECLAIM_2M is switched off (2026-12 decision 1B): on the stored history it carried most of the profile's loss.
// Stops are structural, capped at 2 ATR. The option spread gate (bid-ask <= 0.8% of LTP) lives in buildLabAnalysis.
import type { Candle } from "../types.ts";
import { averageVolume, bodyShare, boundStop, confluenceReasons, istDate, istMinute, runningVwap, sessionIndicators } from "./bars.ts";
import { htfPasses, htfSeries } from "./htf.ts";
import type { LabSignal } from "./profiles.ts";
import { executionPoints, finishScore, opposingWickShare, scoreSetup, type SetupInput } from "./scoring.ts";

// Upgrade (backtest-led): entries only in two windows, 09:20–11:00 and 13:45–14:50 IST, with the 15m trend aligned (htf.ts)
// and only A+ / A setups (score >= 75). Open trades are still managed to the square-off.
export const ENTRY_CUTOFF_MIN = 14 * 60 + 50; // last 2m entry minute, used in the readiness text
const PRIME_WINDOWS: ReadonlyArray<readonly [number, number]> = [[9 * 60 + 20, 11 * 60], [13 * 60 + 45, 14 * 60 + 50]];
const MIN_SCORE = 75;
const MIN_SCORE_NO_VOLUME = 72;

function inPrimeWindow(minute: number): boolean {
  return PRIME_WINDOWS.some(([from, to]) => minute >= from && minute < to);
}
const STRONG_BODY_SHARE = 0.6;
const OPPOSING_WICK_MAX = 0.25;
const SWING_BARS = 5;
const COOLDOWN_BARS = 4;
const ANTI_CHASE_ATR = 1.2;
const MOMENTUM_VOLUME = 1.2;
const STOP_CAP_ATR = 2;

// A strong candle in `direction` (1 long, -1 short): the body leads, and the wick against it is small.
function isStrong(bar: Candle, direction: 1 | -1): boolean {
  const range = bar.high - bar.low;
  if (!(range > 0)) return false;
  const body = direction * (bar.close - bar.open);
  const opposingWick = direction === 1 ? bar.high - Math.max(bar.open, bar.close) : Math.min(bar.open, bar.close) - bar.low;
  return body > 0 && body / range >= STRONG_BODY_SHARE && opposingWick / range <= OPPOSING_WICK_MAX;
}

export function scanScalp2m(session: Candle[]): LabSignal[] {
  if (session.length === 0) return [];
  const date = istDate(session[0]!.timestamp);
  const ind = sessionIndicators(session);
  const htf = htfSeries(session, 2);
  const lastBar = { LONG: -Infinity, SHORT: -Infinity };
  const out: LabSignal[] = [];

  const add = (direction: "LONG" | "SHORT", kind: LabSignal["kind"], patternName: LabSignal["patternName"], bar: Candle, i: number, stop: number, reasons: string[], setup: SetupInput) => {
    const risk = direction === "LONG" ? bar.close - stop : stop - bar.close;
    if (i - lastBar[direction] < COOLDOWN_BARS || !(risk > 0)) return;
    // Execution waits for the option quote (collector), so the scanner scores the first four parts only.
    const scored = finishScore(scoreSetup(setup), executionPoints({ timeframe: "2m", minute: istMinute(bar.timestamp), spreadPct: undefined, eventRisk: null }));
    // Without futures volume the volume points are missing: the bar is judged at 72 instead of 75.
    if (scored.score < (bar.volume === null ? MIN_SCORE_NO_VOLUME : MIN_SCORE)) return;
    lastBar[direction] = i;
    out.push({
      profile: "lab-scalp-2m", date, direction, kind, patternName, signalTime: bar.timestamp,
      entry: bar.close, stop, vwap: runningVwap(session, i), orbHigh: null, orbLow: null, reasons,
      score: scored.score, grade: scored.grade, scoreBreakdown: scored.breakdown,
    });
  };

  for (let i = 1; i < session.length; i++) {
    const bar = session[i]!;
    const prev = session[i - 1]!;
    if (!inPrimeWindow(istMinute(bar.timestamp))) continue;

    const vwap = runningVwap(session, i);
    const atr = ind.atr[i] ?? null;
    const rsi = ind.rsi[i] ?? null;
    const e9 = ind.ema9[i] ?? null;
    const e21 = ind.ema21[i] ?? null;
    if (atr === null || atr <= 0 || rsi === null || e9 === null || e21 === null) continue;

    const avg = averageVolume(session, i, 10, 1);
    const volumeRatio = bar.volume !== null && avg !== null && avg > 0 ? bar.volume / avg : null;
    const longTrend = e9 > e21 && (vwap === null || bar.close > vwap) && rsi >= 54 && rsi <= 76 && htfPasses(htf[i] ?? null, "LONG");
    const shortTrend = e9 < e21 && (vwap === null || bar.close < vwap) && rsi >= 24 && rsi <= 46 && htfPasses(htf[i] ?? null, "SHORT");
    const longReasons = confluenceReasons("LONG", rsi, volumeRatio, atr, vwap !== null);
    const shortReasons = confluenceReasons("SHORT", rsi, volumeRatio, atr, vwap !== null);
    const body = bodyShare(bar);
    const setupFor = (direction: "LONG" | "SHORT", distanceAtr: number): SetupInput => ({
      timeframe: "2m", direction, hasVwap: vwap !== null, volumeRatio, volumeFloor: MOMENTUM_VOLUME, body,
      opposingWick: opposingWickShare(bar, direction), distanceAtr, rsi,
    });

    // Momentum: the pair (prev, bar) closes beyond the micro-swing of the SWING_BARS bars that end just before it.
    if (i >= SWING_BARS + 1) {
      const swing = session.slice(i - 1 - SWING_BARS, i - 1);
      const swingHigh = Math.max(...swing.map((c) => c.high));
      const swingLow = Math.min(...swing.map((c) => c.low));
      const volumeConfirms = bar.volume === null || (volumeRatio !== null && volumeRatio >= MOMENTUM_VOLUME);
      if (isStrong(prev, 1) && isStrong(bar, 1) && bar.close > swingHigh && bar.close - swingHigh <= ANTI_CHASE_ATR * atr && longTrend && volumeConfirms) {
        add("LONG", "MICRO_SWING_BREAK", "MOMENTUM_SWING_2M", bar, i, boundStop("LONG", Math.min(prev.low, bar.low), bar.close, atr, STOP_CAP_ATR), longReasons, setupFor("LONG", (bar.close - swingHigh) / atr));
      }
      if (isStrong(prev, -1) && isStrong(bar, -1) && bar.close < swingLow && swingLow - bar.close <= ANTI_CHASE_ATR * atr && shortTrend && volumeConfirms) {
        add("SHORT", "MICRO_SWING_BREAK", "MOMENTUM_SWING_2M", bar, i, boundStop("SHORT", Math.max(prev.high, bar.high), bar.close, atr, STOP_CAP_ATR), shortReasons, setupFor("SHORT", (swingLow - bar.close) / atr));
      }
    }
  }
  return out;
}
