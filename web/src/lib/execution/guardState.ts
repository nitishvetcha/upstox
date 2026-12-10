// The entry guard's view of the paper book today: today's realised P&L, open unrealised P&L and open risk, in R and rupees.
import type { PaperTrade } from "../paperTypes.ts";
import { CLOSED_STATUSES } from "../paperReport.ts";
import { istDay } from "../paperMath.ts";
import { getRiskConfig } from "../services/risk/riskConfig.ts";
import type { GuardState } from "./executionGuard.ts";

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
