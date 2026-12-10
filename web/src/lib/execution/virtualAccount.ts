// Fake-money account summary for the /paper-trading banner. Pure: every figure comes from the paper ledger's own summary and
// trades. Nothing here reads a broker, and nothing here places an order.
import type { PaperPortfolioSummary, PaperTrade } from "../paperTypes.ts";
import { DEFAULT_GUARD, evaluateEntryGuard, type GuardConfig } from "./executionGuard.ts";
import { guardStateFrom } from "./guardState.ts";

export interface VirtualAccount {
  startingCapital: number;
  availableCash: number;   // current capital less premium locked in open positions
  lockedPremium: number;   // net entry price × quantity of open trades, floored at zero per trade (simulated, not exchange margin)
  realizedNet: number;     // realized P&L, net of costs
  unrealizedNet: number;   // open P&L, net of estimated costs
  lockout: {
    lockedOut: boolean;
    dayR: number;          // realised + unrealised R today
    dayRs: number;         // realised + unrealised ₹ today
    headroomR: number;     // R left before the daily lockout (positive = room)
    headroomRs: number;    // ₹ left before the daily lockout (positive = room)
    reasons: string[];
  };
}

const round2 = (n: number) => Math.round(n * 100) / 100;

export function virtualAccount(input: {
  summary: Pick<PaperPortfolioSummary, "startingCapital" | "currentCapital" | "realizedPnL" | "unrealizedPnL">;
  trades: PaperTrade[];
  now: Date;
  guard?: GuardConfig;
}): VirtualAccount {
  const cfg = input.guard ?? DEFAULT_GUARD;
  const open = input.trades.filter((t) => t.status === "OPEN");
  const lockedPremium = round2(open.reduce((sum, t) => sum + Math.max(0, t.entryPrice) * t.quantity, 0));
  const state = guardStateFrom(input.trades, input.now, input.summary.startingCapital);
  const decision = evaluateEntryGuard(state, cfg);
  const dayR = state.realizedR + state.unrealizedR;
  const dayRs = state.realizedRs + state.unrealizedRs;
  return {
    startingCapital: input.summary.startingCapital,
    availableCash: round2(input.summary.currentCapital - lockedPremium),
    lockedPremium,
    realizedNet: round2(input.summary.realizedPnL),
    unrealizedNet: round2(input.summary.unrealizedPnL),
    lockout: {
      lockedOut: decision.lockedOut,
      dayR: round2(dayR),
      dayRs: round2(dayRs),
      headroomR: round2(dayR - cfg.maxDailyLossR),
      headroomRs: round2(cfg.maxDailyLossRs + dayRs),
      reasons: decision.reasons,
    },
  };
}
