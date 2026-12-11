// The entry guard's view of the paper book today: today's realised P&L, open unrealised P&L and open risk, in R and rupees.
import type { PaperTrade } from "../paperTypes.ts";
import { CLOSED_STATUSES } from "../paperReport.ts";
import { istDay } from "../paperMath.ts";
import { getRiskConfig } from "../services/risk/riskConfig.ts";
import { DEFAULT_GUARD, evaluateEntryGuard, type GuardState } from "./executionGuard.ts";
import { manualRealizedTodayRs, readManualTrades } from "../services/manualTradeLog.ts";

// Today's daily risk from the ledger: whether the lockout has tripped and how many rupees of loss room remain.
// Null when it cannot be read: callers treat null as blocked (fail closed).
//
// `manualRealizedRs` is today's realised real-money P&L from the operator's manual journal. Orders are placed by
// hand in Upstox, so a real loss is invisible to the paper ledger; counting it here is what makes the ₹5,000
// breaker apply to real money. Pass 0 only when the real-money journal genuinely has nothing for today.
export function dailyRisk(trades: PaperTrade[], now: Date, manualRealizedRs = 0): { lockedOut: boolean; headroomRs: number } | null {
  try {
    const state = guardStateFrom(trades, now);
    const withManual: GuardState = { ...state, realizedRs: state.realizedRs + (Number.isFinite(manualRealizedRs) ? manualRealizedRs : 0) };
    const decision = evaluateEntryGuard(withManual);
    const dayRs = withManual.realizedRs + withManual.unrealizedRs;
    return { lockedOut: decision.lockedOut, headroomRs: Math.round(DEFAULT_GUARD.maxDailyLossRs + dayRs) };
  } catch {
    return null;
  }
}

// Today's daily risk including the real-money journal on disk. Server-side only.
export function dailyRiskWithManual(trades: PaperTrade[], now: Date): { lockedOut: boolean; headroomRs: number } | null {
  let manual = 0;
  try {
    manual = manualRealizedTodayRs(readManualTrades(), now);
  } catch {
    return null; // the journal exists but could not be read: fail closed rather than under-count a real loss
  }
  return dailyRisk(trades, now, manual);
}

export function guardStateFrom(trades: PaperTrade[], now: Date, capitalRs = getRiskConfig().accountCapital): GuardState {
  const today = istDay(now);
  const s: GuardState = { realizedR: 0, unrealizedR: 0, realizedRs: 0, unrealizedRs: 0, openPositions: 0, openRiskRs: 0, capitalRs };
  for (const t of trades) {
    const risk = t.riskAmount > 0 ? t.riskAmount : 0;
    if ((CLOSED_STATUSES as readonly string[]).includes(t.status)) {
      if (t.exitTimestamp && istDay(t.exitTimestamp) === today && typeof t.realizedPnL === "number") {
        s.realizedRs += t.realizedPnL;
        if (risk > 0) s.realizedR += t.realizedPnL / risk;
      }
    } else if (t.status === "OPEN") {
      s.openPositions++;
      s.openRiskRs += risk;
      if (typeof t.unrealizedPnL === "number") {
        s.unrealizedRs += t.unrealizedPnL;
        if (risk > 0) s.unrealizedR += t.unrealizedPnL / risk;
      }
    }
  }
  return s;
}
