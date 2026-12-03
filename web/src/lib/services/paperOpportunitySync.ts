import { listPaperOpportunities, updatePaperOpportunity, type PaperStatus } from "./paperOpportunityStore.ts";
import { getPaperTradingEngine } from "./paperStore.ts";
import type { PaperTradeStatus } from "../paperTypes.ts";

const TRADE_TO_OPPORTUNITY: Partial<Record<PaperTradeStatus, PaperStatus>> = {
  TARGET_HIT: "TARGET1_HIT",
  STOPPED_OUT: "STOP_HIT",
  EXPIRED: "EXPIRED",
  CLOSED: "EOD_EXIT",
};

// A CLOSED trade is labelled by how it closed: the 45-minute theta exit and the operator's manual close keep their own
// statuses; an end-of-day square-off (and any other CLOSED close) maps to EOD_EXIT.
export function opportunityStatusForTrade(trade: { status: PaperTradeStatus; exitReason: string | null }): PaperStatus | undefined {
  if (trade.status === "CLOSED" && trade.exitReason === "TIME_EXIT_45M") return "TIME_EXIT_45M";
  if (trade.status === "CLOSED" && trade.exitReason === "MANUAL_CLOSE") return "MANUAL_CLOSE";
  return TRADE_TO_OPPORTUNITY[trade.status];
}

// The linked PaperTrade is the authority for an opportunity's outcome: its status and costed realized R are mirrored
// onto the opportunity, even if the opportunity was already terminal. Idempotent: a synced opportunity is skipped.
export function syncLinkedOpportunities(): number {
  const trades = new Map(getPaperTradingEngine().getTrades().map((t) => [t.id, t]));
  let synced = 0;
  for (const opp of listPaperOpportunities()) {
    if (!opp.openedPaperTradeId) continue;
    const trade = trades.get(opp.openedPaperTradeId);
    const status = trade ? opportunityStatusForTrade(trade) : undefined;
    if (!trade || !status) continue;
    const realizedR = trade.realizedPnL !== null && trade.riskAmount > 0
      ? Math.round((trade.realizedPnL / trade.riskAmount) * 100) / 100
      : null;
    if (opp.status === status && opp.realizedR === realizedR) continue;
    updatePaperOpportunity(opp.id, {
      status,
      closedAt: trade.exitTimestamp ?? new Date().toISOString(),
      exitPrice: trade.exitPrice ?? null,
      realizedR,
    });
    synced++;
  }
  return synced;
}
