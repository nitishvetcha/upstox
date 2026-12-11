// Positional-Momentum-V1 (15-30 Days): its own lane, kept separate from the retired Swing-V1 3-5 day lane so a
// 15-30 calendar day hold is never mixed with the old short-swing record.
//
// The lane is VALIDATING by default. Its In-Sample test beat NIFTY 50 on CAGR (19.9% against 10.5%) but not per
// unit of drawdown (0.59 against 0.64), and no out-of-sample read has been taken, so it is paper only until the
// operator promotes it with POSITIONAL_SWING_ACTIVE=1.
import { QVM_DIGEST_MIN } from "./qvmScore.ts";
import type { ScreenerRow } from "./marketScreener.ts";

export const POSITIONAL_LANE_NAME = "Positional-Momentum-V1 (15–30 Days)";
export const POSITIONAL_LANE_SHORT = "Positional Swing (15–30 Days)";
export const RETIRED_SWING_LANE = "Swing-V1 (3–5 day, retired)";
export const POSITIONAL_MAX_PICKS = 5;
export const REGIME_SMA = 200;

export type LaneStatus = "VALIDATING" | "ACTIVE";
export type SwingRegime = "ACTIVE" | "CASH_PROTECTION" | "UNKNOWN";

export const LANE_STATUS_BADGE: Record<LaneStatus, string> = {
  VALIDATING: "⚪ VALIDATING — PAPER ONLY",
  ACTIVE: "🟢 ACTIVE · 15–30 DAY SWING",
};

export const TELEGRAM_HEADER: Record<LaneStatus, string> = {
  VALIDATING: "⚪ POSITIONAL SWING · VALIDATING (15–30 DAYS)",
  ACTIVE: "🟢 POSITIONAL SWING · BUY (15–30 DAYS)",
};

export const REGIME_LABEL: Record<SwingRegime, string> = {
  ACTIVE: "NIFTY 50 above its 200-DMA — new positional longs allowed",
  CASH_PROTECTION: "NIFTY 50 below its 200-DMA — cash protection, no new positional longs",
  UNKNOWN: "NIFTY 50 regime unknown — fail closed, no new positional longs",
};

/** The lane is paper-only unless the operator has explicitly promoted it. Anything but "1" stays VALIDATING. */
export function laneStatus(flag = process.env.POSITIONAL_SWING_ACTIVE): LaneStatus {
  return flag?.trim() === "1" ? "ACTIVE" : "VALIDATING";
}

/** NIFTY 50 close against its 200-day simple moving average. Short or missing history is UNKNOWN, not ACTIVE. */
export function swingRegime(niftyCloses: readonly number[]): SwingRegime {
  if (niftyCloses.length < REGIME_SMA) return "UNKNOWN";
  const window = niftyCloses.slice(-REGIME_SMA);
  if (window.some((c) => !(c > 0))) return "UNKNOWN";
  const sma = window.reduce((a, b) => a + b, 0) / REGIME_SMA;
  const last = niftyCloses[niftyCloses.length - 1]!;
  if (!(last > 0)) return "UNKNOWN";
  return last > sma ? "ACTIVE" : "CASH_PROTECTION";
}

export interface PositionalPick {
  symbol: string;
  score: number;
  entryLow: number;
  entryHigh: number;
  stop: number;
  target: number;
  netReturnPct: number;
  rationale: string;
}

/**
 * The lane's picks: BUY rows scoring at or above the digest floor, with a 15-30 day plan attached.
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
      stop: r.qvm.swing!.stop,
      target: r.qvm.swing!.target,
      netReturnPct: r.qvm.swing!.netReturnPct,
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
