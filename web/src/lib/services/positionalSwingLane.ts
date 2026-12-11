// Positional-Momentum-V1 (30 Days): its own lane, kept separate from the retired Swing-V1 3-5 day lane so a
// 30 calendar day hold is never mixed with the old short-swing record.
//
// The lane is VALIDATING by default. Its best In-Sample 2022-2024 configuration (20-session rebalance, no price
// stop, >=₹50cr turnover, entries gated on NIFTY 50 above BOTH its 200-DMA and its 50-DMA) returned 19.7% CAGR
// against a 20.3% drawdown, so 0.97 CAGR per unit of drawdown against NIFTY 50 buy-and-hold's 0.64. That clears
// the bar In-Sample, but no out-of-sample read has been taken, so it stays paper only until the operator
// promotes it with POSITIONAL_SWING_ACTIVE=1.
import { QVM_DIGEST_MIN } from "./qvmScore.ts";
import type { ScreenerRow } from "./marketScreener.ts";

export const POSITIONAL_LANE_NAME = "Positional-Momentum-V1 (30 Days)";
export const POSITIONAL_LANE_SHORT = "Positional Swing (30 Days)";
export const RETIRED_SWING_LANE = "Swing-V1 (3–5 day, retired)";
export const POSITIONAL_MAX_PICKS = 5;
export const REGIME_SMA = 200;
export const REGIME_FAST_SMA = 50; // Variant B: the faster trend gate that won In-Sample

export type LaneStatus = "VALIDATING" | "ACTIVE";
export type SwingRegime = "ACTIVE" | "CASH_PROTECTION" | "UNKNOWN";

export const LANE_STATUS_BADGE: Record<LaneStatus, string> = {
  VALIDATING: "⚪ VALIDATING — PAPER ONLY",
  ACTIVE: "🟢 ACTIVE · 30 DAY SWING",
};

export const TELEGRAM_HEADER: Record<LaneStatus, string> = {
  VALIDATING: "⚪ POSITIONAL SWING · VALIDATING (30 DAYS)",
  ACTIVE: "🟢 POSITIONAL SWING · BUY (30 DAYS)",
};

export const REGIME_LABEL: Record<SwingRegime, string> = {
  ACTIVE: "NIFTY 50 above its 200-DMA and its 50-DMA — new positional longs allowed",
  CASH_PROTECTION: "NIFTY 50 below its 200-DMA or its 50-DMA — cash protection, no new positional longs",
  UNKNOWN: "NIFTY 50 regime unknown — fail closed, no new positional longs",
};

/** The lane is paper-only unless the operator has explicitly promoted it. Anything but "1" stays VALIDATING. */
export function laneStatus(flag = process.env.POSITIONAL_SWING_ACTIVE): LaneStatus {
  return flag?.trim() === "1" ? "ACTIVE" : "VALIDATING";
}

/**
 * NIFTY 50 close against BOTH its 200-day and its 50-day simple moving average, which is the Variant B gate that
 * won In-Sample. Short or missing history is UNKNOWN, not ACTIVE.
 */
export function swingRegime(niftyCloses: readonly number[]): SwingRegime {
  if (niftyCloses.length < REGIME_SMA) return "UNKNOWN";
  const window = niftyCloses.slice(-REGIME_SMA);
  if (window.some((c) => !(c > 0))) return "UNKNOWN";
  const sma = window.reduce((a, b) => a + b, 0) / REGIME_SMA;
  const fast = window.slice(-REGIME_FAST_SMA);
  const sma50 = fast.reduce((a, b) => a + b, 0) / REGIME_FAST_SMA;
  const last = niftyCloses[niftyCloses.length - 1]!;
  if (!(last > 0)) return "UNKNOWN";
  return last > sma && last > sma50 ? "ACTIVE" : "CASH_PROTECTION";
}

export interface PositionalPick {
  symbol: string;
  score: number;
  entryLow: number;
  entryHigh: number;
  exitRule: string;
  rationale: string;
}

/**
 * The lane's picks: BUY rows scoring at or above the digest floor, with a 30-day plan attached.
 * In CASH_PROTECTION or UNKNOWN the lane opens nothing, so the list is empty whatever the screen says.
 */
export function positionalPicks(rows: readonly ScreenerRow[], regime: SwingRegime, max = POSITIONAL_MAX_PICKS): PositionalPick[] {
  if (regime !== "ACTIVE") return [];
  return rows
    .filter((r) => r.qvm.badge === "BUY" && r.qvm.score !== null && r.qvm.score >= QVM_DIGEST_MIN && r.qvm.swing)
    .slice(0, max)
    .map((r) => ({
      symbol: r.symbol,
      score: r.qvm.score!,
      entryLow: r.qvm.swing!.entryLow,
      entryHigh: r.qvm.swing!.entryHigh,
      exitRule: r.qvm.swing!.exitRule,
      rationale: r.qvm.rationale,
    }));
}

export interface PositionalSnapshot {
  generatedAt: string;
  tradingDay: string;
  regime: SwingRegime;
  status: LaneStatus;
  picks: PositionalPick[];
  scanned: number;
  universe: number;
}
