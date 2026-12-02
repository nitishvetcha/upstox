import { listPaperOpportunities, updatePaperOpportunity, type PaperStatus } from "./paperOpportunityStore.ts";
import { getPaperTradingEngine } from "./paperStore.ts";
import type { PaperTradeStatus } from "../paperTypes.ts";

const TRADE_TO_OPPORTUNITY: Partial<Record<PaperTradeStatus, PaperStatus>> = {
  TARGET_HIT: "TARGET1_HIT",
  STOPPED_OUT: "STOP_HIT",
  EXPIRED: "EXPIRED",
  CLOSED: "EOD_EXIT",
};

// The linked PaperTrade is the authority for an opportunity's outcome: its status and costed realized R are mirrored
// onto the opportunity, even if the opportunity was already terminal. Idempotent: a synced opportunity is skipped.
export function syncLinkedOpportunities(): number {
  const trades = new Map(getPaperTradingEngine().getTrades().map((t) => [t.id, t]));
  let synced = 0;
  for (const opp of listPaperOpportunities()) {
    if (!opp.openedPaperTradeId) continue;
    const trade = trades.get(opp.openedPaperTradeId);
    const status = trade ? TRADE_TO_OPPORTUNITY[trade.status] : undefined;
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
