import {
  getPaperOpportunity,
  isFixture,
  listPaperOpportunities,
  savePaperOpportunity,
  updatePaperOpportunity,
  type PaperOpportunityEvent,
  type PaperStatus,
} from "./paperOpportunityStore.ts";
import { getPaperTradingEngine } from "./paperStore.ts";
import { intradayTimeExit } from "../paperEngine.ts";
import { isMultiDaySwingStrategy } from "./paperOpportunityMonitor.ts";
import type { PaperTradeStatus } from "../paperTypes.ts";

// What each trade status means for its opportunity. Every PaperTradeStatus has an explicit decision: the Record type
// makes the compiler reject a status that has none.
//   WAIT: not closed yet, so the opportunity stays as it is.
//   BY_EXIT_REASON: a closed trade is labelled by how it closed.
type TradeSyncDecision = { to: PaperStatus } | "WAIT" | "BY_EXIT_REASON";
export const TRADE_STATUS_SYNC: Record<PaperTradeStatus, TradeSyncDecision> = {
  PENDING: "WAIT",
  OPEN: "WAIT",
  SETTLEMENT_PENDING: "WAIT", // expired contract awaiting the settlement pipeline: no exit price yet
  TARGET_HIT: { to: "TARGET1_HIT" },
  STOPPED_OUT: { to: "STOP_HIT" },
  EXPIRED: { to: "EXPIRED" },
  CLOSED: "BY_EXIT_REASON",
  SETTLED_VERIFIED: { to: "EXPIRED" }, // settled at the exchange: its realized R is the settled P&L
  SETTLEMENT_UNVERIFIED: { to: "EOD_UNPRICED" }, // settlement could not be verified: no price and no R
  CANCELLED: { to: "INVALIDATED" },
  REJECTED: { to: "INVALIDATED" },
};

// A CLOSED trade is labelled by how it closed: the 45-minute theta exit and the operator's manual close keep their own
// statuses; an end-of-day square-off (and any other CLOSED close) maps to EOD_EXIT.
export function opportunityStatusForTrade(trade: { status: PaperTradeStatus; exitReason: string | null }): PaperStatus | undefined {
  const decision = TRADE_STATUS_SYNC[trade.status];
  if (decision === "WAIT") return undefined;
  if (decision === "BY_EXIT_REASON") {
    // Time exits keep their own label: the 45-minute theta exit and the 25- and 8-minute lab exits.
    if (trade.exitReason === "TIME_EXIT_45M" || trade.exitReason === "TIME_EXIT_25M" || trade.exitReason === "TIME_EXIT_8M" ||
        trade.exitReason === "TIME_EXIT_EXPIRY" || trade.exitReason === "TIME_EXIT_3D" || trade.exitReason === "OVERNIGHT_GAP_EXIT") return trade.exitReason;
    if (trade.exitReason === "MANUAL_CLOSE") return "MANUAL_CLOSE";
    return "EOD_EXIT";
  }
  return decision.to;
}

// The linked PaperTrade is the authority for an opportunity's outcome: its status and costed realized R are mirrored
// onto the opportunity, even if the opportunity was already terminal. Idempotent: a synced opportunity is skipped.
// A trade that names an opportunity (trade.opportunityId) repairs an opportunity whose reverse link was lost.
export function syncLinkedOpportunities(): number {
  const trades = new Map(getPaperTradingEngine().getTrades().map((t) => [t.id, t]));
  const claimedBy = new Map<string, string>();
  for (const trade of trades.values()) if (trade.opportunityId) claimedBy.set(trade.opportunityId, trade.id);
  let synced = 0;
  for (const opp of listPaperOpportunities()) {
    let linkId = opp.openedPaperTradeId ?? null;
    if (!linkId) {
      const claimant = claimedBy.get(opp.id);
      if (!claimant) continue;
      updatePaperOpportunity(opp.id, { openedPaperTradeId: claimant });
      linkId = claimant;
    }
    const trade = trades.get(linkId);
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

// Option opportunities no monitor can close any more. The option monitor prices an opportunity only from a LIVE quote
// on its contract, and checks expiry only after pricing, so an unopened signal whose contract stops quoting stays OPEN
// forever. Past its mandatory deadline it closes UNPRICED: no fill and no realized R are fabricated.
//   - never opened: the NSE 15:15 / MCX 23:15 square-off on its creation day, or on any later day.
//   - linked to a trade missing from the ledger: the deadline of the position (45 minutes, or the square-off).
// knownTradeIds null means the ledger is not authoritative, so linked opportunities are left alone.
export function closeStalePaperOptionOpportunities(now: Date, knownTradeIds: ReadonlySet<string> | null): number {
  let closed = 0;
  for (const listed of listPaperOpportunities()) {
    if (listed.status !== "OPEN" || listed.instrumentType !== "OPTION" || isFixture(listed)) continue;
    if (isMultiDaySwingStrategy(listed.strategyType)) continue;
    const index = listed.underlying.trim().toLowerCase();
    const linkedId = listed.openedPaperTradeId ?? null;
    let reason: string;
    if (linkedId) {
      if (knownTradeIds === null || knownTradeIds.has(linkedId)) continue;
      const deadline = intradayTimeExit({ index, entryTimestamp: listed.openedAt ?? listed.createdAt, expiry: listed.expiry, filterVersion: listed.filterVersion ?? null }, now);
      if (!deadline) continue;
      reason = `linked trade ${linkedId} is missing from the paper ledger; closed unpriced at ${deadline}`;
    } else {
      const exit = intradayTimeExit({ index, entryTimestamp: listed.createdAt, expiry: listed.expiry, filterVersion: listed.filterVersion ?? null }, now);
      if (exit !== "EOD_SQUARE_OFF" && exit !== "EXPIRY_SQUAREOFF") continue;
      reason = "option signal never opened; closed unpriced at session square-off";
    }
    // Re-read the stored record: a link, status or open claim written since the list was loaded must win.
    const fresh = getPaperOpportunity(listed.id);
    if (!fresh || fresh.status !== "OPEN" || fresh.openingClaimedAt || (fresh.openedPaperTradeId ?? null) !== linkedId) continue;
    const timestamp = now.toISOString();
    const event: PaperOpportunityEvent = {
      id: `${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
      opportunityId: fresh.id,
      timestamp,
      fromStatus: "OPEN",
      toStatus: "EOD_UNPRICED",
      price: null,
      underlyingPrice: null,
      reason,
      source: "UNAVAILABLE",
      metadata: { simulated: true },
    };
    savePaperOpportunity({
      ...fresh,
      updatedAt: timestamp,
      status: "EOD_UNPRICED",
      closedAt: timestamp,
      exitPrice: null,
      exitReason: reason,
      realizedPnl: null,
      realizedR: null,
      durationSeconds: Math.round((now.getTime() - new Date(fresh.openedAt).getTime()) / 1000),
      events: [...(fresh.events ?? []), event],
    });
    closed++;
  }
  return closed;
}

// Runs in every paper cycle, after the trade sweep and the trade-to-opportunity sync.
export function reconcileOptionOpportunities(now: Date = new Date()): number {
  const engine = getPaperTradingEngine();
  const trades = engine.getTrades();
  // An unreadable or empty ledger says nothing about whether a linked trade exists, so only the unlinked rule runs then.
  const authoritative = engine.ledgerBlockedReason === null && trades.length > 0;
  return closeStalePaperOptionOpportunities(now, authoritative ? new Set(trades.map((t) => t.id)) : null);
}
