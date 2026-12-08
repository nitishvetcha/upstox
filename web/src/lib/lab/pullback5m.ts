// lab-scalp-2m (replaced by a 5-minute trend pullback): signals for one IST session (pure). Repeats through the session, at least
// 4 bars apart per direction. Entries only 10:00–14:30 IST. A confirmation bar with volume needs RVOL >= 1.5 and score >= 80; one
// with no volume (index bars) needs body >= 60% and score >= 72 instead.
// LONG: 15m trend up (htf.ts: 15m close above a rising 15m EMA20), spot above a rising session VWAP, the pullback bar's low
// touches VWAP or EMA21 and it closed back above VWAP, then the confirmation bar closes above the pullback bar's high with a
// body of at least 50%. SHORT mirrors every rule.
// Stop: the lower of the pullback low and EMA21 - 0.25 ATR, capped at 1.5 ATR. Exits are managed by the paper engine.
import type { Candle } from "../types.ts";
import { averageVolume, bodyShare, boundStop, confluenceReasons, istDate, istMinute, runningVwap, sessionIndicators } from "./bars.ts";
import { htfPasses, htfSeries } from "./htf.ts";
import type { LabSignal } from "./profiles.ts";
import { executionPoints, finishScore, gradeOf, opposingWickShare, scoreSetup, type SetupInput } from "./scoring.ts";

export const PULLBACK_FROM_MIN = 10 * 60;   // 10:00 IST
export const PULLBACK_TO_MIN = 14 * 60 + 30; // 14:30 IST, last entry minute (exclusive)
export const PULLBACK_RVOL_MIN = 1.5;
export const PULLBACK_SCORE_MIN = 80;
// Index bars with no volume (0 or null): no RVOL, so the confirmation bar must show a fuller body and a lower score floor.
export const PULLBACK_NO_VOL_BODY = 0.6;
export const PULLBACK_NO_VOL_SCORE_MIN = 72;
// Without volume there is no VWAP either, so the points left are trend 15 (EMA only), structure 25, RSI 15 and execution 10: 65.
const NO_VOLUME_MAX = 65;
const COOLDOWN_BARS = 4;
const CONFIRM_BODY = 0.5;
const VOLUME_FLOOR = 1.0;
const VOLUME_LOOKBACK = 20;
const STOP_CAP_ATR = 1.5;
const EMA_BUFFER_ATR = 0.25;
const RSI_LONG: [number, number] = [52, 76];
const RSI_SHORT: [number, number] = [24, 48];

export function scanPullback5m(session: Candle[]): LabSignal[] {
  if (session.length === 0) return [];
  const date = istDate(session[0]!.timestamp);
  const ind = sessionIndicators(session);
  const htf = htfSeries(session, 5);
  const lastBar = { LONG: -Infinity, SHORT: -Infinity };
  const out: LabSignal[] = [];

  for (let i = 3; i < session.length; i++) {
    const bar = session[i]!;
    const pull = session[i - 1]!;
    const minute = istMinute(bar.timestamp);
    if (minute < PULLBACK_FROM_MIN || minute >= PULLBACK_TO_MIN) continue;

    // Index spot bars carry no volume, so VWAP does not exist for them: the no-volume path uses EMA21 as its reference instead.
    const noVolume = !bar.volume;
    const vwap = runningVwap(session, i);
    const vwapRef = runningVwap(session, i - 3);
    const vwapPull = runningVwap(session, i - 1);
    const atr = ind.atr[i] ?? null;
    const rsi = ind.rsi[i] ?? null;
    const e21 = ind.ema21[i] ?? null;
    const e21Pull = ind.ema21[i - 1] ?? null;
    if (atr === null || atr <= 0 || rsi === null || e21 === null || e21Pull === null) continue;
    if (!noVolume && (vwap === null || vwapRef === null || vwapPull === null)) continue;

    // VWAP as the scorer and the signal see it: absent on a no-volume bar, even when earlier bars in the session carried volume.
    const vwapOk = noVolume ? null : vwap;
    const avg = averageVolume(session, i, VOLUME_LOOKBACK, 1);
    const volumeRatio = !noVolume && avg !== null && avg > 0 ? bar.volume! / avg : null;
    const volumeOk = noVolume || (volumeRatio !== null && volumeRatio >= VOLUME_FLOOR);
    const body = bodyShare(bar);
    const htfState = htf[i] ?? null;

    const fire = (direction: "LONG" | "SHORT", structural: number, reasons: string[]) => {
      const stop = boundStop(direction, structural, bar.close, atr, STOP_CAP_ATR);
      const risk = direction === "LONG" ? bar.close - stop : stop - bar.close;
      if (i - lastBar[direction] < COOLDOWN_BARS || !(risk > 0)) return;
      const setup: SetupInput = {
        timeframe: "5m", direction, hasVwap: vwapOk !== null, volumeRatio, volumeFloor: VOLUME_FLOOR, body,
        opposingWick: opposingWickShare(bar, direction), distanceAtr: Math.abs(bar.close - (vwapOk ?? e21)) / atr, rsi,
      };
      // Execution waits for the option quote (collector), so the scanner scores the first four parts only.
      const parts = finishScore(scoreSetup(setup), executionPoints({ timeframe: "5m", minute, spreadPct: undefined, eventRisk: null }));
      // Without volume the volume points are absent (65 left: trend, structure, RSI, execution), so those are rescaled to 0-100.
      const b = parts.breakdown;
      const score = noVolume ? Math.round(((b.trend + b.structure + b.rsi + b.execution) / NO_VOLUME_MAX) * 100) : parts.score;
      // High conviction only. With volume: RVOL >= 1.5 and score >= 80. Without volume (index bars): body >= 0.6 and score >= 72.
      const passes = noVolume
        ? body >= PULLBACK_NO_VOL_BODY && score >= PULLBACK_NO_VOL_SCORE_MIN
        : volumeRatio !== null && volumeRatio >= PULLBACK_RVOL_MIN && score >= PULLBACK_SCORE_MIN;
      if (!passes) return;
      lastBar[direction] = i;
      out.push({
        profile: "lab-scalp-2m", date, direction, kind: "TREND_PULLBACK", patternName: "PULLBACK_5M_TREND", signalTime: bar.timestamp,
        entry: bar.close, stop, vwap: vwapOk, orbHigh: null, orbLow: null, reasons,
        score, grade: gradeOf(score), scoreBreakdown: parts.breakdown,
      });
    };

    // LONG: trend up, the pullback touched the reference (VWAP, or EMA21 with no volume) from above and closed back above it, and
    // this bar confirms it. EMA21 is always a touch level too. The 15m EMA20 trend applies to both paths.
    const ref = noVolume ? e21Pull : vwapPull!;
    const longTrend = (noVolume ? e21 > e21Pull && bar.close > e21 : vwap! > vwapRef! && bar.close > vwap!) && htfPasses(htfState, "LONG");
    if (longTrend && rsi >= RSI_LONG[0] && rsi <= RSI_LONG[1] && volumeOk && bar.close > bar.open && bar.close > pull.high &&
        body >= CONFIRM_BODY && pull.close > ref && (pull.low <= ref || pull.low <= e21Pull)) {
      fire("LONG", Math.min(pull.low, e21 - EMA_BUFFER_ATR * atr), confluenceReasons("LONG", rsi, volumeRatio, atr, vwapOk !== null));
    }
    // SHORT: the mirror.
    const shortTrend = (noVolume ? e21 < e21Pull && bar.close < e21 : vwap! < vwapRef! && bar.close < vwap!) && htfPasses(htfState, "SHORT");
    if (shortTrend && rsi >= RSI_SHORT[0] && rsi <= RSI_SHORT[1] && volumeOk && bar.close < bar.open && bar.close < pull.low &&
        body >= CONFIRM_BODY && pull.close < ref && (pull.high >= ref || pull.high >= e21Pull)) {
      fire("SHORT", Math.max(pull.high, e21 + EMA_BUFFER_ATR * atr), confluenceReasons("SHORT", rsi, volumeRatio, atr, vwapOk !== null));
    }
  }
  return out;
}
