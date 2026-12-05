// Long-term model estimate: direction, expected horizon bucket and price levels, from the trend, ATR and structural
// pivots. Pure, no I/O. A model estimate for review, never a forecast, and never a probability of gain. The 0–100
// conviction score is the evaluator's composite, a ranking aid, not a probability.
import type { DailyBar } from "../stockV2/swingV1.ts";

export type Direction = "INCREASE" | "DECREASE" | "SIDEWAYS_HOLD";
export type HorizonBucket = "3–6 months" | "6–12 months" | "12–24 months";

export interface ModelInput {
  bars: DailyBar[];               // oldest first
  ltp: number | null;
  atr: number | null;             // ATR(14)
  sma50: number | null;
  sma200: number | null;
  sma50TwentyAgo: number | null;  // the 50-day average as it stood 20 sessions ago
}

export interface LongTermModel {
  direction: Direction;
  directionLabel: "Increase" | "Decrease" | "Sideways-Hold";
  horizon: { bucket: HorizonBucket; basis: "TREND_VELOCITY" | "ATR_DISTANCE" | "UNAVAILABLE" };
  trendVelocityPct: number | null; // change of the 50-day average over the last 20 sessions, percent
  atrDistance: number | null;     // price distance from the 200-day average, in ATRs (signed)
  levels: { support: number | null; resistance: number | null }; // nearest confirmed structural pivots
  // Null for Sideways-Hold, or when ATR is unavailable. conservative is the nearer level and base the central case.
  targets: { conservative: number; base: number; invalidation: number; expectedMovePct: number } | null;
  basis: string;
}

const SIDEWAYS_PCT = 2;     // a 50-day average that moves less than this over 20 sessions is flat
const FAST_PCT = 6;         // at or above this speed the expected horizon is the shortest bucket
const MEDIUM_PCT = 2;
const FAST_ATR = 4;         // price this many ATRs from the 200-day average: the shortest bucket
const MEDIUM_ATR = 1.5;
const PIVOT_SPAN = 5;       // bars either side that must sit strictly below a pivot high (above a pivot low)
const LOOKBACK = 252;       // one trading year of structure

const r2 = (n: number) => Math.round(n * 100) / 100;
const pct = (now: number, then: number) => ((now / then - 1) * 100);

// Nearest confirmed pivot high above price (resistance) and pivot low below it (support). The last PIVOT_SPAN bars
// cannot be confirmed yet, so they are never pivots.
export function structuralLevels(bars: DailyBar[], ltp: number | null): { support: number | null; resistance: number | null } {
  if (ltp == null || !Number.isFinite(ltp)) return { support: null, resistance: null };
  const recent = bars.slice(-LOOKBACK);
  let support: number | null = null;
  let resistance: number | null = null;
  for (let i = PIVOT_SPAN; i < recent.length - PIVOT_SPAN; i++) {
    const b = recent[i]!;
    let isHigh = true;
    let isLow = true;
    for (let k = i - PIVOT_SPAN; k <= i + PIVOT_SPAN; k++) {
      if (k === i) continue;
      const o = recent[k]!;
      if (o.high >= b.high) isHigh = false;
      if (o.low <= b.low) isLow = false;
    }
    if (isHigh && b.high > ltp && (resistance == null || b.high < resistance)) resistance = b.high;
    if (isLow && b.low < ltp && (support == null || b.low > support)) support = b.low;
  }
  return { support: support == null ? null : r2(support), resistance: resistance == null ? null : r2(resistance) };
}

function directionOf(ltp: number | null, sma50: number | null, sma200: number | null, velocity: number | null): Direction {
  if (ltp == null || sma50 == null || sma200 == null || velocity == null) return "SIDEWAYS_HOLD";
  if (ltp > sma200 && sma50 > sma200 && velocity > SIDEWAYS_PCT) return "INCREASE";
  if (ltp < sma200 && sma50 < sma200 && velocity < -SIDEWAYS_PCT) return "DECREASE";
  return "SIDEWAYS_HOLD";
}

// Trend speed sets the horizon: a fast move is expected to play out sooner. Without a 20-session history the
// distance from the 200-day average stands in for speed.
function horizonOf(velocity: number | null, atrDistance: number | null): LongTermModel["horizon"] {
  if (velocity != null) {
    const speed = Math.abs(velocity);
    const bucket: HorizonBucket = speed >= FAST_PCT ? "3–6 months" : speed >= MEDIUM_PCT ? "6–12 months" : "12–24 months";
    return { bucket, basis: "TREND_VELOCITY" };
  }
  if (atrDistance != null) {
    const d = Math.abs(atrDistance);
    const bucket: HorizonBucket = d >= FAST_ATR ? "3–6 months" : d >= MEDIUM_ATR ? "6–12 months" : "12–24 months";
    return { bucket, basis: "ATR_DISTANCE" };
  }
  return { bucket: "12–24 months", basis: "UNAVAILABLE" };
}

export function buildLongTermModel(input: ModelInput): LongTermModel {
  const { ltp, atr, sma50, sma200, sma50TwentyAgo } = input;
  const velocity = sma50 != null && sma50TwentyAgo != null && sma50TwentyAgo > 0 ? r2(pct(sma50, sma50TwentyAgo)) : null;
  const atrDistance = ltp != null && sma200 != null && atr != null && atr > 0 ? r2((ltp - sma200) / atr) : null;
  const direction = directionOf(ltp, sma50, sma200, velocity);
  const levels = structuralLevels(input.bars, ltp);
  const horizon = horizonOf(velocity, atrDistance);
  const directionLabel = direction === "INCREASE" ? "Increase" : direction === "DECREASE" ? "Decrease" : "Sideways-Hold";

  let targets: LongTermModel["targets"] = null;
  let basis = "Sideways-Hold: no directional target. The confirmed pivots mark the range to watch.";
  if (direction !== "SIDEWAYS_HOLD" && ltp != null && atr != null && atr > 0) {
    if (direction === "INCREASE") {
      const base = ltp + 3 * atr;
      const conservative = levels.resistance != null && levels.resistance <= base ? levels.resistance : ltp + 1.5 * atr;
      const invalidation = levels.support != null && levels.support >= ltp - 3 * atr ? levels.support : ltp - 2 * atr;
      targets = { conservative: r2(conservative), base: r2(base), invalidation: r2(invalidation), expectedMovePct: r2(pct(base, ltp)) };
      basis = "Base is 3 ATR above price. Conservative is confirmed resistance when it sits inside that base, else 1.5 ATR. Invalidation is confirmed support within 3 ATR below price, else 2 ATR below.";
    } else {
      const base = ltp - 3 * atr;
      const conservative = levels.support != null && levels.support >= base ? levels.support : ltp - 1.5 * atr;
      const invalidation = levels.resistance != null && levels.resistance <= ltp + 3 * atr ? levels.resistance : ltp + 2 * atr;
      targets = { conservative: r2(conservative), base: r2(base), invalidation: r2(invalidation), expectedMovePct: r2(pct(base, ltp)) };
      basis = "Base is 3 ATR below price. Conservative is confirmed support when it sits inside that base, else 1.5 ATR. Invalidation is confirmed resistance within 3 ATR above price, else 2 ATR above.";
    }
  }
  return { direction, directionLabel, horizon, trendVelocityPct: velocity, atrDistance, levels, targets, basis };
}
