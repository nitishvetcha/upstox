// Options runner lab: an afternoon trend continuation, held overnight into expiry. Pure rules. The paper engine applies the
// exit (intradayTimeExit and the runner stop in runnerStop); the collector applies the expiry-day entry cutoff.
import type { Candle } from "../types.ts";
import { r2 } from "../paperMath.ts";
import { averageVolume, bodyShare, boundStop, confluenceReasons, istDate, istMinute, runningVwap, sessionIndicators } from "./bars.ts";
import { executionPoints, finishScore, opposingWickShare, scoreSetup, type SetupInput } from "./scoring.ts";
import type { LabRules, LabSignal, RunnerRules } from "./profiles.ts";
import { isTradingDay, istMinutes, istToday } from "../time.ts";

const VOLUME_FLOOR = 1.2;      // the afternoon breakout needs at least 1.2x the average volume, when volume is present
const VOLUME_LOOKBACK = 20;
const CAP_ATR = 2.5;           // the structural stop never sits further than this many ATR from the entry
const MIN_RANGE_BARS = 3;      // the afternoon consolidation needs this many bars before it counts as a range
const LONG_RSI: [number, number] = [55, 74];
const SHORT_RSI: [number, number] = [26, 45];
const STRONG_CLOSE_SHARE = 0.75; // LONG closes in the top 25% of the day's range so far; SHORT in the bottom 25%

// The runner's three-stage premium stop, in R multiples of the initial stop (30% = 1R). Null: the initial stop applies.
//   +1R   (+30%):  stop to entry
//   +2.5R (+75%):  stop to entry x 1.35 or 22% below the peak mark, whichever is higher
//   +5R   (+150%): stop to entry x 2.0 or 15% below the peak mark, whichever is higher; no upper target
export function runnerStop(entry: number, peak: number, rules: LabRules): number | null {
  const u = rules.runner;
  if (!u) return null;
  if (peak >= entry * (1 + u.stage3ArmR * rules.stopPct)) {
    return Math.max(r2(entry * (1 + u.stage3FloorPct)), r2(peak * (1 - u.stage3TrailPct)));
  }
  if (peak >= entry * (1 + u.stage2ArmR * rules.stopPct)) {
    return Math.max(r2(entry * (1 + u.stage2LockPct)), r2(peak * (1 - u.stage2TrailPct)));
  }
  if (peak >= entry * (1 + u.breakevenR * rules.stopPct)) return entry;
  return null;
}

// The runner's overnight exit, or null while it may still be held. Expiry day closes at the cutoff (15:00 IST); otherwise
// the trade closes at 15:15 IST on the Nth trading day after its entry day.
export function runnerTimeExit(entry: Date, expiry: string | null, now: Date, rules: RunnerRules): "TIME_EXIT_EXPIRY" | "TIME_EXIT_3D" | null {
  const today = istToday(now);
  const minute = istMinutes(now).minutes;
  if (expiry && today === expiry && minute >= rules.expiryCutoffMinute) return "TIME_EXIT_EXPIRY";
  if (expiry && today > expiry) return null; // past expiry: settlement owns the trade
  if (tradingDaysAfter(istToday(entry), today) >= rules.maxTradingDays && minute >= RUNNER_DAY_CLOSE_MIN) return "TIME_EXIT_3D";
  return null;
}

const RUNNER_DAY_CLOSE_MIN = 15 * 60 + 15;

// Trading days strictly after `fromDay`, up to and including `toDay` (both IST YYYY-MM-DD).
function tradingDaysAfter(fromDay: string, toDay: string): number {
  let count = 0;
  for (let day = nextDay(fromDay); day <= toDay; day = nextDay(day)) if (isTradingDay(day)) count++;
  return count;
}

function nextDay(ymd: string): string {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

// Afternoon continuation: price closes beyond the 13:30-onward consolidation range, on the trend side of VWAP and the
// 9/21 EMAs, with RSI in the momentum band and enough volume. One signal per direction per session.
export function scanAfternoonRunner(session: Candle[], rules: LabRules): LabSignal[] {
  const u = rules.runner;
  if (!u || session.length === 0) return [];
  const date = istDate(session[0]!.timestamp);
  const ind = sessionIndicators(session);
  const fired = { LONG: false, SHORT: false };
  const out: LabSignal[] = [];

  for (let i = 1; i < session.length; i++) {
    const bar = session[i]!;
    const minute = istMinute(bar.timestamp);
    if (minute < u.entryFromMinute || minute >= u.entryToMinute) continue;
    // The consolidation is every afternoon bar before this one.
    const range = session.slice(0, i).filter((c) => istMinute(c.timestamp) >= u.entryFromMinute);
    if (range.length < MIN_RANGE_BARS) continue;
    const high = Math.max(...range.map((c) => c.high));
    const low = Math.min(...range.map((c) => c.low));
    const e9 = ind.ema9[i] ?? null;
    const e21 = ind.ema21[i] ?? null;
    const rsi = ind.rsi[i] ?? null;
    const atr = ind.atr[i] ?? null;
    if (e9 === null || e21 === null || rsi === null || atr === null || !(atr > 0)) continue;

    const vwap = runningVwap(session, i);
    const avg = averageVolume(session, i, VOLUME_LOOKBACK, 1);
    const volumeRatio = bar.volume !== null && avg ? bar.volume / avg : null;
    const volumeOk = volumeRatio === null || volumeRatio >= VOLUME_FLOOR;
    const body = bodyShare(bar);

    const fire = (direction: "LONG" | "SHORT", structural: number, distanceAtr: number) => {
      const stop = boundStop(direction, structural, bar.close, atr, CAP_ATR);
      const risk = direction === "LONG" ? bar.close - stop : stop - bar.close;
      if (!(risk > 0)) return;
      const setup: SetupInput = {
        timeframe: "5m", direction, hasVwap: vwap !== null, volumeRatio, volumeFloor: VOLUME_FLOOR, body,
        opposingWick: opposingWickShare(bar, direction), distanceAtr, rsi,
      };
      const scored = finishScore(scoreSetup(setup), executionPoints({ timeframe: "5m", minute, spreadPct: undefined, eventRisk: null }));
      fired[direction] = true;
      out.push({
        profile: "lab-options-runner", date, direction, kind: "AFTERNOON_BREAK", patternName: "AFTERNOON_TREND_5M",
        signalTime: bar.timestamp, entry: bar.close, stop, vwap, orbHigh: null, orbLow: null,
        reasons: confluenceReasons(direction, rsi, volumeRatio, atr, vwap !== null),
        score: scored.score, grade: scored.grade, scoreBreakdown: scored.breakdown,
      });
    };

    // Strong close: the bar closes in the top (LONG) or bottom (SHORT) quarter of the day's range so far, so an overnight hold
    // needs a close into the move, not a fade.
    const dayBars = session.slice(0, i + 1);
    const dayHigh = Math.max(...dayBars.map((c) => c.high));
    const dayLow = Math.min(...dayBars.map((c) => c.low));
    const dayRange = dayHigh - dayLow;
    const closeShare = dayRange > 0 ? (bar.close - dayLow) / dayRange : null;

    const longTrend = e9 > e21 && (vwap === null || bar.close > vwap);
    if (!fired.LONG && longTrend && rsi >= LONG_RSI[0] && rsi <= LONG_RSI[1] && volumeOk && bar.close > high &&
        closeShare !== null && closeShare >= STRONG_CLOSE_SHARE) {
      fire("LONG", low, (bar.close - high) / atr);
    }
    const shortTrend = e9 < e21 && (vwap === null || bar.close < vwap);
    if (!fired.SHORT && shortTrend && rsi >= SHORT_RSI[0] && rsi <= SHORT_RSI[1] && volumeOk && bar.close < low &&
        closeShare !== null && closeShare <= 1 - STRONG_CLOSE_SHARE) {
      fire("SHORT", high, (low - bar.close) / atr);
    }
  }
  return out;
}
