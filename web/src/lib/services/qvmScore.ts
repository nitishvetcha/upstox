// Institutional QVM score: Quality + Value + volatility-adjusted Momentum, as one deterministic 0-100 number.
// Pure. Every sub-score is a fixed transform of this stock's own numbers, so a stock's score never moves because a
// peer's did. Missing inputs fail closed: no momentum means no score at all, and a partial score can never be green.
//
// Momentum follows the NSE Nifty 200 Momentum 30 construction: 6-month plus 12-month return divided by annualised
// daily volatility, skipping the most recent 5 sessions to avoid short-term reversal.
//
// RESEARCH ONLY. The Positional-Momentum-V1 In-Sample test of this ranking was refuted (net PF below 1.0 against a
// NIFTY 50 benchmark of +10.5% CAGR), so these cards are research output and never an automated trading signal.
import { roundTripDeliveryCharges } from "../stockV2/risk.ts";

export const MOM_SKIP_SESSIONS = 5;
export const MOM_6M_SESSIONS = 126;
export const MOM_12M_SESSIONS = 252;
export const VOL_LOOKBACK_SESSIONS = 126;
export const PLEDGE_LIMIT_PCT = 15;
export const QVM_BUY_MIN = 70; // badge threshold
export const QVM_DIGEST_MIN = 75; // the 15:40 digest is stricter than the badge
export const QVM_AVOID_MAX = 40;
export const SWING_STOP_ATR = 2.5; // the calibrated 15-30 day positional stop
export const SWING_TARGET_R = 1.5;
export const MAX_DAILY_JUMP = 0.35; // a bigger one-day move reads as an unadjusted corporate action

export type QvmBadge = "BUY" | "HOLD" | "AVOID";

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
// Maps a raw value onto 0-100, where `at0` scores 0 and `at100` scores 100. Works in either direction.
const scale = (x: number, at0: number, at100: number) => clamp(((x - at0) / (at100 - at0)) * 100, 0, 100);

// (6-month return + 12-month return) / annualised daily volatility, skipping the last 5 sessions.
// Returns null when history is short, a price is missing, or an unadjusted corporate action is detected.
export function volAdjustedMomentum(closes: readonly number[]): number | null {
  const end = closes.length - 1 - MOM_SKIP_SESSIONS;
  if (end - MOM_12M_SESSIONS < 0) return null;
  const cEnd = closes[end], c6 = closes[end - MOM_6M_SESSIONS], c12 = closes[end - MOM_12M_SESSIONS];
  if (!(cEnd! > 0) || !(c6! > 0) || !(c12! > 0)) return null;

  let sum = 0, sum2 = 0, n = 0;
  for (let j = end - VOL_LOOKBACK_SESSIONS + 1; j <= end; j++) {
    const a = closes[j - 1], b = closes[j];
    if (!(a! > 0) || !(b! > 0)) return null;
    if (Math.abs(b! / a! - 1) > MAX_DAILY_JUMP) return null; // unadjusted split or bonus: refuse to score it
    const r = Math.log(b! / a!);
    sum += r; sum2 += r * r; n++;
  }
  if (n < VOL_LOOKBACK_SESSIONS) return null;
  const mean = sum / n;
  const annVol = Math.sqrt(Math.max(0, sum2 / n - mean * mean)) * Math.sqrt(252);
  if (!(annVol > 0.01)) return null; // a flat series is stale data, not a low-risk winner
  return (cEnd! / c6! - 1 + (cEnd! / c12! - 1)) / annVol;
}

export interface QvmInput {
  closes: readonly number[]; // oldest first
  ltp: number | null;
  ema200: number | null;
  atr: number | null; // ATR(14) in rupees
  pe: number | null;
  sectorPe: number | null;
  pb: number | null;
  sectorPb: number | null;
  roePct: number | null;
  debtToEquity: number | null;
  pledgePct: number | null;
}

export interface SwingPlan {
  horizonLabel: string;
  entryLow: number;
  entryHigh: number;
  stop: number;
  target: number;
  grossReturnPct: number;
  netReturnPct: number; // after 2026 delivery charges on a one-lakh position
}

export interface QvmResult {
  score: number | null; // 0-100, null when momentum cannot be computed
  momentum: number | null; // the raw volatility-adjusted figure
  parts: { momentum: number | null; value: number | null; quality: number | null };
  badge: QvmBadge;
  rationale: string;
  swing: SwingPlan | null;
}

// Weights sum to 1. Momentum carries the most weight: it is the only component with a published index methodology.
const W_MOM = 0.4, W_VAL = 0.3, W_QUAL = 0.3;

function valueScore(i: QvmInput): number | null {
  const parts: number[] = [];
  // A ratio of 0.6x the sector median scores 100; 1.6x scores 0.
  if (i.pe !== null && i.sectorPe !== null && i.sectorPe > 0 && i.pe > 0) parts.push(scale(i.pe / i.sectorPe, 1.6, 0.6));
  if (i.pb !== null && i.sectorPb !== null && i.sectorPb > 0 && i.pb > 0) parts.push(scale(i.pb / i.sectorPb, 1.6, 0.6));
  return parts.length ? parts.reduce((a, b) => a + b, 0) / parts.length : null;
}

function qualityScore(i: QvmInput): number | null {
  const parts: number[] = [];
  if (i.roePct !== null) parts.push(scale(i.roePct, 5, 20));
  if (i.debtToEquity !== null) parts.push(scale(i.debtToEquity, 1.5, 0.3));
  if (i.pledgePct !== null) parts.push(scale(i.pledgePct, PLEDGE_LIMIT_PCT, 2));
  if (i.ltp !== null && i.ema200 !== null) parts.push(i.ltp > i.ema200 ? 100 : 0);
  return parts.length ? parts.reduce((a, b) => a + b, 0) / parts.length : null;
}

// The 15-30 calendar day positional plan. Geometry only: the stop is the calibrated 2.5x ATR and the target is 1.5R
// from it. The In-Sample test of this model was refuted, so the target is a level, not an expected outcome.
export function swingPlan(ltp: number, atr: number): SwingPlan {
  const stopDist = SWING_STOP_ATR * atr;
  const stop = ltp - stopDist;
  const target = ltp + SWING_TARGET_R * stopDist;
  const qty = Math.max(1, Math.floor(100_000 / ltp));
  const entryFill = ltp;
  const gross = (target - entryFill) * qty;
  const charges = roundTripDeliveryCharges("LONG", entryFill, target, qty).total;
  const invested = entryFill * qty;
  return {
    horizonLabel: "Horizon: 15–30 Days (Positional Swing)",
    entryLow: ltp - 0.25 * atr,
    entryHigh: ltp + 0.25 * atr,
    stop,
    target,
    grossReturnPct: (gross / invested) * 100,
    netReturnPct: ((gross - charges) / invested) * 100,
  };
}

export function qvmScore(i: QvmInput): QvmResult {
  const momentum = volAdjustedMomentum(i.closes);
  // A raw figure of -2 scores 0 and +4 scores 100: the observed NSE range over a full cycle.
  const momPart = momentum === null ? null : scale(momentum, -2, 4);
  const valPart = valueScore(i);
  const qualPart = qualityScore(i);
  const parts = { momentum: momPart, value: valPart, quality: qualPart };

  if (momPart === null) {
    return {
      score: null, momentum, parts, badge: "HOLD",
      rationale: "No score: fewer than 257 clean daily closes, or an unadjusted corporate action in the lookback.",
      swing: null,
    };
  }

  // Missing value or quality data is scored as the neutral 50, and the badge below can never go green on it.
  const score = Math.round(momPart * W_MOM + (valPart ?? 50) * W_VAL + (qualPart ?? 50) * W_QUAL);
  const pledgeHigh = i.pledgePct !== null && i.pledgePct > PLEDGE_LIMIT_PCT;
  const aboveTrend = i.ltp !== null && i.ema200 !== null ? i.ltp > i.ema200 : null;
  const elevated = (i.pe !== null && i.sectorPe !== null && i.pe > i.sectorPe) || (i.pb !== null && i.sectorPb !== null && i.pb > i.sectorPb);
  const complete = valPart !== null && qualPart !== null && aboveTrend !== null;

  let badge: QvmBadge;
  if (pledgeHigh || score < QVM_AVOID_MAX || (aboveTrend === false && elevated)) badge = "AVOID";
  else if (score >= QVM_BUY_MIN && aboveTrend === true && complete) badge = "BUY";
  else badge = "HOLD";

  const bits: string[] = [`QVM ${score}/100`, `vol-adj momentum ${(momentum ?? 0).toFixed(2)}`];
  bits.push(valPart === null ? "valuation n/a" : elevated ? "valuation above sector" : "valuation at or below sector");
  bits.push(qualPart === null ? "quality n/a" : `quality ${Math.round(qualPart)}/100`);
  if (pledgeHigh) bits.push(`pledge ${i.pledgePct}% above ${PLEDGE_LIMIT_PCT}%`);
  bits.push(aboveTrend === null ? "trend n/a" : aboveTrend ? "above EMA200" : "below EMA200");
  if (!complete) bits.push("incomplete data, capped at HOLD");

  return {
    score, momentum, parts, badge,
    rationale: bits.join(" · "),
    swing: badge === "BUY" && i.ltp !== null && i.atr !== null && i.atr > 0 ? swingPlan(i.ltp, i.atr) : null,
  };
}

export const QVM_BADGE_LABEL: Record<QvmBadge, string> = {
  BUY: "🟢 BUY / ACCUMULATE",
  HOLD: "🟡 HOLD / WATCH",
  AVOID: "🔴 AVOID / EXIT",
};
