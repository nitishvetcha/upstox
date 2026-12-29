import type { Analysis, DataSource, UnderlyingId, OptionRow, Quote, Snapshot } from "./types.ts";
import type {
  ExitReason,
  FillPriceSource,
  PaperPortfolioSummary,
  PaperTrade,
  PaperTradeEvent,
  PaperTradeLeg,
  PaperTradeStatus,
} from "./paperTypes.ts";
import { validateTransition } from "./paperStateMachine.ts";
import { FIXED_EXIT_LAB_PROFILES, isLabProfile, LAB_RULES, labRiskOverride, labTimeExit, profileOf, type StrategyProfile } from "./lab/profiles.ts";
import { labTrailStop } from "./lab/premium.ts";
import { elapsedFraction, expectedRemainingMove, managePosition, momentumFor, netBreakevenStop, SESSION_EXIT_MIN, type ManageDecision, type ManageInput } from "./lab/postEntryManager.ts";
import { runnerGapExit, runnerStop, runnerTimeExit, runnerTrailingActive } from "./lab/runner.ts";
import { SESSION_OPEN_MIN, SQUARE_OFF_MIN } from "./lab/bars.ts";
import { stepStockPosition, stockChargeBreakdown, STOCK_MAX_OPEN, type StockBar, type StockPosition } from "./lab/stocks.ts";
import { evaluateTradeRisk } from "./services/risk/riskService.ts";
import { getRiskConfig, type RiskConfig } from "./services/risk/riskConfig.ts";
import { configForAsset, costsFor, DEFAULT_TRANSACTION_COSTS, type TransactionCostConfig } from "./services/transactionCosts.ts";
import { isCommodityId } from "./services/instrumentRegistry.ts";
import {
  ACTIVE_FILTER_VERSION, EXEC_V1_2_FILTER_VERSION, EXEC_V1_2_SQUARE_OFF_MIN, EXPIRY_FORCE_EXIT_MIN,
  isExpiryToday, laneEntryWindow, MAX_SPREAD_OF_MID, midSpreadPct,
} from "./services/executionFilters.ts";
import { walkDepth } from "./depthFill.ts";
import { simulateSmartFill, singleLegMaxEntry } from "./execution/paperSmartFill.ts";
import { depthQuoteGate, type DepthSnapshot } from "./execution/depthQuote.ts";
import {
  atrNullTimeExitHit, beFloorArmed, BE_SLIPPAGE_WINDOW, breakevenSlippage, entryTrigger, hardPremiumStopHit, profitLockHit,
  t1Reachability, timeStopHit,
} from "./execution/execPostEntry.ts";
import { calculateNetValue, calculateTradePnL, deliveryCostsAsTradeCosts, expiryInstant, istDay, r2, tradeCostsFor } from "./paperMath.ts";
import { buildPaperLedgerReport, CLOSED_STATUSES } from "./paperReport.ts";
import { istMinutes, istToday, isTradingDay, tradeFreshnessOf } from "./time.ts";
import {
  DEFAULT_SETTLEMENT_DIR,
  buildContractKey,
  isValidDateFormat,
  listSettlementRecords,
  loadMetadata,
  type SettlementContractKey,
  type SettlementRecord,
  type SupportedSettlementSymbol,
} from "./services/settlementIngestion.ts";
import type { PaperTradeSettlementMetadata } from "./paperTypes.ts";
import { logEvent } from "./ops/structuredLog.ts";

// The live session (09:15 to 15:15 IST): lab stops are checked on a stale quote's last mark only inside it.
const inLabSession = (now: Date) => {
  const m = istMinutes(now).minutes;
  return m >= SESSION_OPEN_MIN && m < SQUARE_OFF_MIN;
};

// Re-exported: these were defined here before the math moved to paperMath.ts.
export { calculateNetValue, calculateTradePnL };

function generateId(): string {
  return `pt_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
}

// One row per strike. Two rows at one strike (a chain that mixed expiries) are ambiguous, so neither is used.
function rowForStrike(snapshot: Snapshot, strike: number): OptionRow | undefined {
  const rows = snapshot.chain.filter((r) => r.strike === strike);
  return rows.length === 1 ? rows[0] : undefined;
}

function quoteForLeg(row: OptionRow | undefined, type: "CE" | "PE"): Quote | undefined {
  if (!row) return undefined;
  return type === "CE" ? row.call : row.put;
}

/**
 * Authoritative contract matching for an option leg against a snapshot.
 * Requires:
 * 1. Matching underlying index (trade.index === snapshot.index)
 * 2. Matching expiry date (trade.expiry === snapshot.expiry)
 * 3. Exactly one strike row (two rows at one strike are ambiguous)
 * 4. Matching option type (CE vs PE)
 * 5. Matching instrumentKey if present on both leg and quote
 * Fails closed if any identity component does not match or is ambiguous.
 */
export function matchLegQuote(
  snapshot: Snapshot,
  trade: { index: UnderlyingId | string; expiry: string },
  leg: { strike: number; type: "CE" | "PE"; instrumentKind?: "EQUITY" | "OPTION"; instrumentKey?: string | null },
): { quote: Quote | undefined; reason?: string } {
  if (leg.instrumentKind === "EQUITY") {
    return { quote: undefined, reason: "Equity leg does not map to option chain" };
  }
  if (snapshot.index !== trade.index) {
    return { quote: undefined, reason: `Underlying mismatch: expected ${trade.index}, got ${snapshot.index}` };
  }
  if (!trade.expiry || !snapshot.expiry || snapshot.expiry !== trade.expiry) {
    return { quote: undefined, reason: `Option chain expiry mismatch: expected ${trade.expiry}, got ${snapshot.expiry}` };
  }
  const rows = snapshot.chain.filter((r) => r.strike === leg.strike);
  if (rows.length > 1) {
    return { quote: undefined, reason: `Ambiguous: ${rows.length} rows for strike ${leg.strike}` };
  }
  const row = rows[0];
  if (!row) {
    return { quote: undefined, reason: `No strike row found for strike ${leg.strike}` };
  }
  const quote = leg.type === "CE" ? row.call : row.put;
  if (!quote) {
    return { quote: undefined, reason: `Missing quote for ${leg.type} on strike ${leg.strike}` };
  }
  if (leg.instrumentKey && quote.instrumentKey) {
    if (leg.instrumentKey !== quote.instrumentKey) {
      return { quote: undefined, reason: `Instrument key mismatch: expected ${leg.instrumentKey}, got ${quote.instrumentKey}` };
    }
  }
  return { quote };
}

/**
 * Derives truthful market-data provenance for paper trades.
 * Genuine Upstox live data requires genuine UPSTOX provider and LIVE source.
 * A null, missing, mock, synthetic, or manual provider is never stamped UPSTOX_LIVE.
 */
export const THETA_TIME_EXIT_MS = 45 * 60_000;
// exec-v1.2 trades whose BE_FLOOR_MODE line has been logged (one line per trade).
const beModeLogged = new Set<string>();

/**
 * Intraday option exits decided on time alone: the 45-minute theta stop, and the hard session square-off.
 * NSE/BSE index options square off at 15:15 IST; MCX options at 23:15 IST. Any later IST date also squares off.
 */
export function intradayTimeExit(
  trade: {
    index: string; entryTimestamp: string | null; strategyProfile?: StrategyProfile | null; expiry?: string | null;
    filterVersion?: string | null;
    entryPrice?: number; peakPrice?: number | null; stopLoss?: number;
  },
  now: Date,
): ExitReason | null {
  if (!trade.entryTimestamp) return null;
  const entry = new Date(trade.entryTimestamp);
  const v12 = trade.filterVersion === EXEC_V1_2_FILTER_VERSION;
  // The options runner is held overnight into expiry: it has no 15:15 square-off and no intraday hold limit.
  const runner = isLabProfile(trade.strategyProfile) && !!LAB_RULES[trade.strategyProfile].runner;
  // exec-v1.2 and the 5m candle lane are force-exited at 14:30 IST on expiry day; the runner keeps its own 14:30 exit.
  if (v12 && !runner && isExpiryToday(trade.expiry, now) && istMinutes(now).minutes >= EXPIRY_FORCE_EXIT_MIN) return "EXPIRY_SQUAREOFF";
  if (isLabProfile(trade.strategyProfile) && LAB_RULES[trade.strategyProfile].runner) {
    const rules = LAB_RULES[trade.strategyProfile];
    const trailing = trade.entryPrice !== undefined && trade.stopLoss !== undefined &&
      runnerTrailingActive(trade.entryPrice, trade.peakPrice, trade.stopLoss, rules);
    return runnerTimeExit(entry, trade.expiry ?? null, now, rules.runner!, trailing);
  }
  // exec-v1.2 exec lane squares off at 15:10; lab lanes keep 15:15 and MCX keeps 23:15.
  const squareOffMinute = isCommodityId(String(trade.index).toLowerCase()) ? 23 * 60 + 15
    : v12 && !isLabProfile(trade.strategyProfile) ? EXEC_V1_2_SQUARE_OFF_MIN : 15 * 60 + 15;
  if (istToday(entry) !== istToday(now) || istMinutes(now).minutes >= squareOffMinute) return "EOD_SQUARE_OFF";
  // A lab lane keeps its own hold limit, or none when it is untimed. A trade with no profile is exec-v1: 45-minute theta exit.
  if (isLabProfile(trade.strategyProfile)) {
    const lab = labTimeExit(trade.strategyProfile);
    return lab && now.getTime() - entry.getTime() >= lab.minutes * 60_000 ? lab.reason : null;
  }
  // exec-v1.2 has no 45-minute exit: its TIME_STOP (Layer 3) replaces it.
  if (!v12 && now.getTime() - entry.getTime() >= THETA_TIME_EXIT_MS) return "TIME_EXIT_45M";
  return null;
}

export function determineMarketDataSource(snapshot: Snapshot): string {
  const m = snapshot.sources?.market;
  const oc = snapshot.sources?.optionChain;

  if (
    Reflect.get((m ?? {}) as object, "provider") === "MANUAL_UI" ||
    Reflect.get(snapshot as object, "source") === "MANUAL_UI" ||
    Reflect.get(snapshot as object, "fallbackReason") === "MANUAL_UI"
  ) {
    return "MANUAL_UI";
  }

  if (m?.provider === "UPSTOX" && oc?.provider === "UPSTOX") {
    if (m.source === "LIVE" && oc.source === "LIVE") {
      return "UPSTOX_LIVE";
    }
    if (m.source === "END_OF_DAY" || oc.source === "END_OF_DAY") {
      return "UPSTOX_EOD";
    }
    return "UPSTOX_UNVERIFIED";
  }

  if (m?.provider === "MOCK" || oc?.provider === "MOCK" || m?.source === "MOCK" || oc?.source === "MOCK") {
    return "MOCK_SIMULATION";
  }

  if (m?.provider == null || oc?.provider == null) {
    return "SYNTHETIC_TEST";
  }

  return "UNVERIFIED";
}

/**
 * Calculates entry fill price and source for a leg based on bid/ask and configured slippage.
 * Long entries prefer ask; short entries prefer bid.
 */
export function calculateEntryFill(
  leg: { side: "BUY" | "SELL"; type: "CE" | "PE"; strike: number; ltp: number },
  quote: Quote | undefined,
  slippagePct = 1.0,
  qty?: number,
): { fillPrice: number; source: FillPriceSource } {
  const mult = slippagePct / 100;
  // With the order book and a lot size, walk the book: a BUY lifts the asks, a SELL hits the bids.
  const walk = qty && quote?.depth ? walkDepth(leg.side === "BUY" ? quote.depth.sell : quote.depth.buy, qty, leg.side, mult) : null;
  if (walk) return { fillPrice: walk.fillPrice, source: "DEPTH_WALK" };
  if (leg.side === "BUY") {
    if (quote?.ask != null && quote.ask > 0) {
      return { fillPrice: Math.round(quote.ask * (1 + mult) * 100) / 100, source: "ASK" };
    }
    const base = quote?.ltp || leg.ltp;
    return { fillPrice: Math.round(base * (1 + mult) * 100) / 100, source: "LTP_FALLBACK" };
  } else {
    if (quote?.bid != null && quote.bid > 0) {
      return { fillPrice: Math.round(quote.bid * (1 - mult) * 100) / 100, source: "BID" };
    }
    const base = quote?.ltp || leg.ltp;
    return { fillPrice: Math.round(base * (1 - mult) * 100) / 100, source: "LTP_FALLBACK" };
  }
}

/**
 * Calculates exit fill price and source for a leg based on bid/ask and configured slippage.
 * Closing a BUY leg involves selling (prefer bid); closing a SELL leg involves buying (prefer ask).
 */
export function calculateExitFill(
  leg: PaperTradeLeg,
  quote: Quote | undefined,
  slippagePct = 1.0,
  qty?: number,
): { fillPrice: number; source: FillPriceSource } {
  const mult = slippagePct / 100;
  // Closing a BUY sells into the bids; closing a SELL buys from the asks.
  const walk = qty && quote?.depth ? walkDepth(leg.side === "BUY" ? quote.depth.buy : quote.depth.sell, qty, leg.side === "BUY" ? "SELL" : "BUY", mult) : null;
  if (walk) return { fillPrice: walk.fillPrice, source: "DEPTH_WALK" };
  if (leg.side === "BUY") {
    // Exiting a long position -> selling at bid
    if (quote?.bid != null && quote.bid > 0) {
      return { fillPrice: Math.round(quote.bid * (1 - mult) * 100) / 100, source: "BID" };
    }
    const base = quote?.ltp ?? leg.currentPrice ?? leg.entryFillPrice;
    return { fillPrice: Math.round(base * (1 - mult) * 100) / 100, source: "LTP_FALLBACK" };
  } else {
    // Exiting a short position -> buying back at ask
    if (quote?.ask != null && quote.ask > 0) {
      return { fillPrice: Math.round(quote.ask * (1 + mult) * 100) / 100, source: "ASK" };
    }
    const base = quote?.ltp ?? leg.currentPrice ?? leg.entryFillPrice;
    return { fillPrice: Math.round(base * (1 + mult) * 100) / 100, source: "LTP_FALLBACK" };
  }
}

export interface PaperEngineOptions {
  // Accept MOCK snapshots (deterministic simulation / tests). The persisted app engine sets this to false,
  // so mock data can never open a trade in the real ledger. Default true keeps the unit-test fixtures working.
  allowMock?: boolean;
  costs?: TransactionCostConfig;
  // Called after every state change that must be persisted. May throw: on entry the trade is rolled back.
  onChange?: (trades: PaperTrade[], events: PaperTradeEvent[]) => void;
  // When set, new trades are refused (e.g. the persisted ledger was unreadable and must not be overwritten).
  blocked?: string | null;
  // Live feed books for the entry gate. Production sets it; without it, production entries are refused.
  depthSource?: DepthSource;
  // Filter version that governs new entries and is stamped on each trade. Production uses the active version.
  filterVersion?: string;
}

export interface DepthSource {
  subscribe(instrumentKeys: string[]): void;
  get(instrumentKey: string): DepthSnapshot | null;
}

export type EvaluateOpenTradesResult =
  | { ok: true; trades: PaperTrade[] }
  | { ok: false; error: string; trades: PaperTrade[] };

export class PaperTradingEngine {
  private trades: PaperTrade[] = [];
  private events: PaperTradeEvent[] = [];
  private overrideConfig?: Partial<RiskConfig>;
  private allowMock: boolean;
  private costs: TransactionCostConfig;
  private onChange?: PaperEngineOptions["onChange"];
  private blocked: string | null;
  private depthSource: DepthSource | null;
  private filterVersion: string;
  private futureQuoteRejects: number[] = []; // decision times of consecutive FUTURE_QUOTE_TS refusals
  public lastPersistError: string | null = null;

  constructor(overrideConfig?: Partial<RiskConfig>, options: PaperEngineOptions = {}) {
    this.overrideConfig = overrideConfig;
    this.allowMock = options.allowMock ?? true;
    this.costs = options.costs ?? DEFAULT_TRANSACTION_COSTS;
    this.onChange = options.onChange;
    this.blocked = options.blocked ?? null;
    this.depthSource = options.depthSource ?? null;
    this.filterVersion = options.filterVersion ?? ACTIVE_FILTER_VERSION;
  }

  public getTrades(): PaperTrade[] {
    return [...this.trades];
  }

  // Set when the on-disk ledger could not be loaded. While set, the trade list is not authoritative.
  public get ledgerBlockedReason(): string | null {
    return this.blocked;
  }

  public getTrade(id: string): PaperTrade | undefined {
    return this.trades.find((t) => t.id === id);
  }

  // Writes a Telegram alert outcome onto the trade and persists it: the alert status is part of the audit trail.
  public recordEntryBuy(tradeId: string): boolean {
    return this.mutateTrade(tradeId, (t) => { t.entryBuy = true; });
  }

  public recordMilestone(tradeId: string, key: string): boolean {
    return this.mutateTrade(tradeId, (t) => { t.milestonesSent = [...(t.milestonesSent ?? []), key]; });
  }

  // Applies one change and persists it; a failed write rolls the trade back and reports false.
  private mutateTrade(tradeId: string, change: (t: PaperTrade) => void): boolean {
    const trade = this.getTrade(tradeId);
    if (!trade) return false;
    const before = { entryBuy: trade.entryBuy, milestonesSent: trade.milestonesSent, updatedAt: trade.updatedAt };
    change(trade);
    trade.updatedAt = new Date().toISOString();
    if (this.persist()) {
      Object.assign(trade, before);
      return false;
    }
    return true;
  }

  public recordAlertStatus(tradeId: string, field: "entryAlertStatus" | "exitAlertStatus", status: "SENT" | "ALERT_FAILED"): boolean {
    const trade = this.getTrade(tradeId);
    if (!trade) return false;
    const before = trade[field];
    trade[field] = status;
    trade.updatedAt = new Date().toISOString();
    const err = this.persist();
    if (err) {
      trade[field] = before;
      return false;
    }
    return true;
  }

  public getEvents(tradeId?: string): PaperTradeEvent[] {
    if (tradeId) return this.events.filter((e) => e.tradeId === tradeId);
    return [...this.events];
  }

  public setTrades(trades: PaperTrade[], events: PaperTradeEvent[] = []): void {
    this.trades = trades;
    this.events = events;
  }

  private sourceAcceptable(s: DataSource): boolean {
    return s === "LIVE" || (this.allowMock && s === "MOCK");
  }

  // Returns null on success or the error text. Never throws.
  private persist(): string | null {
    if (!this.onChange) return null;
    try {
      this.onChange(this.trades, this.events);
      this.lastPersistError = null;
      return null;
    } catch (e) {
      this.lastPersistError = (e as Error).message;
      return this.lastPersistError;
    }
  }

  // In-memory state rollback restoring trades and events symmetrically on persistence failures
  private rollbackToSnapshot(savedTrades: PaperTrade[], savedEvents: PaperTradeEvent[]): void {
    this.events = savedEvents;
    for (const saved of savedTrades) {
      const current = this.trades.find((t) => t.id === saved.id);
      if (current) {
        for (const key of Object.keys(current) as (keyof PaperTrade)[]) {
          if (!(key in saved)) {
            delete (current as unknown as Record<keyof PaperTrade, unknown>)[key];
          }
        }
        Object.assign(current, saved);
      }
    }
    this.trades = savedTrades;
  }

  /**
   * Attempts to process an analysis recommendation and create a paper trade.
   */
  // Clock-skew watch: three refused entries on a future-stamped book within 120 s point at our clock, not at the book.
  // The refusal stays fail-closed; this makes it visible in the log.
  private noteFutureQuoteReject(nowMs: number, feedTs: number | null): void {
    this.futureQuoteRejects = [...this.futureQuoteRejects.filter((t) => nowMs - t <= 120_000), nowMs];
    if (this.futureQuoteRejects.length < 3) return;
    logEvent("warn", "CLOCK_SKEW_SUSPECTED", {
      serverClock: new Date().toISOString(),
      decisionTime: new Date(nowMs).toISOString(),
      lastFeedTs: feedTs === null ? null : new Date(feedTs).toISOString(),
      rejectsInWindow: this.futureQuoteRejects.length,
    });
  }

  public processRecommendation(
    analysis: Analysis,
    now: Date = new Date(),
    overrideInputs?: { existingOpenRisk?: number; realizedDailyLoss?: number },
    link: { opportunityId?: string | null; strategyProfile?: StrategyProfile; labRunner?: { direction: "LONG" | "SHORT"; atr: number } | null; afterHalt?: string | null } = {},
  ): { created: boolean; trade: PaperTrade | null; reason: string } {
    const snapshot = analysis.snapshot;
    const plan = analysis.plan;
    // Risk lane: duplicates, open risk, open positions and realized loss count only this lane's trades.
    // A lab trade therefore never blocks an exec-v1 trade, and the reverse holds too.
    const lane: StrategyProfile = link.strategyProfile ?? "exec-v1";
    const laneTrades = this.trades.filter((t) => profileOf(t) === lane);

    if (this.blocked) {
      return { created: false, trade: null, reason: `LEDGER_UNAVAILABLE: ${this.blocked}` };
    }

    // 1. Freshness check: market data must be LIVE (or MOCK only for an engine explicitly allowed to simulate)
    const src = snapshot.sources.market.source;
    if (!this.sourceAcceptable(src)) {
      return { created: false, trade: null, reason: `FRESHNESS_BLOCKED: Market data source is ${src}` };
    }
    const chainSource = snapshot.sources.optionChain.source;
    if (!this.sourceAcceptable(chainSource)) {
      return { created: false, trade: null, reason: `FRESHNESS_BLOCKED: Option chain data source is ${chainSource}` };
    }
    if (snapshot.breadth?.status === "END_OF_DAY" || snapshot.breadth?.status === "STALE") {
      return { created: false, trade: null, reason: `FRESHNESS_BLOCKED: Breadth status is ${snapshot.breadth.status}` };
    }

    // 1b. Contract-level freshness: individual leg quotes must be verified fresh
    if (plan?.legs) {
      for (const leg of plan.legs) {
        const row = rowForStrike(snapshot, leg.strike);
        const quote = quoteForLeg(row, leg.type);
        if (quote?.lastTradeTime !== undefined) {
          if (!quote.lastTradeTime) {
            return { created: false, trade: null, reason: `FRESHNESS_BLOCKED: Contract ${leg.strike} ${leg.type} quote has no exchange trade timestamp` };
          }
          const freshness = tradeFreshnessOf(quote.lastTradeTime, now).freshness;
          if (freshness !== "LIVE") {
            return { created: false, trade: null, reason: `FRESHNESS_BLOCKED: Contract ${leg.strike} ${leg.type} quote is ${freshness}` };
          }
        }
      }
    }

    // 2. Status check: MUST be TRADE
    if (analysis.status !== "TRADE" || !plan) {
      return { created: false, trade: null, reason: `RECOMMENDATION_NOT_TRADE: Status is ${analysis.status}` };
    }

    // Production paper trades are execution-quality research, not optimistic
    // backtests. Refuse a plan when an executable two-sided quote or its
    // essential option metadata is absent. Mock-enabled engines deliberately
    // retain their fixture-friendly behavior for deterministic simulations.
    if (!this.allowMock) {
      const msToExpiry = expiryInstant(snapshot.expiry, isCommodityId(String(snapshot.index).toLowerCase())).getTime() - now.getTime();
      if (msToExpiry <= 60 * 60 * 1000) {
        return { created: false, trade: null, reason: "EXECUTION_QUALITY_REJECTED: less than 60 minutes remain to expiry" };
      }
      for (const leg of plan.legs) {
        const quote = quoteForLeg(rowForStrike(snapshot, leg.strike), leg.type);
        if (!quote || quote.bid == null || quote.bid <= 0 || quote.ask == null || quote.ask <= 0) {
          return { created: false, trade: null, reason: `EXECUTION_QUALITY_REJECTED: ${leg.strike} ${leg.type} lacks an executable two-sided quote` };
        }
        // Same rule as the collector (executionBlockFor): (ask - bid) / mid. A crossed or unverifiable book is rejected.
        const spread = midSpreadPct(quote.bid, quote.ask);
        if (spread === null || spread > MAX_SPREAD_OF_MID) {
          const shown = spread === null ? "unverified" : `${(spread * 100).toFixed(2)}%`;
          return { created: false, trade: null, reason: `EXECUTION_QUALITY_REJECTED: ${leg.strike} ${leg.type} spread ${shown} of mid exceeds 2.50%` };
        }
        if (!Number.isFinite(quote.iv) || quote.iv == null || quote.iv <= 0 || !Number.isFinite(quote.delta) || quote.delta == null) {
          return { created: false, trade: null, reason: `EXECUTION_QUALITY_REJECTED: ${leg.strike} ${leg.type} is missing verified IV or delta` };
        }
      }
    }

    // 2a. Entry window (exec-v1.2 lanes): new entries only inside the lane's scan window, before its last entry time,
    //     and before the 11:30 cutoff on an expiry day. Open positions are not affected.
    const entryWindow = laneEntryWindow({ lane, expiry: snapshot.expiry, now, filterVersion: this.filterVersion });
    if (entryWindow) {
      logEvent("warn", "ENTRY_WINDOW_REJECTED", { lane, istTime: entryWindow.istTime, rejectReason: entryWindow.reason, filterVersion: this.filterVersion });
      return { created: false, trade: null, reason: `${entryWindow.reason}: ${lane} ${entryWindow.message}` };
    }

    // 2b. Depth gate (production only): every leg's live feed book must carry its feed timestamp. No REST fallback:
    //     a missing stamp, a missing book, or a stamp from the future rejects the entry. Ages and spreads are recorded.
    let depthTelemetry: { entryQuoteAgeMs: number; entrySpreadPct: number; entryFreshnessFlag: "LOW_FRESHNESS" | null } | null = null;
    if (!this.allowMock && plan?.legs) {
      const keyOf = (leg: { strike: number; type: "CE" | "PE" }) => quoteForLeg(rowForStrike(snapshot, leg.strike), leg.type)?.instrumentKey ?? null;
      const keys = plan.legs.map(keyOf).filter((k): k is string => k !== null);
      this.depthSource?.subscribe(keys);
      let worstAge = 0;
      let worstSpread = 0;
      let lowFreshness = false;
      for (const leg of plan.legs) {
        const key = keyOf(leg);
        if (!this.depthSource) return { created: false, trade: null, reason: `DEPTH_QUOTE_REJECTED: depth source not configured for ${leg.strike} ${leg.type}` };
        if (!key) return { created: false, trade: null, reason: `DEPTH_QUOTE_REJECTED: ${leg.strike} ${leg.type} has no instrument key` };
        const book = this.depthSource.get(key);
        const gate = depthQuoteGate(book, now.getTime());
        if (!gate.ok) {
          if (gate.reason === "FUTURE_QUOTE_TS") this.noteFutureQuoteReject(now.getTime(), book?.depthFeedTs ?? null);
          else this.futureQuoteRejects = [];
          return { created: false, trade: null, reason: `DEPTH_QUOTE_REJECTED: ${leg.strike} ${leg.type} ${gate.reason}` };
        }
        worstAge = Math.max(worstAge, gate.quoteAgeMs);
        worstSpread = Math.max(worstSpread, gate.spreadPct);
        if (gate.freshnessFlag) lowFreshness = true;
      }
      this.futureQuoteRejects = [];
      depthTelemetry = { entryQuoteAgeMs: worstAge, entrySpreadPct: worstSpread, entryFreshnessFlag: lowFreshness ? "LOW_FRESHNESS" : null };
    }

    // 3. Duplicate check (idempotency): one active position per index + strategy, however old it is.
    //    The previous 5-minute window let the same signal open a second identical position 6 minutes later,
    //    and let a restart or a retry re-enter an existing position.
    // Lab lanes skip checks 3 and 3b: every signal of a profile shares one strategy name, so an open trade would block
    // fresh setups. The opportunity link and the per-bar collector dedupe stop a repeat of the same signal.
    const duplicate = isLabProfile(lane) ? undefined : laneTrades.find(
      (t) =>
        t.index === snapshot.index &&
        t.strategy === plan.strategy &&
        (t.status === "OPEN" ||
          t.status === "PENDING" ||
          t.status === "SETTLEMENT_PENDING" ||
          t.status === "SETTLEMENT_UNVERIFIED"),
    );

    if (duplicate) {
      return { created: false, trade: null, reason: `DUPLICATE_TRADE_PREVENTED: ${duplicate.index} ${duplicate.strategy} position ${duplicate.id} is already active` };
    }

    // 3b. Same contract: an identical leg set (side, type, strike) on the same index and expiry is already open.
    //     Catches repeated opens of one contract across different strategy labels, which check 3 does not see.
    const legSignature = (legs: ReadonlyArray<{ side: string; type: string; strike: number }>) =>
      legs.map((l) => `${l.side}:${l.type}:${l.strike}`).sort().join("|");
    const planSignature = legSignature(plan.legs);
    const sameContract = isLabProfile(lane) ? undefined : laneTrades.find(
      (t) =>
        t.index === snapshot.index &&
        t.expiry === snapshot.expiry &&
        (t.status === "OPEN" || t.status === "PENDING") &&
        legSignature(t.legs) === planSignature,
    );
    if (sameContract) {
      return { created: false, trade: null, reason: `DUPLICATE_TRADE_PREVENTED: same contract ${planSignature} is already open as ${sameContract.id}` };
    }

    // 4. Position limits & Risk Engine re-evaluation
    const openTrades = laneTrades.filter(
      (t) =>
        t.status === "OPEN" ||
        t.status === "PENDING" ||
        t.status === "SETTLEMENT_PENDING" ||
        t.status === "SETTLEMENT_UNVERIFIED",
    );
    const currentOpenPositions = openTrades.length;
    const existingOpenRisk = overrideInputs?.existingOpenRisk ?? openTrades.reduce((acc, t) => acc + t.riskAmount, 0);

    // Realized loss today (IST day), counting every terminal status incl. SETTLED_VERIFIED. Net of costs.
    const today = istDay(now);
    const closedToday = laneTrades.filter(
      (t) =>
        (t.status === "CLOSED" ||
          t.status === "TARGET_HIT" ||
          t.status === "STOPPED_OUT" ||
          t.status === "EXPIRED" ||
          t.status === "SETTLED_VERIFIED") &&
        t.exitTimestamp &&
        istDay(t.exitTimestamp) === today,
    );
    const realizedDailyLoss =
      overrideInputs?.realizedDailyLoss ??
      Math.abs(closedToday.filter((t) => (t.realizedPnL ?? 0) < 0).reduce((acc, t) => acc + (t.realizedPnL ?? 0), 0));

    const riskInputs = { currentOpenPositions, existingOpenRisk, realizedDailyLoss };
    let effectiveOverride = labRiskOverride(lane, this.overrideConfig);
    let riskAssessment = evaluateTradeRisk(plan, snapshot, riskInputs, effectiveOverride, now);
    // Paper only (owner decision 2026-12-24): an Exec-V1 index option too big for the per-trade limit still trades one lot,
    // so the lane collects results. The daily loss and position-count limits still apply, and real-money sizing never reads this.
    if (lane === "exec-v1" && riskAssessment.allowed && riskAssessment.sizingStatus === "ZERO_LOTS" && !isCommodityId(String(snapshot.index).toLowerCase())) {
      effectiveOverride = { ...effectiveOverride, singleLotRiskPercent: 100, maxPositionValuePercent: 100, maxOpenRiskPercent: 100, maxLotsPerTrade: 1 };
      riskAssessment = evaluateTradeRisk(plan, snapshot, riskInputs, effectiveOverride, now);
    }
    const riskConfig = getRiskConfig(effectiveOverride);

    if (riskAssessment.allowed && riskAssessment.sizingStatus === "ZERO_LOTS") {
      // Name the limit that stopped the first lot, so a skipped strike never looks like a silent drop.
      const perTrade = Math.round(riskConfig.accountCapital * (riskConfig.riskPerTradePercent / 100));
      const oneLotLimit = riskConfig.singleLotRiskPercent ? Math.round(riskConfig.accountCapital * (riskConfig.singleLotRiskPercent / 100)) : perTrade;
      const oneLotRisk = Math.round((riskAssessment.fixedCostsInr ?? 0) + (riskAssessment.netRiskPerLot ?? 0));
      const cause = oneLotRisk > oneLotLimit
        ? `one lot risks ₹${oneLotRisk}, above the ₹${oneLotLimit} ${riskConfig.singleLotRiskPercent ? "one-lot" : "per-trade"} limit`
        : `one lot needs ₹${Math.round((riskAssessment.entryFill ?? 0) * riskAssessment.lotSize)} of premium, above the position value limit`;
      return { created: false, trade: null, reason: `RISK_REJECTED: ${cause}` };
    }

    if (!riskAssessment.allowed || riskAssessment.portfolioAllowed === false) {
      const reason = `RISK_REJECTED: ${riskAssessment.humanReasons[0] ?? riskAssessment.portfolioHumanReasons?.[0] ?? riskAssessment.reasons[0] ?? "Portfolio risk limit reached"}`;
      return { created: false, trade: null, reason };
    }

    // 5. Fill paper legs with spread (ask/bid) and slippage
    // Smart-limit simulation (execution/paperSmartFill.ts): each leg is priced on the 5-level book, and a single-leg option
    // BUY whose simulated book fill is above Max Entry is refused. The fill price itself is unchanged.
    const maxEntry = singleLegMaxEntry({ legs: plan.legs, stop: plan.stop ?? null, target1: plan.target1 ?? null, lotSize: riskAssessment.lotSize });
    let smartRefusal: string | null = null;
    const legs: PaperTradeLeg[] = plan.legs.map((leg) => {
      const row = rowForStrike(snapshot, leg.strike);
      const quote = quoteForLeg(row, leg.type);
      const fill = calculateEntryFill(leg, quote, riskConfig.optionSlippagePercent, riskAssessment.quantity);
      const smart = simulateSmartFill({
        action: "OPEN", legSide: leg.side, quote: quote ? { bid: quote.bid ?? null, ask: quote.ask ?? null } : undefined,
        depth: quote?.depth, qty: riskAssessment.quantity, maxEntry,
      });
      smartRefusal ??= smart.refused;
      return {
        side: leg.side,
        type: leg.type,
        strike: leg.strike,
        entryLtp: leg.ltp,
        entryFillPrice: fill.fillPrice,
        entryFillSource: fill.source,
        currentPrice: fill.fillPrice,
        exitPrice: null,
        instrumentKey: quote?.instrumentKey ?? null,
        entrySmartFill: smart.record,
      };
    });
    if (smartRefusal) return { created: false, trade: null, reason: `SMART_FILL_REFUSED: ${smartRefusal}` };

    // Net entry price calculation
    let entryPrice = 0;
    for (const leg of legs) {
      if (leg.side === "BUY") entryPrice += leg.entryFillPrice;
      else entryPrice -= leg.entryFillPrice;
    }
    entryPrice = Math.round(entryPrice * 100) / 100;

    // 5b. Re-check sizing against the ACTUAL simulated fill. The risk engine sizes on the plan's reference
    //     entry; the fill can change both risk and capital. Size down (never up) so every frozen risk cap
    //     still holds at the price actually simulated.
    let lots = riskAssessment.lots;
    let quantity = riskAssessment.quantity;
    let riskAmount = riskAssessment.totalRisk;
    let sizingNote: string | null = null;
    const actualCredit = -entryPrice;
    const realRiskPerUnit = plan.credit ? plan.stop - actualCredit : entryPrice - plan.stop;
    if (!(realRiskPerUnit > 0)) {
      return { created: false, trade: null, reason: `RISK_REJECTED: Simulated fill ${entryPrice} is at or beyond the stop ${plan.stop}` };
    }
    const actualCapitalPerUnit = plan.credit
      ? Math.max(realRiskPerUnit, (plan.maxLoss ?? realRiskPerUnit) + (plan.entry - actualCredit))
      : entryPrice;
    const maxTradeRisk = riskConfig.accountCapital * (riskConfig.riskPerTradePercent / 100);
    const maxOpenRisk = riskConfig.accountCapital * (riskConfig.maxOpenRiskPercent / 100);
    const maxPositionValue = riskConfig.accountCapital * (riskConfig.maxPositionValuePercent / 100);
    // Same basis as the plan's net worst-case risk (services/risk/riskService.ts): the realised entry, the same stop
    // exit (with its gap allowance), percentage charges recomputed at those realised prices, and the per-trade
    // brokerage taken off first.
    const lotSize = riskAssessment.lotSize;
    const stopExitPerUnit = riskAssessment.worstStopFill ?? plan.stop;
    const realWorstPerUnit = plan.credit ? stopExitPerUnit - actualCredit : entryPrice - stopExitPerUnit;
    if (!(realWorstPerUnit > 0)) {
      return { created: false, trade: null, reason: `RISK_REJECTED: Simulated fill ${entryPrice} leaves no positive risk to the stop after its gap allowance` };
    }
    const fixedCharges = riskAssessment.fixedCostsInr ?? 0;
    const fillEntrySide = plan.credit ? "SELL" : "BUY";
    const fillExitSide = plan.credit ? "BUY" : "SELL";
    const variableAtFill = costsFor(
      [{ side: fillEntrySide, price: entryPrice, quantity: lotSize }, { side: fillExitSide, price: stopExitPerUnit, quantity: lotSize }],
      isCommodityId(snapshot.index)
        ? { ...configForAsset(snapshot.index), brokeragePerOrder: 0 }
        : { ...riskConfig.costs, brokeragePerOrder: 0 },
    ).totalCosts;
    const netRiskPerLotAtFill = realWorstPerUnit * lotSize + variableAtFill;
    const capitalPerLotAtFill = actualCapitalPerUnit * lotSize;
    const remainingOpenRisk = Math.max(0, maxOpenRisk - existingOpenRisk);
    // Lab one-lot floor, the same rule as riskService: a lone lot may use the single-lot cap when the budget fits none.
    const singleLotCap = riskConfig.singleLotRiskPercent ? riskConfig.accountCapital * (riskConfig.singleLotRiskPercent / 100) : 0;
    const lotsByBudget = Math.floor((maxTradeRisk - fixedCharges) / netRiskPerLotAtFill);
    const lotsByTradeRisk = lotsByBudget < 1 && fixedCharges + netRiskPerLotAtFill <= singleLotCap ? 1 : lotsByBudget;
    const lotsByOpenRisk = Math.floor((remainingOpenRisk - fixedCharges) / netRiskPerLotAtFill);
    const lotsByCapital = Math.floor(maxPositionValue / capitalPerLotAtFill);
    const finalLots = Math.min(lots, lotsByTradeRisk, lotsByOpenRisk, lotsByCapital);
    if (finalLots < 1) {
      return { created: false, trade: null, reason: "RISK_REJECTED: Simulated fill leaves no whole lot within per-trade risk, open-risk, and position-value limits" };
    }
    if (finalLots < lots) sizingNote = `lots reduced ${lots} -> ${finalLots} for fill ${entryPrice} vs plan entry ${plan.entry}`;
    lots = finalLots;
    quantity = lots * lotSize;
    riskAmount = Math.round(fixedCharges + netRiskPerLotAtFill * lots);

    const tradeId = generateId();
    const marketSource = snapshot.sources.market.source;
    // exec-v1.2: the Layer 1 trigger is fixed at entry. Spot stands in when the opening range is missing; that is logged.
    const v12Trigger = this.filterVersion === EXEC_V1_2_FILTER_VERSION && legs[0] ? entryTrigger(legs[0].type, snapshot.technical, snapshot.spot) : null;
    if (v12Trigger?.fallback) logEvent("warn", "LAYER1_TRIGGER_FALLBACK", { tradeId, index: snapshot.index, filterVersion: this.filterVersion });
    const trade: PaperTrade = {
      id: tradeId,
      status: "OPEN",
      index: snapshot.index,
      strategy: plan.strategy,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      signalTimestamp: now.toISOString(),
      entryTimestamp: now.toISOString(),
      exitTimestamp: null,
      expiry: snapshot.expiry,
      legs,
      entryPrice,
      currentPrice: entryPrice,
      exitPrice: null,
      quantity,
      lots,
      lotSize: riskAssessment.lotSize,
      stopLoss: plan.stop,
      target1: plan.target1,
      target2: plan.target2,
      realizedPnL: null,
      grossPnL: null,
      transactionCosts: null,
      unrealizedPnL: 0,
      maxProfit: plan.maxProfit,
      maxLoss: plan.maxLoss,
      exitReason: null,
      targetReached: null,
      recommendationScore: plan.score,
      confidence: Math.round((analysis.factors.reduce((acc, f) => acc + (f.available ? f.score : 0), 0) / 100) * 100),
      riskAmount,
      riskReward: plan.rr,
      marketDataTimestamp: snapshot.sources.market.lastTradeTime ?? snapshot.sources.market.fetchedAt ?? now.toISOString(),
      entryQuoteAgeMs: depthTelemetry?.entryQuoteAgeMs ?? null,
      entrySpreadPct: depthTelemetry?.entrySpreadPct ?? null,
      entryFreshnessFlag: depthTelemetry?.entryFreshnessFlag ?? null,
      filterVersion: this.filterVersion,
// Truthful provenance: genuine UPSTOX provider and LIVE source required for UPSTOX_LIVE
      marketDataSource: determineMarketDataSource(snapshot),
      opportunityId: link.opportunityId ?? null,
      // Absent for exec-v1 so existing trade records keep their exact shape.
      ...(lane === "exec-v1" ? {} : { strategyProfile: lane }),
      ...(link.labRunner && lane === "lab-options-runner" ? { labRunner: link.labRunner } : {}),
      ...(v12Trigger ? { entryTriggerPrice: v12Trigger.price } : {}),
      ...(link.afterHalt && lane !== "exec-v1" ? { afterHalt: link.afterHalt } : {}),
      executionMode: "PAPER",
      monitoring: { status: "OK", lastValidQuoteAt: now.toISOString(), reason: null },
      riskConfigSnapshot: riskConfig,
      riskAssessmentSnapshot: riskAssessment,
    };
    trade.unrealizedPnL = this.markToMarket(trade);

    validateTransition("PENDING", "OPEN");

    const snapshotTrades = structuredClone(this.trades);
    const snapshotEvents = structuredClone(this.events);
    this.trades.push(trade);

    const event: PaperTradeEvent = {
      timestamp: now.toISOString(),
      tradeId,
      event: "PAPER_TRADE_OPENED",
      marketDataTimestamp: trade.marketDataTimestamp,
      price: entryPrice,
      reason: marketSource === "LIVE"
        ? "Paper trade opened automatically from approved LIVE recommendation"
        : "SIMULATION: paper trade opened from a MOCK snapshot (not live-market data)",
      // Event details are an immutable audit snapshot. `trade.legs` is subsequently marked to market.
      details: { legs: structuredClone(legs), quantity: trade.quantity, totalRisk: trade.riskAmount, sizingNote },
    };
    this.events.push(event);

    // A trade that cannot be recorded durably must not exist: roll back so a restart cannot disagree with memory.
    const err = this.persist();
    if (err) {
      this.rollbackToSnapshot(snapshotTrades, snapshotEvents);
      return { created: false, trade: null, reason: `LEDGER_WRITE_FAILED: ${err}` };
    }

    return { created: true, trade, reason: "PAPER_TRADE_OPENED" };
  }

  // Commodity trades carry MCX_FO statutory and exchange costs; index trades keep the ledger configuration.
  private costsFor(index: string): TransactionCostConfig {
    return isCommodityId(index) ? configForAsset(index) : this.costs;
  }

  // Unrealized P&L in INR: gross mark-to-market minus the estimated round-trip costs if closed at current prices.
  private markToMarket(trade: PaperTrade): number {
    const gross = calculateTradePnL(trade.legs, trade.quantity, false).pnl;
    if ((trade.instrumentType === "STOCK" || trade.strategy === "Swing-V1 Mode B") && trade.legs[0]) {
      const est = deliveryCostsAsTradeCosts(
        trade.legs[0].entryFillPrice,
        trade.legs[0].currentPrice ?? trade.legs[0].entryFillPrice,
        trade.quantity,
      ).totalCosts;
      return r2(gross - est);
    }
    const estCosts = tradeCostsFor(trade.legs, trade.quantity, (l) => l.currentPrice ?? l.entryFillPrice, this.costsFor(trade.index)).totalCosts;
    return r2(gross - estCosts);
  }

  private countTradingDaysHeld(signalDate: string | null | undefined, todayYmd: string): number {
    if (!signalDate || todayYmd <= signalDate) return 0;
    let count = 0;
    const startMs = Date.parse(`${signalDate}T00:00:00Z`) + 86_400_000;
    const endMs = Date.parse(`${todayYmd}T00:00:00Z`);
    for (let t = startMs; t <= endMs; t += 86_400_000) {
      const d = new Date(t).toISOString().slice(0, 10);
      if (isTradingDay(d)) count++;
    }
    return count;
  }

  /**
   * Opens a daily delivery Swing-V1 Mode B paper stock position in the durable paper ledger.
   * Idempotent per (symbol, signalDate) and enforces Swing-V1 Mode B maxPositions = 1.
   */
  public openSwingStockTrade(
    input: {
      symbol: string;
      instrumentKey?: string | null;
      setupType: "BREAKOUT" | "PULLBACK";
      signalDate: string;
      referenceEntry: number;
      qty: number;
      stopLoss: number;
      target: number;
      breakevenTrigger: number;
      maxExitDate: string;
      score: number;
      slippagePct?: number;
      marketDataSource?: string;
      opportunityId?: string | null;
    },
    now: Date = new Date(),
  ): { created: boolean; trade: PaperTrade | null; reason: string } {
    if (this.blocked) {
      return { created: false, trade: null, reason: `LEDGER_UNAVAILABLE: ${this.blocked}` };
    }
    const sym = input.symbol.trim().toUpperCase();
    if (!sym || !Number.isFinite(input.referenceEntry) || input.referenceEntry <= 0 || !Number.isFinite(input.qty) || input.qty < 1) {
      return { created: false, trade: null, reason: "INVALID_SWING_INPUT: symbol, entry, or quantity invalid" };
    }
    if (!Number.isFinite(input.stopLoss) || input.stopLoss <= 0 || input.stopLoss >= input.referenceEntry || !Number.isFinite(input.target) || input.target <= input.referenceEntry) {
      return { created: false, trade: null, reason: "INVALID_SWING_LEVELS: requires 0 < stopLoss < entry < target" };
    }

    // Idempotent per (symbol, signalDate) regardless of current status
    const duplicate = this.trades.find(
      (t) =>
        (t.instrumentType === "STOCK" || t.strategy === "Swing-V1 Mode B") &&
        (t.symbol === sym || t.index === sym) &&
        t.signalDate === input.signalDate,
    );
    if (duplicate) {
      return { created: false, trade: null, reason: `DUPLICATE_TRADE_PREVENTED: ${sym} signal ${input.signalDate} already exists (${duplicate.id})` };
    }

    // Mode B concurrency cap: 1 open Swing-V1 Mode B trade at a time
    const openSwing = this.trades.find(
      (t) =>
        t.strategy === "Swing-V1 Mode B" &&
        (t.status === "OPEN" || t.status === "PENDING"),
    );
    if (openSwing) {
      return { created: false, trade: null, reason: `MAX_SWING_POSITIONS_REACHED: ${openSwing.symbol ?? openSwing.index} (${openSwing.id}) is already OPEN` };
    }

    const slippagePct = input.slippagePct ?? 0.0005;
    const entryFill = r2(input.referenceEntry * (1 + slippagePct));
    if (!(entryFill > input.stopLoss)) {
      return { created: false, trade: null, reason: "INVALID_SWING_LEVELS: entry fill does not preserve positive risk" };
    }

    const qty = Math.round(input.qty);
    const riskPerUnit = entryFill - input.stopLoss;
    const riskAmount = r2(riskPerUnit * qty);
    const rr = r2((input.target - entryFill) / riskPerUnit);
    const riskConfig = getRiskConfig(this.overrideConfig);
    const riskAssessment = {
      status: "APPROVED" as const,
      allowed: true,
      strategyAllowed: true,
      portfolioAllowed: true,
      index: "nifty" as UnderlyingId,
      lotSize: qty,
      entryPrice: entryFill,
      stopPrice: input.stopLoss,
      targetPrice: input.target,
      riskPerUnit: r2(riskPerUnit),
      riskPerLot: riskAmount,
      entryFill,
      quantity: qty,
      lots: 1,
      maxLotsAllowed: 1,
      totalRisk: riskAmount,
      maxTheoreticalLoss: riskAmount,
      maxProfit: r2((input.target - entryFill) * qty),
      riskRewardRatio: rr,
      capitalRequired: r2(entryFill * qty),
      riskPercent: riskConfig.accountCapital > 0 ? r2((riskAmount / riskConfig.accountCapital) * 100) : 0,
      breakevens: [entryFill],
      reasons: [],
      warnings: ["Swing-V1 Mode B ₹10,000 delivery paper trade"],
      humanReasons: [],
    };

    const legs: PaperTradeLeg[] = [
      {
        side: "BUY",
        type: "CE",
        instrumentKind: "EQUITY",
        strike: 0,
        entryLtp: input.referenceEntry,
        entryFillPrice: entryFill,
        entryFillSource: "LTP_FALLBACK",
        currentPrice: entryFill,
        exitPrice: null,
        instrumentKey: input.instrumentKey ?? null,
      },
    ];

    const tradeId = generateId();
    const trade: PaperTrade = {
      id: tradeId,
      status: "OPEN",
      index: sym,
      instrumentType: "STOCK",
      symbol: sym,
      strategy: "Swing-V1 Mode B",
      signalDate: input.signalDate,
      maxExitDate: input.maxExitDate,
      breakevenTrigger: input.breakevenTrigger,
      breakevenTriggered: false,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      signalTimestamp: now.toISOString(),
      entryTimestamp: now.toISOString(),
      exitTimestamp: null,
      expiry: input.maxExitDate,
      legs,
      entryPrice: entryFill,
      currentPrice: entryFill,
      exitPrice: null,
      quantity: qty,
      lots: 1,
      lotSize: qty,
      stopLoss: input.stopLoss,
      target1: input.target,
      target2: input.target,
      realizedPnL: null,
      grossPnL: null,
      transactionCosts: null,
      unrealizedPnL: 0,
      maxProfit: r2((input.target - entryFill) * qty),
      maxLoss: riskAmount,
      exitReason: null,
      targetReached: null,
      recommendationScore: input.score,
      confidence: 70,
      riskAmount,
      riskReward: rr,
      marketDataTimestamp: now.toISOString(),
      marketDataSource: input.marketDataSource ?? "UPSTOX_LIVE",
      opportunityId: input.opportunityId ?? null,
      executionMode: "PAPER",
      monitoring: { status: "OK", lastValidQuoteAt: now.toISOString(), reason: null },
      riskConfigSnapshot: riskConfig,
      riskAssessmentSnapshot: riskAssessment,
    };
    trade.unrealizedPnL = this.markToMarket(trade);

    validateTransition("PENDING", "OPEN");
    const snapshotTrades = structuredClone(this.trades);
    const snapshotEvents = structuredClone(this.events);
    this.trades.push(trade);
    this.events.push({
      timestamp: now.toISOString(),
      tradeId,
      event: "PAPER_TRADE_OPENED",
      marketDataTimestamp: trade.marketDataTimestamp,
      price: entryFill,
      reason: `Swing-V1 Mode B EOD paper trade opened (${input.setupType} on ${input.signalDate})`,
      details: {
        legs: structuredClone(legs),
        quantity: qty,
        totalRisk: riskAmount,
        setupType: input.setupType,
        signalDate: input.signalDate,
        maxExitDate: input.maxExitDate,
      },
    });

    const err = this.persist();
    if (err) {
      this.rollbackToSnapshot(snapshotTrades, snapshotEvents);
      return { created: false, trade: null, reason: `LEDGER_WRITE_FAILED: ${err}` };
    }
    return { created: true, trade, reason: "PAPER_TRADE_OPENED" };
  }

  /**
   * Evaluates OPEN Swing-V1 Mode B stock trades against latest LIVE/EOD quotes/bars:
   * triggers +1.5R breakeven stop move, closes on Stop Loss, Target, or 15-day max hold,
   * and applies Upstox equity delivery round-trip transaction costs.
   */
  public evaluateOpenSwingTrades(
    quotesBySymbol: Record<string, { price: number; open?: number; high?: number; low?: number; source: string }>,
    now: Date = new Date(),
  ): PaperTrade[] {
    const updated: PaperTrade[] = [];
    const todayYmd = istDay(now);
    let changed = false;

    const snapshotTrades = structuredClone(this.trades);
    const snapshotEvents = structuredClone(this.events);

    for (const trade of this.trades) {
      if (trade.status !== "OPEN") continue;
      // Swing-V1 only: lab intraday stock trades are stepped on 5m bars by evaluateOpenLabStockTrades, never by these
      // long-only delivery rules (a SHORT's stop sits above entry, so `low <= stop` would close it at once).
      if (trade.strategy !== "Swing-V1 Mode B") continue;

      const sym = (trade.symbol ?? trade.index).toUpperCase();
      const q = quotesBySymbol[sym];
      if (!q || (q.source !== "LIVE" && q.source !== "END_OF_DAY") || !Number.isFinite(q.price) || q.price <= 0) {
        continue;
      }

      const leg = trade.legs[0];
      if (!leg) continue;

      leg.currentPrice = q.price;
      trade.currentPrice = q.price;
      trade.unrealizedPnL = this.markToMarket(trade);
      trade.updatedAt = now.toISOString();
      trade.marketDataTimestamp = now.toISOString();
      trade.monitoring = { status: "OK", lastValidQuoteAt: now.toISOString(), reason: null };
      changed = true;

      // Never trigger SL/Target/Time-exit on the same Day 0 EOD signal bar.
      if (trade.signalDate && todayYmd <= trade.signalDate) {
        updated.push(trade);
        continue;
      }

      const openPx = typeof q.open === "number" && Number.isFinite(q.open) && q.open > 0 ? q.open : q.price;
      const highPx = typeof q.high === "number" && Number.isFinite(q.high) && q.high > 0 ? Math.max(q.high, q.price) : q.price;
      const lowPx = typeof q.low === "number" && Number.isFinite(q.low) && q.low > 0 ? Math.min(q.low, q.price) : q.price;

      if (!trade.breakevenTriggered && trade.breakevenTrigger && highPx >= trade.breakevenTrigger) {
        trade.breakevenTriggered = true;
        trade.stopLoss = Math.max(trade.stopLoss, trade.entryPrice);
      }

      const holdingDays = this.countTradingDaysHeld(trade.signalDate, todayYmd);
      const maxHoldReached = (trade.maxExitDate != null && todayYmd >= trade.maxExitDate) || holdingDays >= 15;
      const slippageMult = 1 - 0.0005;

      let nextStatus: PaperTradeStatus | null = null;
      let exitReason: PaperTrade["exitReason"] = null;
      let exitFill = q.price;

      if (lowPx <= trade.stopLoss) {
        nextStatus = "STOPPED_OUT";
        exitReason = "STOP_LOSS";
        exitFill = r2(Math.min(openPx, trade.stopLoss) * slippageMult);
      } else if (highPx >= trade.target1) {
        nextStatus = "TARGET_HIT";
        exitReason = "TARGET";
        trade.targetReached = 1;
        exitFill = r2(Math.max(openPx, trade.target1));
      } else if (maxHoldReached) {
        nextStatus = "CLOSED";
        exitReason = "EXPIRY";
        exitFill = r2(q.price * slippageMult);
      }

      if (nextStatus !== null) {
        validateTransition(trade.status, nextStatus);
        trade.status = nextStatus;
        trade.exitReason = exitReason;
        trade.exitTimestamp = now.toISOString();
        leg.exitPrice = exitFill;
        // The exit is a verified quote (the loop above accepts only LIVE or END_OF_DAY), not a fallback mark.
        leg.exitFillSource = "MARKET_QUOTE";
        trade.exitPrice = exitFill;

        const gross = calculateTradePnL(trade.legs, trade.quantity, true).pnl;
        const costs = deliveryCostsAsTradeCosts(leg.entryFillPrice, exitFill, trade.quantity);
        trade.grossPnL = gross;
        trade.transactionCosts = costs;
        trade.realizedPnL = r2(gross - costs.totalCosts);
        trade.unrealizedPnL = 0;

        this.events.push({
          timestamp: now.toISOString(),
          tradeId: trade.id,
          event: "PAPER_TRADE_EXITED",
          marketDataTimestamp: trade.marketDataTimestamp,
          price: exitFill,
          reason: `Swing-V1 Mode B exited via ${exitReason}${maxHoldReached ? ` (15-day max hold / ${holdingDays}d)` : ""}`,
          details: {
            realizedPnL: trade.realizedPnL,
            grossPnL: gross,
            costs: costs.totalCosts,
            exitPrice: exitFill,
            holdingDays,
            breakevenTriggered: trade.breakevenTriggered ?? false,
          },
        });
      }

      updated.push(trade);
    }

    if (changed) {
      const err = this.persist();
      if (err) {
        this.rollbackToSnapshot(snapshotTrades, snapshotEvents);
        return [];
      }
    }
    return updated;
  }

  /**
   * Opens a Lab Stocks Intraday paper position. Sizing and levels come from lab/stocks.ts; this method enforces the ledger
   * rules: at most STOCK_MAX_OPEN open lab stock positions, one per symbol, and no repeat of the same signal bar.
   */
  public openLabStockTrade(
    input: {
      symbol: string;
      instrumentKey?: string | null;
      direction: "LONG" | "SHORT";
      signalTime: string;
      entry: number;
      stop: number;
      target: number;
      atr: number;
      riskPerShare: number;
      quantity: number;
      score: number;
      opportunityId?: string | null;
    },
    now: Date = new Date(),
  ): { created: boolean; trade: PaperTrade | null; reason: string } {
    if (this.blocked) {
      return { created: false, trade: null, reason: `LEDGER_UNAVAILABLE: ${this.blocked}` };
    }
    const sym = input.symbol.trim().toUpperCase();
    const s = input.direction === "LONG" ? 1 : -1;
    if (!sym || !(input.entry > 0) || !(input.quantity >= 1) || !(input.riskPerShare > 0)) {
      return { created: false, trade: null, reason: "INVALID_LAB_STOCK_INPUT: symbol, entry, quantity or risk invalid" };
    }
    if (!(s * (input.entry - input.stop) > 0) || !(s * (input.target - input.entry) > 0)) {
      return { created: false, trade: null, reason: "INVALID_LAB_STOCK_LEVELS: stop must sit on the loss side and target on the gain side" };
    }
    const open = this.trades.filter((t) => t.strategy === "Lab Stocks Intraday" && (t.status === "OPEN" || t.status === "PENDING"));
    if (open.length >= STOCK_MAX_OPEN) {
      return { created: false, trade: null, reason: `MAX_LAB_STOCK_POSITIONS: ${open.length} of ${STOCK_MAX_OPEN} already OPEN` };
    }
    if (open.some((t) => t.symbol === sym)) {
      return { created: false, trade: null, reason: `DUPLICATE_TRADE_PREVENTED: ${sym} already has an open lab stock position` };
    }
    const repeat = this.trades.find((t) => t.strategy === "Lab Stocks Intraday" && t.symbol === sym && t.labStock?.signalTime === input.signalTime);
    if (repeat) {
      return { created: false, trade: null, reason: `DUPLICATE_TRADE_PREVENTED: ${sym} signal ${input.signalTime} already traded (${repeat.id})` };
    }

    const entryFill = r2(input.entry * (1 + s * 0.0005));
    if (!(s * (entryFill - input.stop) > 0)) {
      return { created: false, trade: null, reason: "INVALID_LAB_STOCK_LEVELS: entry fill does not preserve positive risk" };
    }
    const qty = Math.round(input.quantity);
    const riskAmount = r2(Math.abs(entryFill - input.stop) * qty);
    const rr = r2(Math.abs(input.target - entryFill) / Math.abs(entryFill - input.stop));
    const day = istDay(now);
    const riskConfig = getRiskConfig(this.overrideConfig);
    const legs: PaperTradeLeg[] = [
      {
        side: input.direction === "LONG" ? "BUY" : "SELL",
        type: "CE",
        instrumentKind: "EQUITY",
        strike: 0,
        entryLtp: input.entry,
        entryFillPrice: entryFill,
        entryFillSource: "LTP_FALLBACK",
        currentPrice: entryFill,
        exitPrice: null,
        instrumentKey: input.instrumentKey ?? null,
      },
    ];
    const tradeId = generateId();
    const trade: PaperTrade = {
      id: tradeId,
      status: "OPEN",
      index: sym,
      instrumentType: "STOCK",
      symbol: sym,
      strategy: "Lab Stocks Intraday",
      strategyProfile: "lab-stocks-intraday",
      signalDate: day,
      maxExitDate: day,
      breakevenTrigger: null,
      breakevenTriggered: false,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      signalTimestamp: input.signalTime,
      entryTimestamp: now.toISOString(),
      exitTimestamp: null,
      expiry: day,
      legs,
      entryPrice: entryFill,
      currentPrice: entryFill,
      exitPrice: null,
      quantity: qty,
      lots: 1,
      lotSize: qty,
      stopLoss: input.stop,
      peakPrice: entryFill,
      // R is measured from the actual fill, so the 1R, 1.5R and trail levels match what was paid.
      labStock: { direction: input.direction, atr: input.atr, riskPerShare: r2(Math.abs(entryFill - input.stop)), signalTime: input.signalTime, stopKind: "INITIAL", lastBar: null },
      target1: input.target,
      target2: input.target,
      realizedPnL: null,
      grossPnL: null,
      transactionCosts: null,
      unrealizedPnL: 0,
      maxProfit: r2(Math.abs(input.target - entryFill) * qty),
      maxLoss: riskAmount,
      exitReason: null,
      targetReached: null,
      recommendationScore: input.score,
      confidence: 70,
      riskAmount,
      riskReward: rr,
      marketDataTimestamp: now.toISOString(),
      marketDataSource: "UPSTOX_LIVE",
      opportunityId: input.opportunityId ?? null,
      executionMode: "PAPER",
      monitoring: { status: "OK", lastValidQuoteAt: now.toISOString(), reason: null },
      riskConfigSnapshot: riskConfig,
      riskAssessmentSnapshot: {
        status: "APPROVED" as const,
        allowed: true,
        strategyAllowed: true,
        portfolioAllowed: true,
        index: "nifty" as UnderlyingId,
        lotSize: qty,
        entryPrice: entryFill,
        stopPrice: input.stop,
        targetPrice: input.target,
        riskPerUnit: r2(Math.abs(entryFill - input.stop)),
        riskPerLot: riskAmount,
        entryFill,
        quantity: qty,
        lots: 1,
        maxLotsAllowed: 1,
        totalRisk: riskAmount,
        maxTheoreticalLoss: riskAmount,
        maxProfit: r2(Math.abs(input.target - entryFill) * qty),
        riskRewardRatio: rr,
        capitalRequired: r2(entryFill * qty),
        riskPercent: riskConfig.accountCapital > 0 ? r2((riskAmount / riskConfig.accountCapital) * 100) : 0,
        breakevens: [entryFill],
        reasons: [],
        warnings: ["Lab Stocks Intraday paper position"],
        humanReasons: [],
      },
    };
    trade.unrealizedPnL = this.markToMarket(trade);

    validateTransition("PENDING", "OPEN");
    const snapshotTrades = structuredClone(this.trades);
    const snapshotEvents = structuredClone(this.events);
    this.trades.push(trade);
    this.events.push({
      timestamp: now.toISOString(),
      tradeId,
      event: "PAPER_TRADE_OPENED",
      marketDataTimestamp: trade.marketDataTimestamp,
      price: entryFill,
      reason: `Lab Stocks Intraday ${input.direction} opened on the ${input.signalTime} bar`,
      details: { quantity: qty, totalRisk: riskAmount, score: input.score },
    });
    const err = this.persist();
    if (err) {
      this.rollbackToSnapshot(snapshotTrades, snapshotEvents);
      return { created: false, trade: null, reason: `LEDGER_WRITE_FAILED: ${err}` };
    }
    return { created: true, trade, reason: "PAPER_TRADE_OPENED" };
  }

  /**
   * Steps open Lab Stocks Intraday positions by their latest completed 5m bar: breakeven and trailing stop, stop, target,
   * and the 15:15 IST square-off. A bar already applied (lastBar) is skipped, so repeated cycles are harmless.
   */
  public evaluateOpenLabStockTrades(barsBySymbol: Record<string, StockBar>, now: Date = new Date()): PaperTrade[] {
    const updated: PaperTrade[] = [];
    let changed = false;
    const snapshotTrades = structuredClone(this.trades);
    const snapshotEvents = structuredClone(this.events);

    for (const trade of this.trades) {
      if (trade.status !== "OPEN" || trade.strategy !== "Lab Stocks Intraday" || !trade.labStock) continue;
      const sym = (trade.symbol ?? trade.index).toUpperCase();
      const bar = barsBySymbol[sym];
      const leg = trade.legs[0];
      if (!bar || !leg || (trade.labStock.lastBar !== null && bar.timestamp <= trade.labStock.lastBar)) continue;

      const position: StockPosition = {
        direction: trade.labStock.direction,
        entry: trade.entryPrice,
        stop: trade.stopLoss,
        target: trade.target1,
        riskPerShare: trade.labStock.riskPerShare,
        atr: trade.labStock.atr,
        peak: trade.peakPrice ?? trade.entryPrice,
        stopKind: trade.labStock.stopKind,
      };
      const step = stepStockPosition(position, bar);
      trade.stopLoss = step.position.stop;
      trade.peakPrice = step.position.peak;
      trade.labStock = { ...trade.labStock, stopKind: step.position.stopKind, lastBar: bar.timestamp };
      leg.currentPrice = bar.close;
      trade.currentPrice = bar.close;
      trade.unrealizedPnL = this.markToMarket(trade);
      trade.updatedAt = now.toISOString();
      trade.marketDataTimestamp = now.toISOString();
      trade.monitoring = { status: "OK", lastValidQuoteAt: now.toISOString(), reason: null };
      changed = true;

      const exit = step.exit;
      if (exit) {
        const nextStatus: PaperTradeStatus = exit.reason === "TARGET" ? "TARGET_HIT" : exit.reason === "EOD_SQUARE_OFF" ? "CLOSED" : "STOPPED_OUT";
        validateTransition(trade.status, nextStatus);
        trade.status = nextStatus;
        trade.exitReason = exit.reason;
        trade.exitTimestamp = now.toISOString();
        if (exit.reason === "TARGET") trade.targetReached = 1;
        leg.exitPrice = exit.price;
        leg.exitFillSource = "MARKET_QUOTE";
        trade.exitPrice = exit.price;
        const gross = calculateTradePnL(trade.legs, trade.quantity, true).pnl;
        const c = stockChargeBreakdown(trade.labStock.direction, trade.entryPrice, exit.price, trade.quantity);
        trade.grossPnL = gross;
        trade.transactionCosts = {
          brokerage: c.brokerage,
          stt: c.stt,
          exchangeCharges: c.exchange,
          gst: c.gst,
          sebiCharges: c.sebi,
          stampDuty: c.stamp,
          dpCharge: 0,
          totalCosts: c.total,
        };
        trade.realizedPnL = r2(gross - c.total);
        trade.unrealizedPnL = 0;
        this.events.push({
          timestamp: now.toISOString(),
          tradeId: trade.id,
          event: "PAPER_TRADE_EXITED",
          marketDataTimestamp: trade.marketDataTimestamp,
          price: exit.price,
          reason: `Lab Stocks Intraday exited via ${exit.reason}`,
          details: { realizedPnL: trade.realizedPnL, grossPnL: gross, costs: c.total, exitPrice: exit.price },
        });
      }
      updated.push(trade);
    }

    if (changed) {
      const err = this.persist();
      if (err) {
        this.rollbackToSnapshot(snapshotTrades, snapshotEvents);
        return [];
      }
    }
    return updated;
  }

  /**
   * Revalues open paper trades against fresh market data and checks stops, targets, and expiry.
   *
   * A trade is only revalued, and a stop/target only evaluated, when the snapshot source is trusted AND every
   * leg has a positive quote. Otherwise the trade keeps its last verified value, is flagged STALE_QUOTES and no
   * stop/target decision is taken on guessed prices. Expiry is time-based and still applies.
   */
  // ok false means the ledger write failed: the change was rolled back and nothing was committed.
  public evaluateOpenTrades(snapshot: Snapshot, now: Date = new Date(), onlyExpiry?: string): EvaluateOpenTradesResult {
    const updated: PaperTrade[] = [];
    const riskConfig = getRiskConfig(this.overrideConfig);
    let changed = false;

    // Rollback needs only the trades this call can touch (copied lazily, below) and the events it appends.
    // Copying the whole ledger on every 60-second cycle was the RAM spike under the Render heap cap.
    const touchedBefore = new Map<string, PaperTrade>();
    const eventsBefore = this.events.length;

    const sourcesTrusted =
      this.sourceAcceptable(snapshot.sources.market.source) && this.sourceAcceptable(snapshot.sources.optionChain.source);
    // The breakeven floor's slippage sample: the last exec-v1.2 exits that recorded one.
    const beSamples = this.trades
      .filter((t) => t.filterVersion === EXEC_V1_2_FILTER_VERSION && typeof t.exitSlippageBps === "number" && Number.isFinite(t.exitSlippageBps))
      .map((t) => t.exitSlippageBps as number)
      .slice(-BE_SLIPPAGE_WINDOW);

    for (const trade of this.trades) {
      if (trade.status !== "OPEN") continue;
      if (trade.instrumentType === "STOCK" || trade.strategy === "Swing-V1 Mode B") continue;
      if (trade.index !== snapshot.index) continue;
      if (onlyExpiry !== undefined && trade.expiry !== onlyExpiry) continue; // priced from its own chain in another call
      if (!touchedBefore.has(trade.id)) touchedBefore.set(trade.id, structuredClone(trade));

      const expiryDate = expiryInstant(trade.expiry, isCommodityId(String(trade.index).toLowerCase()));
      const isExpiredNow = now.getTime() >= expiryDate.getTime();
      // Intraday option deadline: the 45-minute theta exit, or the session square-off. It is mandatory, so it is
      // applied even when no live quote is available (see closeAtDeadline below).
      const deadline = intradayTimeExit(trade, now);

      // Check Expiry First: transition to SETTLEMENT_PENDING without fabricated exit fills
      // or re-marking from later expiries. Settlement precedence is kept: an expired contract is never closed
      // at a guessed price. Before expiry, the intraday deadline (below) applies.
      if (isExpiredNow) {
        this.transitionToPendingSettlement(trade, now, false);
        changed = true;
        updated.push(trade);
        continue;
      }

      // Validate contract expiry identity: if snapshot is from a different expiry or missing expiry
      if (deadline && (!trade.expiry || !snapshot.expiry || snapshot.expiry !== trade.expiry)) {
        this.closeAtDeadline(trade, snapshot, now, riskConfig, deadline);
        updated.push(trade);
        changed = true;
        continue;
      }
      if (!trade.expiry || !snapshot.expiry || snapshot.expiry !== trade.expiry) {
        const reason = "Option chain expiry mismatch";
        if (trade.monitoring?.status !== "STALE_QUOTES") {
          this.events.push({
            timestamp: now.toISOString(),
            tradeId: trade.id,
            event: "PAPER_QUOTE_UNAVAILABLE",
            marketDataTimestamp: trade.marketDataTimestamp,
            price: trade.currentPrice,
            reason: `Position not revalued: ${reason}`,
            details: {
              tradeExpiry: trade.expiry,
              snapshotExpiry: snapshot.expiry,
              lastValidQuoteAt: trade.monitoring?.lastValidQuoteAt ?? null,
            },
          });
        }
        trade.monitoring = {
          status: "STALE_QUOTES",
          lastValidQuoteAt: trade.monitoring?.lastValidQuoteAt ?? trade.entryTimestamp,
          reason,
        };
        trade.updatedAt = now.toISOString();
        changed = true;
        updated.push(trade);
        continue;
      }

      const legQuoteMatches = trade.legs.map((leg) => matchLegQuote(snapshot, trade, leg));
      const legQuotes = legQuoteMatches.map((m) => m.quote);

      let quoteInvalidReason: string | null = null;
      const quotesValid = legQuotes.every((q, i) => {
        const leg = trade.legs[i];
        const match = legQuoteMatches[i];
        if (!q || !Number.isFinite(q.ltp) || q.ltp <= 0) {
          quoteInvalidReason = match.reason ?? "missing or zero quote on one or more legs";
          return false;
        }
        if (q.lastTradeTime !== undefined) {
          if (!q.lastTradeTime) {
            quoteInvalidReason = "missing exchange trade timestamp on one or more legs";
            return false;
          }
          const freshness = tradeFreshnessOf(q.lastTradeTime, now).freshness;
          if (freshness !== "LIVE") {
            quoteInvalidReason = `untrusted ${freshness} quote on one or more legs`;
            return false;
          }
        }
        if (leg.side === "BUY" && (q.bid == null || q.bid <= 0)) {
          quoteInvalidReason = "missing executable bid on long option leg";
          return false;
        }
        if (leg.side === "SELL" && (q.ask == null || q.ask <= 0)) {
          quoteInvalidReason = "missing executable ask on short option leg";
          return false;
        }
        return true;
      });

      // A lab stop is still checked on the last traded mark when only the quote is stale, inside the session. A stop must not
      // wait for a LIVE tick. Targets are not taken on that mark, and the trade is flagged STALE_QUOTES.
      const staleStopMark = !quotesValid && sourcesTrusted && isLabProfile(trade.strategyProfile) && inLabSession(now) &&
        legQuotes.every((q) => !!q && Number.isFinite(q.ltp) && q.ltp > 0);
      if (!sourcesTrusted || (!quotesValid && !staleStopMark)) {
        if (deadline) {
          // Untrusted source or invalid leg quotes never set the exit fill: the leg's last known mark does.
          this.closeAtDeadline(trade, undefined, now, riskConfig, deadline);
          updated.push(trade);
          changed = true;
          continue;
        }
        const reason = !sourcesTrusted
          ? `source not trusted (market ${snapshot.sources.market.source}, option chain ${snapshot.sources.optionChain.source})`
          : (quoteInvalidReason ?? "missing or zero quote on one or more legs");
        if (trade.monitoring?.status !== "STALE_QUOTES") {
          this.events.push({
            timestamp: now.toISOString(),
            tradeId: trade.id,
            event: "PAPER_QUOTE_UNAVAILABLE",
            marketDataTimestamp: trade.marketDataTimestamp,
            price: trade.currentPrice,
            reason: `Position not revalued: ${reason}`,
            details: { lastValidQuoteAt: trade.monitoring?.lastValidQuoteAt ?? null },
          });
        }
        trade.monitoring = { status: "STALE_QUOTES", lastValidQuoteAt: trade.monitoring?.lastValidQuoteAt ?? trade.entryTimestamp, reason };
        trade.updatedAt = now.toISOString();
        changed = true;
        updated.push(trade);
        continue;
      }

      // Update current leg prices from fresh snapshot using conservative executable side
      let currentNet = 0;
      trade.legs.forEach((leg, i) => {
        const currentPrice = leg.side === "BUY" ? (legQuotes[i]!.bid ?? legQuotes[i]!.ltp) : (legQuotes[i]!.ask ?? legQuotes[i]!.ltp);
        leg.currentPrice = currentPrice;
        if (leg.side === "BUY") currentNet += currentPrice;
        else currentNet -= currentPrice;
      });
      trade.currentPrice = Math.round(currentNet * 100) / 100;
      trade.unrealizedPnL = this.markToMarket(trade);
      trade.updatedAt = now.toISOString();
      trade.marketDataTimestamp = snapshot.sources.market.lastTradeTime ?? snapshot.sources.market.fetchedAt ?? now.toISOString();
      trade.monitoring = staleStopMark
        ? { status: "STALE_QUOTES", lastValidQuoteAt: trade.monitoring?.lastValidQuoteAt ?? trade.entryTimestamp, reason: `stop checked on last traded mark: ${quoteInvalidReason}` }
        : { status: "OK", lastValidQuoteAt: now.toISOString(), reason: null };
      changed = true;

      // Lab trades only: track the peak mark; once armed, the stop moves to entry and trails below the peak. The stop never
      // moves down. exec-v1 never trails.
      // Any lab stop moved off its initial level sits at least at the net breakeven (entry + round-trip charges + buffer), so a
      // breakeven exit is not a loss to charges. The post-entry manager (lab/postEntryManager.ts) adds the +0.6R net floor
      // and decides the profit-lock and momentum-fade exits.
      let netBreakeven: number | null = null;
      let manage: ManageDecision | null = null;
      if (isLabProfile(trade.strategyProfile)) {
        trade.peakPrice = Math.max(trade.peakPrice ?? trade.entryPrice, trade.currentPrice ?? trade.entryPrice);
        const rules = LAB_RULES[trade.strategyProfile];
        const roundTrip = tradeCostsFor(trade.legs, trade.quantity, (l) => l.entryFillPrice, this.costsFor(trade.index)).totalCosts;
        netBreakeven = netBreakevenStop(trade.entryPrice, roundTrip, trade.quantity, riskConfig.optionSlippagePercent / 100);
        const trailed = rules.runner ? runnerStop(trade.entryPrice, trade.peakPrice, rules) : labTrailStop(trade.entryPrice, trade.peakPrice, rules);
        if (trailed !== null && Math.max(trailed, netBreakeven) > trade.stopLoss) trade.stopLoss = Math.max(trailed, netBreakeven);
        // Fixed-exit lanes (focused ORB, NIFTY Confluence) run a fixed stop and target plus the EOD square-off: no profit-lock or
        // momentum-fade exits. Exec-V1 never reaches this branch.
        if (!(FIXED_EXIT_LAB_PROFILES as readonly string[]).includes(trade.strategyProfile ?? "")) {
          manage = this.manageLabTrade(trade, legQuotes[0] ?? null, netBreakeven, !rules.runner, now);
          trade.peakNetR = manage.peakNetR;
          if (manage.stopFloor !== null && manage.stopFloor > trade.stopLoss) trade.stopLoss = manage.stopFloor;
        }
      }

      // Options runner, Day 2+: an adverse gap at the open exits there, not after the stop has to catch a collapse (runner.ts).
      const runnerRules = isLabProfile(trade.strategyProfile) ? LAB_RULES[trade.strategyProfile].runner : null;
      if (runnerRules && trade.labRunner && trade.entryTimestamp &&
          runnerGapExit({ direction: trade.labRunner.direction, entryDay: istToday(new Date(trade.entryTimestamp)), atr: trade.labRunner.atr, prevClose: snapshot.prevClose, spot: snapshot.spot }, now, runnerRules)) {
        this.closeTrade(trade, "CLOSED", snapshot, now, riskConfig, false, "OVERNIGHT_GAP_EXIT");
        updated.push(trade);
        continue;
      }

      // exec-v1.2 Layer 3: track the peak net R. Once it arms the +0.6R floor, the stop moves to the net breakeven, with the
      // p75 of recent exit slippage (static fallback below 20 samples; the mode is logged once per trade).
      const execV12 = trade.filterVersion === EXEC_V1_2_FILTER_VERSION && !isLabProfile(trade.strategyProfile);
      const execNetR = trade.riskAmount > 0 && trade.unrealizedPnL !== null ? trade.unrealizedPnL / trade.riskAmount : null;
      if (execV12 && execNetR !== null) trade.peakNetR = Math.max(trade.peakNetR ?? execNetR, execNetR);
      if (execV12 && beFloorArmed(trade.peakNetR)) {
        const be = breakevenSlippage(beSamples, riskConfig.optionSlippagePercent / 100);
        if (!beModeLogged.has(trade.id)) {
          beModeLogged.add(trade.id);
          logEvent("info", "BE_FLOOR_MODE", { tradeId: trade.id, mode: be.mode, samples: beSamples.length });
        }
        const roundTrip = tradeCostsFor(trade.legs, trade.quantity, (l) => l.entryFillPrice, this.costsFor(trade.index)).totalCosts;
        const floor = netBreakevenStop(trade.entryPrice, roundTrip, trade.quantity, be.fraction, 0);
        if (floor > trade.stopLoss) trade.stopLoss = floor;
      }

      // exec-v1.2 Layer 2: the hard premium brake, on the current mark, before the stop and the target.
      if (trade.filterVersion === EXEC_V1_2_FILTER_VERSION && !isLabProfile(trade.strategyProfile) &&
          hardPremiumStopHit({ entryPrice: trade.entryPrice, currentPrice: trade.currentPrice, expiryToday: isExpiryToday(trade.expiry, now) })) {
        this.closeTrade(trade, "STOPPED_OUT", snapshot, now, riskConfig, false, "PREMIUM_STOP");
        updated.push(trade);
        continue;
      }

      // Check Stop Loss
      // For Long / Debit: currentNet <= stopLoss
      // For Short / Credit: currentNet >= stopLoss
      const isCredit = trade.entryPrice < 0;
      const hitStop = isCredit ? trade.currentPrice >= trade.stopLoss : trade.currentPrice <= trade.stopLoss;

      if (hitStop) {
        if (staleStopMark) {
          this.events.push({
            timestamp: now.toISOString(), tradeId: trade.id, event: "PAPER_STOP_ON_STALE_MARK", marketDataTimestamp: trade.marketDataTimestamp,
            price: trade.currentPrice, reason: `Stop hit on the last traded mark, quote stale: ${quoteInvalidReason}`,
            details: { lastValidQuoteAt: trade.monitoring?.lastValidQuoteAt ?? null },
          });
        }
        // A lab stop that moved above its initial level exits as a trailing or breakeven stop.
        const movedStop = (isLabProfile(trade.strategyProfile) || execV12) && trade.stopLoss >= trade.entryPrice;
        const label = !movedStop ? undefined : execV12 ? "BREAKEVEN_STOP" : trade.stopLoss > (netBreakeven ?? trade.entryPrice) ? "TRAILING_SL" : "BREAKEVEN_STOP";
        this.closeTrade(trade, "STOPPED_OUT", snapshot, now, riskConfig, false, label);
        updated.push(trade);
        continue;
      }

      // Check Targets (not on a stale mark). The options runner has no fixed Target 1: its trail is the only upside exit.
      const hasFixedTarget = !(isLabProfile(trade.strategyProfile) && LAB_RULES[trade.strategyProfile].runner);
      const hitTarget1 = hasFixedTarget && !staleStopMark && (isCredit ? trade.currentPrice <= trade.target1 : trade.currentPrice >= trade.target1);
      if (hitTarget1) {
        trade.targetReached = 1;
        this.closeTrade(trade, "TARGET_HIT", snapshot, now, riskConfig, false);
        updated.push(trade);
        continue;
      }

      // exec-v1.2 profit lock and TIME_STOP: after the stop and target, never on a stale mark.
      if (execV12 && !staleStopMark) {
        const istMinute = istMinutes(now).minutes;
        if (profitLockHit({ peakNetR: trade.peakNetR ?? null, netR: execNetR, istMinute })) {
          this.closeTrade(trade, "CLOSED", snapshot, now, riskConfig, false, "PROFIT_LOCK_EXIT");
          updated.push(trade);
          continue;
        }
        const atr = momentumFor(String(trade.index), now)?.atr ?? null;
        const elapsedMs = trade.entryTimestamp ? now.getTime() - new Date(trade.entryTimestamp).getTime() : -1;
        // Fail-safe: no usable ATR means TIME_STOP cannot be measured, so the pre-D1 45-minute exit applies unconditionally.
        if (atrNullTimeExitHit({ elapsedMs, atr })) {
          logEvent("warn", "EXIT_REASON", { tradeId: trade.id, index: trade.index, exit_reason: "TIME_STOP_ATR_NULL", elapsedMin: Math.round(elapsedMs / 60_000) });
          this.closeTrade(trade, "CLOSED", snapshot, now, riskConfig, false, "TIME_EXIT_45M");
          updated.push(trade);
          continue;
        }
        const reachability = t1Reachability({
          atr,
          minutesLeft: EXEC_V1_2_SQUARE_OFF_MIN - istMinute,
          target1: trade.target1, currentPrice: trade.currentPrice, delta: legQuotes[0]?.delta ?? null,
        });
        if (timeStopHit({ elapsedMs, netR: execNetR, reachability, beFloorActive: beFloorArmed(trade.peakNetR) })) {
          this.closeTrade(trade, "CLOSED", snapshot, now, riskConfig, false, "TIME_STOP");
          updated.push(trade);
          continue;
        }
      }

      // Post-entry manager exits (lab only, never on a stale mark): after the stop and target, before the time exits.
      if (manage && manage.action !== "HOLD" && !staleStopMark) {
        this.events.push({
          timestamp: now.toISOString(), tradeId: trade.id, event: "PAPER_TARGET_CHECK", marketDataTimestamp: trade.marketDataTimestamp,
          price: trade.currentPrice, reason: `${manage.action}: ${manage.detail}`, details: { peakNetR: manage.peakNetR },
        });
        this.closeTrade(trade, "CLOSED", snapshot, now, riskConfig, false, manage.action);
        updated.push(trade);
        continue;
      }

      // Intraday option time exits (only reached here: stop and target are decided first at the same mark).
      const timeExit = intradayTimeExit(trade, now);
      if (timeExit) {
        this.closeTrade(trade, "CLOSED", snapshot, now, riskConfig, false, timeExit);
        updated.push(trade);
        continue;
      }

      updated.push(trade);
    }

    if (changed) {
      const err = this.persist();
      if (err) {
        // Put back the pre-call copies of the touched trades and drop the events this call appended.
        // Trades for other indices are never copied and keep their object identity.
        this.trades = this.trades.map((t) => touchedBefore.get(t.id) ?? t);
        this.events.splice(eventsBefore);
        const error = `LEDGER_PERSIST_FAILED: ${err}`;
        return { ok: false, error, trades: this.trades.filter((t) => t.status === "OPEN" && t.index === snapshot.index) };
      }
    }
    return { ok: true, trades: updated };
  }

  // Inputs for the post-entry manager from the current mark: net R, 5m momentum, and (lanes with a fixed intraday T1) the
  // underlying move T1 still needs, through the option delta, against the expected move left until 15:15 IST.
  private manageLabTrade(trade: PaperTrade, quote: Quote | null, netBreakeven: number, fixedIntradayT1: boolean, now: Date): ManageDecision {
    const leg = trade.legs[0];
    const direction = trade.labRunner?.direction ?? (leg?.type === "PE" ? "SHORT" : "LONG");
    const netR = trade.riskAmount > 0 && trade.unrealizedPnL !== null ? trade.unrealizedPnL / trade.riskAmount : null;
    const momentum = momentumFor(String(trade.index), now);
    let t1: ManageInput["t1"] = null;
    if (fixedIntradayT1 && trade.entryTimestamp) {
      const delta = quote?.delta != null && Math.abs(quote.delta) >= 0.05 ? Math.abs(quote.delta) : null;
      const left = SESSION_EXIT_MIN - istMinutes(now).minutes;
      t1 = {
        requiredMove: delta !== null && trade.currentPrice !== null ? Math.max(0, trade.target1 - trade.currentPrice) / delta : null,
        expectedRemainingMove: momentum?.atr ? expectedRemainingMove(momentum.atr, left) : null,
        elapsedFraction: elapsedFraction(new Date(trade.entryTimestamp), now),
      };
    }
    return managePosition({ direction, netR, peakNetR: trade.peakNetR ?? null, netBreakeven, momentum, t1 });
  }

  /**
   * Closes an open paper trade with exit fill spread/slippage and modeled transaction costs.
   * realizedPnL is NET of costs; grossPnL and transactionCosts are stored so it can be reconciled.
   */
  public closeTrade(
    trade: PaperTrade,
    reason: PaperTradeStatus,
    snapshot?: Snapshot,
    now: Date = new Date(),
    config: RiskConfig = getRiskConfig(this.overrideConfig),
    shouldPersist = true,
    exitOverride?: ExitReason,
  ): PaperTrade {
    const snapshotTrades = structuredClone(this.trades);
    const snapshotEvents = structuredClone(this.events);

    validateTransition(trade.status, reason);

    trade.status = reason;
    trade.exitReason = exitOverride ??
      (reason === "TARGET_HIT" ? "TARGET" : reason === "STOPPED_OUT" ? "STOP_LOSS" : reason === "EXPIRED" ? "EXPIRY" : "MANUAL_CLOSE");
    trade.exitTimestamp = now.toISOString();
    trade.updatedAt = now.toISOString();

    let exitNet = 0;
    const exitSources: FillPriceSource[] = [];

    // Contract identity validation: snapshot must match trade underlying and expiry to be used for quote fills
    let validSnapshot: Snapshot | undefined = snapshot;
    if (snapshot) {
      if (snapshot.index !== trade.index || !snapshot.expiry || !trade.expiry || snapshot.expiry !== trade.expiry) {
        validSnapshot = undefined;
      }
    }

    // Exit slippage vs the book's reference side (bid for a long leg, ask for a short). Null unless every leg had one.
    let slipCost = 0;
    let refTotal = 0;
    let slipKnown = true;
    for (const leg of trade.legs) {
      let quote: Quote | undefined = undefined;
      if (validSnapshot) {
        const match = matchLegQuote(validSnapshot, trade, leg);
        quote = match.quote;
      }
      const fill = calculateExitFill(leg, quote, config.optionSlippagePercent, trade.quantity);
      const ref = leg.side === "BUY" ? quote?.bid : quote?.ask;
      if (ref && ref > 0) {
        slipCost += leg.side === "BUY" ? ref - fill.fillPrice : fill.fillPrice - ref;
        refTotal += ref;
      } else {
        slipKnown = false;
      }
      // Telemetry only on close: an exit is never refused, it records the book gap beside the fill.
      leg.exitSmartFill = simulateSmartFill({
        action: "CLOSE", legSide: leg.side, quote: quote ? { bid: quote.bid ?? null, ask: quote.ask ?? null } : undefined,
        depth: quote?.depth, qty: trade.quantity, maxEntry: null,
      }).record;
      leg.exitPrice = fill.fillPrice;
      leg.exitFillSource = fill.source;
      exitSources.push(fill.source);
      if (leg.side === "BUY") exitNet += fill.fillPrice;
      else exitNet -= fill.fillPrice;
    }

    trade.exitSlippageBps = slipKnown && refTotal > 0 ? Math.round((slipCost / refTotal) * 10000 * 100) / 100 : null;
    trade.exitPrice = Math.round(exitNet * 100) / 100;
    const gross = calculateTradePnL(trade.legs, trade.quantity, true).pnl;
    const costs =
      (trade.instrumentType === "STOCK" || trade.strategy === "Swing-V1 Mode B") && trade.legs[0]
        ? deliveryCostsAsTradeCosts(trade.legs[0].entryFillPrice, trade.legs[0].exitPrice ?? trade.legs[0].entryFillPrice, trade.quantity)
        : tradeCostsFor(trade.legs, trade.quantity, (l) => l.exitPrice ?? l.entryFillPrice, this.costsFor(trade.index));
    trade.grossPnL = gross;
    trade.transactionCosts = costs;
    trade.realizedPnL = r2(gross - costs.totalCosts);
    trade.unrealizedPnL = 0;

    const eventName = reason === "EXPIRED" ? "PAPER_TRADE_EXPIRED" : "PAPER_TRADE_EXITED";
    this.events.push({
      timestamp: now.toISOString(),
      tradeId: trade.id,
      event: eventName,
      marketDataTimestamp: validSnapshot?.sources.market.lastTradeTime ?? validSnapshot?.sources.market.fetchedAt ?? trade.marketDataTimestamp ?? now.toISOString(),
      price: trade.exitPrice,
      reason: `Trade exited via ${trade.exitReason}`,
      details: {
        realizedPnL: trade.realizedPnL,
        grossPnL: gross,
        costs: costs.totalCosts,
        exitPrice: trade.exitPrice,
        exitFillSources: exitSources,
        exitQuoteVerified: exitSources.every((s) => s !== "LTP_FALLBACK"),
      },
    });

    if (shouldPersist) {
      const err = this.persist();
      if (err) {
        this.rollbackToSnapshot(snapshotTrades, snapshotEvents);
        throw new Error(`LEDGER_PERSIST_FAILED: ${err}`);
      }
    }
    return trade;
  }

  // Closes an intraday option trade at its deadline. The snapshot is used only when its contract identity matches
  // (closeTrade checks that). Otherwise the exit fill is the leg's last known mark, recorded as LTP_FALLBACK.
  private closeAtDeadline(
    trade: PaperTrade,
    snapshot: Snapshot | undefined,
    now: Date,
    riskConfig: RiskConfig,
    deadline: ExitReason,
  ): void {
    this.closeTrade(trade, "CLOSED", snapshot, now, riskConfig, false, deadline);
  }

  /**
   * Closes OPEN intraday option trades past their deadline when no snapshot for their underlying arrived this cycle.
   * Each one closes at its last known mark with the standard cost accounting. Returns how many closed.
   */
  // One failing trade does not stop the sweep: its error is returned and the others still close.
  public closeDeadlineTrades(now: Date = new Date()): { closed: number; errors: string[] } {
    const riskConfig = getRiskConfig(this.overrideConfig);
    let closed = 0;
    const errors: string[] = [];
    for (const id of this.trades.filter((t) => t.status === "OPEN").map((t) => t.id)) {
      // Re-read by id every time: a rolled-back persist replaces the trade objects, so a held reference goes stale.
      const trade = this.getTrade(id);
      if (!trade || trade.status !== "OPEN") continue;
      if (trade.instrumentType === "STOCK" || trade.strategy === "Swing-V1 Mode B") continue;
      const deadline = intradayTimeExit(trade, now);
      if (!deadline) continue;
      try {
        this.closeTrade(trade, "CLOSED", undefined, now, riskConfig, true, deadline);
        closed++;
      } catch (e) {
        errors.push(`${id}: ${(e as Error).message}`);
      }
    }
    return { closed, errors };
  }

  // Records the opportunity link on a trade opened before its opportunity existed (the swing path creates the record after the fill).
  public linkTradeToOpportunity(tradeId: string, opportunityId: string): boolean {
    const trade = this.getTrade(tradeId);
    if (!trade) return false;
    if (trade.opportunityId === opportunityId) return true;
    const previous = trade.opportunityId ?? null;
    trade.opportunityId = opportunityId;
    if (this.persist()) {
      trade.opportunityId = previous;
      return false;
    }
    return true;
  }

  /**
   * Transitions an open trade whose expiry has passed into SETTLEMENT_PENDING.
   * No exit fill, no fabricated LTP or intrinsic fallback, no capital release.
   */
  public transitionToPendingSettlement(
    trade: PaperTrade,
    now: Date = new Date(),
    shouldPersist = true,
  ): PaperTrade {
    const snapshotTrades = structuredClone(this.trades);
    const snapshotEvents = structuredClone(this.events);

    validateTransition(trade.status, "SETTLEMENT_PENDING");
    trade.status = "SETTLEMENT_PENDING";
    trade.updatedAt = now.toISOString();
    trade.exitPrice = null;
    trade.exitTimestamp = null;
    trade.realizedPnL = null;
    for (const leg of trade.legs) {
      leg.exitPrice = null;
      leg.exitFillSource = null;
    }
    this.events.push({
      timestamp: now.toISOString(),
      tradeId: trade.id,
      event: "PAPER_TRADE_SETTLEMENT_PENDING",
      marketDataTimestamp: trade.marketDataTimestamp,
      price: null,
      reason: `Trade expired at ${trade.expiry}; pending authoritative exchange settlement`,
      details: {
        expiry: trade.expiry,
        index: trade.index,
        strategy: trade.strategy,
        riskAmountReserved: trade.riskAmount,
      },
    });

    if (shouldPersist) {
      const err = this.persist();
      if (err) {
        this.rollbackToSnapshot(snapshotTrades, snapshotEvents);
        throw new Error(`LEDGER_PERSIST_FAILED: ${err}`);
      }
    }
    return trade;
  }

  /**
   * Reconciles expired options against authoritative official settlement Bhavcopy records.
   * Matches the exact 5-tuple: (TradDt, TckrSymb, XpryDt, StrkPric, OptnTp).
   * Transitions to SETTLED_VERIFIED on valid match, or SETTLEMENT_UNVERIFIED on missing/ambiguous data.
   * Never fabricates fallback prices. Idempotent: already settled trades are unchanged.
   */
  public settlePendingTrades(
    tradeDate: string,
    options: {
      storageDir?: string;
      now?: Date;
      overrideCosts?: TransactionCostConfig;
    } = {},
  ): {
    settled: PaperTrade[];
    unverified: PaperTrade[];
    errors: string[];
  } {
    const now = options.now ?? new Date();
    const storageDir = options.storageDir ?? DEFAULT_SETTLEMENT_DIR;
    const errors: string[] = [];
    const settled: PaperTrade[] = [];
    const unverified: PaperTrade[] = [];

    if (!isValidDateFormat(tradeDate)) {
      errors.push(`INVALID_TRADE_DATE: ${tradeDate}`);
      return { settled, unverified, errors };
    }

    const eligible = this.trades.filter(
      (t) =>
        t.instrumentType !== "STOCK" &&
        t.strategy !== "Swing-V1 Mode B" &&
        (t.status === "SETTLEMENT_PENDING" || t.status === "SETTLEMENT_UNVERIFIED") &&
        t.expiry.slice(0, 10) === tradeDate,
    );

    if (eligible.length === 0) {
      return { settled, unverified, errors };
    }

    const snapshotTrades = structuredClone(this.trades);
    const snapshotEvents = structuredClone(this.events);

    const metadata = loadMetadata(storageDir, tradeDate);
    if (!metadata || (metadata.status !== "SUCCESS" && metadata.status !== "IDEMPOTENT_NOOP")) {
      const reason = !metadata
        ? `No settlement metadata found for trade date ${tradeDate}`
        : `Settlement dataset has non-authoritative status: ${metadata.status}`;
      errors.push(reason);

      for (const trade of eligible) {
        if (trade.status === "SETTLEMENT_PENDING") {
          validateTransition(trade.status, "SETTLEMENT_UNVERIFIED");
          trade.status = "SETTLEMENT_UNVERIFIED";
          trade.updatedAt = now.toISOString();
          trade.settlement = {
            settledAt: now.toISOString(),
            tradeDate,
            archiveHash: metadata?.archiveHash ?? "",
            csvHash: metadata?.csvHash ?? "",
            sourceFile: metadata?.sourceFilename ?? "",
            costVerificationStatus: "UNVERIFIED_MISSING_EXERCISE_SPECIFICATION",
            legs: [],
            unverifiedReason: reason,
          };
          this.events.push({
            timestamp: now.toISOString(),
            tradeId: trade.id,
            event: "PAPER_TRADE_SETTLEMENT_UNVERIFIED",
            marketDataTimestamp: trade.marketDataTimestamp,
            price: null,
            reason,
            details: { tradeDate, status: metadata?.status ?? "MISSING" },
          });
          unverified.push(trade);
        } else {
          unverified.push(trade);
        }
      }
      const err = this.persist();
      if (err) {
        this.rollbackToSnapshot(snapshotTrades, snapshotEvents);
        errors.push(`LEDGER_PERSIST_FAILED: ${err}`);
        return { settled: [], unverified: [], errors };
      }
      return { settled, unverified, errors };
    }

    const allRecords = listSettlementRecords(tradeDate, { storageDir });
    let changed = false;

    for (const trade of eligible) {
      const sym = trade.index.toUpperCase();
      if (sym !== "NIFTY" && sym !== "BANKNIFTY") {
        errors.push(`Unsupported settlement index: ${trade.index}`);
        continue;
      }
      const symbol = sym as SupportedSettlementSymbol;
      const expiryDate = trade.expiry.slice(0, 10);

      let tradeEligible = true;
      let failureReason: string | null = null;
      const legRecords: SettlementRecord[] = [];

      for (const leg of trade.legs) {
        const key: SettlementContractKey = {
          tradeDate,
          symbol,
          expiryDate,
          strikePrice: leg.strike,
          optionType: leg.type,
        };
        const targetKey = buildContractKey(key);
        const matching = allRecords.filter((r) => buildContractKey(r) === targetKey);

        if (matching.length === 0) {
          tradeEligible = false;
          failureReason = `Missing settlement record for contract ${targetKey}`;
          break;
        }
        if (matching.length > 1) {
          tradeEligible = false;
          failureReason = `Ambiguous multiple settlement records found for ${targetKey}`;
          break;
        }

        const rec = matching[0];
        if (typeof rec.settlementPrice !== "number" || !Number.isFinite(rec.settlementPrice) || rec.settlementPrice < 0) {
          tradeEligible = false;
          failureReason = `Invalid settlement price (${rec.settlementPrice}) for contract ${targetKey}`;
          break;
        }

        legRecords.push(rec);
      }

      if (!tradeEligible || legRecords.length !== trade.legs.length) {
        const reason = failureReason ?? `Failed contract matching for trade ${trade.id}`;
        errors.push(reason);

        if (trade.status === "SETTLEMENT_PENDING") {
          validateTransition(trade.status, "SETTLEMENT_UNVERIFIED");
          trade.status = "SETTLEMENT_UNVERIFIED";
          trade.updatedAt = now.toISOString();
          trade.settlement = {
            settledAt: now.toISOString(),
            tradeDate,
            archiveHash: metadata.archiveHash,
            csvHash: metadata.csvHash,
            sourceFile: metadata.sourceFilename,
            costVerificationStatus: "UNVERIFIED_MISSING_EXERCISE_SPECIFICATION",
            legs: [],
            unverifiedReason: reason,
          };
          this.events.push({
            timestamp: now.toISOString(),
            tradeId: trade.id,
            event: "PAPER_TRADE_SETTLEMENT_UNVERIFIED",
            marketDataTimestamp: trade.marketDataTimestamp,
            price: null,
            reason,
            details: { tradeDate, failureReason: reason },
          });
          unverified.push(trade);
          changed = true;
        } else {
          unverified.push(trade);
        }
        continue;
      }

      // Valid match for all legs! Calculate settlement exit fills.
      let exitNet = 0;
      let hasAdvisoryDiscrepancy = false;
      const settlementLegs: PaperTradeSettlementMetadata["legs"] = [];

      for (let i = 0; i < trade.legs.length; i++) {
        const leg = trade.legs[i];
        const rec = legRecords[i];
        leg.exitPrice = rec.settlementPrice;
        leg.exitFillSource = "EXCHANGE_SETTLEMENT";

        if (leg.side === "BUY") exitNet += rec.settlementPrice;
        else exitNet -= rec.settlementPrice;

        if (rec.discrepancyFlag) hasAdvisoryDiscrepancy = true;

        settlementLegs.push({
          strike: leg.strike,
          type: leg.type,
          settlementPrice: rec.settlementPrice,
          underlyingSettlementPrice: rec.underlyingSettlementPrice,
          intrinsicValue: rec.intrinsicValue,
          discrepancyFlag: rec.discrepancyFlag,
        });
      }

      trade.exitPrice = r2(exitNet);
      trade.exitTimestamp = now.toISOString();
      trade.exitReason = "SETTLEMENT";
      trade.updatedAt = now.toISOString();

      const gross = calculateTradePnL(trade.legs, trade.quantity, true).pnl;
      const costConfig = options.overrideCosts ?? this.costs;
      const costs = tradeCostsFor(trade.legs, trade.quantity, (l) => l.exitPrice ?? l.entryFillPrice, costConfig);

      trade.grossPnL = gross;
      trade.transactionCosts = costs;
      trade.realizedPnL = r2(gross - costs.totalCosts);
      trade.unrealizedPnL = 0;

      validateTransition(trade.status, "SETTLED_VERIFIED");
      trade.status = "SETTLED_VERIFIED";

      trade.settlement = {
        settledAt: now.toISOString(),
        tradeDate,
        archiveHash: metadata.archiveHash,
        csvHash: metadata.csvHash,
        sourceFile: metadata.sourceFilename,
        costVerificationStatus: "UNVERIFIED_MISSING_EXERCISE_SPECIFICATION",
        legs: settlementLegs,
        advisoryDiscrepancy: hasAdvisoryDiscrepancy,
      };

      this.events.push({
        timestamp: now.toISOString(),
        tradeId: trade.id,
        event: "PAPER_TRADE_SETTLED_VERIFIED",
        marketDataTimestamp: trade.marketDataTimestamp,
        price: trade.exitPrice,
        reason: `Settled via official exchange settlement data (${tradeDate})`,
        details: {
          tradeDate,
          archiveHash: metadata.archiveHash,
          csvHash: metadata.csvHash,
          sourceFile: metadata.sourceFilename,
          exitPrice: trade.exitPrice,
          grossPnL: trade.grossPnL,
          realizedPnL: trade.realizedPnL,
          costs: costs.totalCosts,
          costVerificationStatus: trade.settlement.costVerificationStatus,
          advisoryDiscrepancy: hasAdvisoryDiscrepancy,
        },
      });

      settled.push(trade);
      changed = true;
    }

    if (changed) {
      const err = this.persist();
      if (err) {
        this.rollbackToSnapshot(snapshotTrades, snapshotEvents);
        errors.push(`LEDGER_PERSIST_FAILED: ${err}`);
        return { settled: [], unverified: [], errors };
      }
    }
    return { settled, unverified, errors };
  }

  /**
   * Calculates summary statistics for the paper portfolio. Derived from the same ledger report the API and the
   * reconciliation use, so the dashboard cannot disagree with the ledger.
   */
  public getPortfolioSummary(profile: "all" | StrategyProfile = "exec-v1"): PaperPortfolioSummary {
    const effectiveOverride = isLabProfile(profile) ? labRiskOverride(profile, this.overrideConfig) : this.overrideConfig;
    const cfg = getRiskConfig(effectiveOverride);
    const scopedTrades = profile === "all" ? this.trades : this.trades.filter((t) => profileOf(t) === profile);
    const rep = buildPaperLedgerReport(scopedTrades);
    const startingCapital = cfg.accountCapital;
    const totalPnL = r2(rep.netPnL + rep.unrealizedPnL);
    const maxRiskCap = r2(startingCapital * (cfg.maxOpenRiskPercent / 100));
    const closed = scopedTrades.filter((t) => (CLOSED_STATUSES as readonly string[]).includes(t.status));

    return {
      startingCapital,
      currentCapital: r2(startingCapital + totalPnL),
      realizedPnL: rep.netPnL,
      unrealizedPnL: rep.unrealizedPnL,
      totalPnL,
      openRisk: rep.exposure.openRisk,
      usedRisk: rep.exposure.openRisk,
      availableRisk: Math.max(0, r2(maxRiskCap - rep.exposure.openRisk)),
      openPositions: rep.exposure.openPositions,
      closedTrades: rep.counts.closed,
      winningTrades: closed.filter((t) => (t.realizedPnL ?? 0) > 0).length,
      losingTrades: closed.filter((t) => (t.realizedPnL ?? 0) < 0).length,
      winRate: rep.winRate,
      averageWin: rep.averageWin,
      averageLoss: rep.averageLoss,
      maxDrawdown: rep.maxDrawdown,
      grossPnL: rep.grossPnL,
      totalCosts: rep.totalCosts,
      profitFactor: rep.profitFactor,
      expectancy: rep.expectancy,
    };
  }
}
