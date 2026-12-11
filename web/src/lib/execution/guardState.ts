// The entry guard's view of the paper book today: today's realised P&L, open unrealised P&L and open risk, in R and rupees.
import type { PaperTrade } from "../paperTypes.ts";
import { CLOSED_STATUSES } from "../paperReport.ts";
import { istDay } from "../paperMath.ts";
import { getRiskConfig } from "../services/risk/riskConfig.ts";
import { DEFAULT_GUARD, evaluateEntryGuard, type GuardState } from "./executionGuard.ts";

// Today's daily risk from the ledger: whether the lockout has tripped and how many rupees of loss room remain.
// Null when it cannot be read: callers treat null as blocked (fail closed).
export function dailyRisk(trades: PaperTrade[], now: Date): { lockedOut: boolean; headroomRs: number } | null {
  try {
    const state = guardStateFrom(trades, now);
    const decision = evaluateEntryGuard(state);
    const dayRs = state.realizedRs + state.unrealizedRs;
    return { lockedOut: decision.lockedOut, headroomRs: Math.round(DEFAULT_GUARD.maxDailyLossRs + dayRs) };
  } catch {
    return null;
  }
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
