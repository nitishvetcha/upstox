// The one definition of which paper records count as readiness evidence. /readiness, the daily heartbeat and the
// daily summary all classify through this module, so one record cannot be counted differently in two places.
//
// Ledger first: every trade whose entry falls in the window is classified, and the signal it was opened from is looked up
// without a window, so a signal created before the window cannot hide an in-window trade. Signals in the window that no
// windowed trade accounts for are classified on their own. Each record gets exactly one outcome.
import type { PaperOpportunity } from "./paperOpportunityStore.ts";
import type { PaperTrade } from "../paperTypes.ts";
import { TERMINAL_STATES } from "./paperStatus.ts";

export type ReadinessStrategy =
  | "EQUITY_STOCKS" | "NIFTY_OPTIONS" | "BANKNIFTY_OPTIONS" | "OTHER_INDEX_OPTIONS"
  | "MCX_CRUDEOIL" | "MCX_NATURALGAS" | "MCX_GOLDM" | "MCX_SILVERM";
export const READINESS_STRATEGIES: ReadinessStrategy[] = [
  "EQUITY_STOCKS", "NIFTY_OPTIONS", "BANKNIFTY_OPTIONS", "OTHER_INDEX_OPTIONS",
  "MCX_CRUDEOIL", "MCX_NATURALGAS", "MCX_GOLDM", "MCX_SILVERM",
];

// Why a record is not costed evidence. Each non-costed record has exactly one reason.
//   signal_not_opened  an unopened candidate signal that closed with a price: expected, not a defect
//   trade_missing      an opportunity linked to a trade the ledger does not hold: a linkage defect
//   orphan_trade       a closed UPSTOX_LIVE trade that names an opportunity which does not link back: a linkage defect
//   non_live           not collector evidence (manual entries name no opportunity; mock or manual-UI data): never blocks
//   stale_exit_mark    an exit priced at the last known mark (LTP_FALLBACK), not a verified quote
//   invalidated        a trade cancelled or rejected before it opened
export const EXCLUSION_REASONS = [
  "non_live", "still_open", "unpriced", "signal_not_opened", "trade_missing", "orphan_trade",
  "stale_exit_mark", "missing_costs", "invalidated",
] as const;
export type ExclusionReason = (typeof EXCLUSION_REASONS)[number];

// Records the evidence cannot trace. A healthy ledger has none, so any of them blocks the verdict.
export const LINKAGE_ERRORS: readonly ExclusionReason[] = ["trade_missing", "orphan_trade"];

export type PopulationOutcome =
  | { kind: "COSTED"; realizedR: number; closedAt: string }
  | { kind: "EXCLUDED"; reason: ExclusionReason };

export interface PopulationRecord {
  strategy: ReadinessStrategy;
  setup: string;
  regime: string | null;
  opportunity: PaperOpportunity | null;
  trade: PaperTrade | null;
  outcome: PopulationOutcome;
}

// Half-open window [from, to) in ISO time. A missing bound is open.
export interface PopulationWindow {
  from?: string | null;
  to?: string | null;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

function isLiveOpportunity(opp: PaperOpportunity): boolean {
  return opp.provenance === "LIVE_COLLECTOR" && opp.source === "LIVE";
}

function categoryOfUnderlying(isStock: boolean, underlying: string): ReadinessStrategy {
  if (isStock) return "EQUITY_STOCKS";
  const u = String(underlying ?? "").trim().toUpperCase();
  if (u === "CRUDEOIL") return "MCX_CRUDEOIL";
  if (u === "NATURALGAS") return "MCX_NATURALGAS";
  if (u === "GOLDM") return "MCX_GOLDM";
  if (u === "SILVERM") return "MCX_SILVERM";
  if (u === "NIFTY") return "NIFTY_OPTIONS";
  if (u === "BANKNIFTY") return "BANKNIFTY_OPTIONS";
  return "OTHER_INDEX_OPTIONS";
}

export function categoryOfOpportunity(opp: Pick<PaperOpportunity, "instrumentType" | "underlying">): ReadinessStrategy {
  return categoryOfUnderlying(opp.instrumentType === "STOCK", opp.underlying);
}

export function categoryOfTrade(trade: Pick<PaperTrade, "instrumentType" | "strategy" | "index">): ReadinessStrategy {
  return categoryOfUnderlying(trade.instrumentType === "STOCK" || trade.strategy === "Swing-V1 Mode B", String(trade.index));
}

// The time a trade belongs to for windowing: its entry (exec-v1 is keyed on this), falling back to its signal time.
export function tradeWindowTime(trade: PaperTrade): string {
  return trade.entryTimestamp ?? trade.signalTimestamp ?? trade.createdAt;
}

export function inWindow(timestamp: string | null | undefined, window: PopulationWindow): boolean {
  if (typeof timestamp !== "string") return false;
  const t = Date.parse(timestamp);
  if (!Number.isFinite(t)) return false;
  if (window.from != null && t < Date.parse(window.from)) return false;
  if (window.to != null && t >= Date.parse(window.to)) return false;
  return true;
}

// The IST calendar day as a UTC window. IST has no daylight saving, so the offset is fixed. Null for an invalid date.
export function istDayWindow(ymd: string): { from: string; to: string } | null {
  const from = new Date(`${ymd}T00:00:00+05:30`);
  if (!Number.isFinite(from.getTime())) return null;
  return { from: from.toISOString(), to: new Date(from.getTime() + 86_400_000).toISOString() };
}

function excluded(reason: ExclusionReason): PopulationOutcome {
  return { kind: "EXCLUDED", reason };
}

// A trade's outcome. The trade is the authority: its status and costs decide, not the mirrored opportunity status.
// `linkedMarksCount` (Strategy Lab only): a trade linked to its signal that closed with a valid exit price and realized
// P&L is costed even when its exit was priced at the last known mark. An unlinked trade keeps the stale_exit_mark rule.
function tradeOutcome(trade: PaperTrade, opp: PaperOpportunity | null, linkedMarksCount = false): PopulationOutcome {
  if (opp && !isLiveOpportunity(opp)) return excluded("non_live");
  const linked = opp !== null && (opp.openedPaperTradeId === trade.id || trade.opportunityId === opp.id);
  const countMark = linkedMarksCount && linked;
  if (trade.status === "PENDING" || trade.status === "OPEN" || trade.status === "SETTLEMENT_PENDING") return excluded("still_open");
  if (trade.status === "CANCELLED" || trade.status === "REJECTED") return excluded("invalidated");
  if (trade.status === "SETTLEMENT_UNVERIFIED") return excluded("unpriced");
  // Closed: CLOSED, TARGET_HIT, STOPPED_OUT, EXPIRED, SETTLED_VERIFIED.
  // No signal resolves to it. A manual entry names no opportunity, so only a live trade that names one and lost the link is a defect.
  if (!opp) return excluded(trade.opportunityId && trade.marketDataSource === "UPSTOX_LIVE" ? "orphan_trade" : "non_live");
  if (!countMark && trade.legs.some((leg) => leg.exitFillSource === "LTP_FALLBACK")) return excluded("stale_exit_mark");
  if (trade.marketDataSource !== "UPSTOX_LIVE") return excluded("non_live");
  if (countMark && !(typeof trade.exitPrice === "number" && trade.exitPrice > 0)) return excluded("unpriced");
  if (
    trade.exitTimestamp === null ||
    typeof trade.realizedPnL !== "number" || !Number.isFinite(trade.realizedPnL) ||
    !(trade.riskAmount > 0) || trade.transactionCosts == null
  ) {
    return excluded("missing_costs");
  }
  // Net of modelled costs: realized P&L after costs, over the risk the trade was sized to.
  return { kind: "COSTED", realizedR: r2(trade.realizedPnL / trade.riskAmount), closedAt: trade.exitTimestamp };
}

// A signal's outcome when no in-window trade covers it.
function signalOutcome(opp: PaperOpportunity, trade: PaperTrade | undefined, linkedMarksCount: boolean): PopulationOutcome {
  if (!isLiveOpportunity(opp)) return excluded("non_live");
  const terminal = TERMINAL_STATES.includes(opp.status);
  if (trade) return tradeOutcome(trade, opp, linkedMarksCount);
  if (opp.openedPaperTradeId) return excluded(terminal ? "trade_missing" : "still_open");
  if (!terminal) return excluded("still_open");
  if (opp.status === "EOD_UNPRICED" || typeof opp.realizedR !== "number" || !Number.isFinite(opp.realizedR)) return excluded("unpriced");
  return excluded("signal_not_opened");
}

function recordOf(trade: PaperTrade | null, opp: PaperOpportunity | null, outcome: PopulationOutcome): PopulationRecord {
  return {
    strategy: trade ? categoryOfTrade(trade) : categoryOfOpportunity(opp!),
    setup: opp?.strategyType ?? trade?.strategy ?? "UNKNOWN",
    regime: opp?.regime ?? null,
    opportunity: opp,
    trade,
    outcome,
  };
}

export function classifyPopulation(input: {
  opportunities: PaperOpportunity[];
  trades: PaperTrade[];
  from?: string | null;
  to?: string | null;
  linkedMarksCount?: boolean; // Strategy Lab only; see tradeOutcome
}): PopulationRecord[] {
  const linkedMarksCount = input.linkedMarksCount ?? false;
  const window: PopulationWindow = { from: input.from ?? null, to: input.to ?? null };
  const oppById = new Map(input.opportunities.map((o) => [o.id, o]));
  const tradeById = new Map(input.trades.map((t) => [t.id, t]));
  const oppByTradeId = new Map<string, PaperOpportunity>();
  for (const o of input.opportunities) {
    if (o.openedPaperTradeId && !oppByTradeId.has(o.openedPaperTradeId)) oppByTradeId.set(o.openedPaperTradeId, o);
  }
  // The opportunity a trade was opened from: the one it names, when that one does not point at another trade.
  const opportunityOf = (trade: PaperTrade): PaperOpportunity | null => {
    const named = trade.opportunityId ? oppById.get(trade.opportunityId) : undefined;
    if (named && (!named.openedPaperTradeId || named.openedPaperTradeId === trade.id)) return named;
    return oppByTradeId.get(trade.id) ?? null;
  };

  const records: PopulationRecord[] = [];
  const accountedFor = new Set<string>();
  // 1. Ledger first: every trade whose entry falls in the window.
  for (const trade of input.trades) {
    if (!inWindow(tradeWindowTime(trade), window)) continue;
    const opp = opportunityOf(trade);
    if (opp) accountedFor.add(opp.id);
    records.push(recordOf(trade, opp, tradeOutcome(trade, opp, linkedMarksCount)));
  }
  // 2. Signals in the window that no windowed trade accounts for.
  for (const opp of input.opportunities) {
    if (accountedFor.has(opp.id) || !inWindow(opp.createdAt, window)) continue;
    const trade = opp.openedPaperTradeId ? tradeById.get(opp.openedPaperTradeId) : undefined;
    records.push(recordOf(trade ?? null, opp, signalOutcome(opp, trade, linkedMarksCount)));
  }
  return records;
}

// Counts for the legacy (pre-window) rows, reported next to the evidence so nothing disappears silently.
export function countBefore(input: { opportunities: PaperOpportunity[]; trades: PaperTrade[]; cutoff: string }): { opportunities: number; trades: number } {
  const window: PopulationWindow = { from: null, to: input.cutoff };
  return {
    opportunities: input.opportunities.filter((o) => inWindow(o.createdAt, window)).length,
    trades: input.trades.filter((t) => inWindow(tradeWindowTime(t), window)).length,
  };
}
