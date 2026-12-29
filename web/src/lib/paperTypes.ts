import type { UnderlyingId, StrategyName } from "./types.ts";
import type { RiskAssessment } from "./services/risk/riskTypes.ts";
import type { RiskConfig } from "./services/risk/riskConfig.ts";
import type { TradeCosts } from "./services/transactionCosts.ts";
import type { StrategyProfile } from "./lab/profiles.ts";

export type PaperTradeStatus =
  | "PENDING"
  | "OPEN"
  | "TARGET_HIT"
  | "STOPPED_OUT"
  | "EXPIRED"
  | "CLOSED"
  | "CANCELLED"
  | "REJECTED"
  | "SETTLEMENT_PENDING"
  | "SETTLED_VERIFIED"
  | "SETTLEMENT_UNVERIFIED";

// Every status, listed once. The Record type makes the compiler reject a status added to the union but not listed here.
const PAPER_TRADE_STATUS_KEYS: Record<PaperTradeStatus, true> = {
  PENDING: true, OPEN: true, TARGET_HIT: true, STOPPED_OUT: true, EXPIRED: true, CLOSED: true,
  CANCELLED: true, REJECTED: true, SETTLEMENT_PENDING: true, SETTLED_VERIFIED: true, SETTLEMENT_UNVERIFIED: true,
};
export const PAPER_TRADE_STATUSES = Object.keys(PAPER_TRADE_STATUS_KEYS) as PaperTradeStatus[];

export type FillPriceSource = "ASK" | "BID" | "LTP_FALLBACK" | "EXCHANGE_SETTLEMENT" | "MARKET_QUOTE" | "DEPTH_WALK";

// BREAKEVEN_STOP: a lab trade whose stop trailed to its net breakeven (entry + charges) and was hit there. Status STOPPED_OUT.
// PROFIT_LOCK_EXIT / MOMENTUM_FADE_EXIT: lab post-entry manager exits (lab/postEntryManager.ts). Status CLOSED.
export type ExitReason = "TARGET" | "STOP_LOSS" | "BREAKEVEN_STOP" | "TRAILING_SL" | "EXPIRY" | "MANUAL_CLOSE" | "CANCELLED" | "SETTLEMENT" | "TIME_EXIT_45M" | "TIME_EXIT_25M" | "TIME_EXIT_8M" | "EOD_SQUARE_OFF" | "EXPIRY_SQUAREOFF" | "TIME_EXIT_EXPIRY" | "TIME_EXIT_3D" | "OVERNIGHT_GAP_EXIT" | "PROFIT_LOCK_EXIT" | "MOMENTUM_FADE_EXIT" | "UNDERLYING_INVALID" | "PREMIUM_STOP" | "TIME_STOP";

import type { SmartFillRecord } from "./execution/paperSmartFill.ts";

export interface PaperTradeLeg {
  side: "BUY" | "SELL";
  type: "CE" | "PE";
  instrumentKind?: "EQUITY" | "OPTION";
  strike: number;
  entryLtp: number;
  entryFillPrice: number;
  entryFillSource: FillPriceSource;
  currentPrice: number | null;
  exitPrice: number | null;
  exitFillSource?: FillPriceSource | null;
  instrumentKey?: string | null;
  // Simulated smart-limit telemetry beside the fill (execution/paperSmartFill.ts). Absent on older trades.
  entrySmartFill?: SmartFillRecord | null;
  exitSmartFill?: SmartFillRecord | null;
}

export interface PaperTradeEvent {
  timestamp: string; // ISO
  tradeId: string;
  event:
    | "PAPER_TRADE_CREATED"
    | "PAPER_TRADE_OPENED"
    | "PAPER_TARGET_CHECK"
    | "PAPER_STOP_CHECK"
    | "PAPER_TRADE_EXITED"
    | "PAPER_TRADE_EXPIRED"
    | "PAPER_TRADE_REJECTED"
    // Open position could not be revalued: untrusted source or a missing/zero quote on a leg.
    | "PAPER_QUOTE_UNAVAILABLE"
    // A lab stop hit on the last traded mark while the quote was stale (inside the session).
    | "PAPER_STOP_ON_STALE_MARK"
    // Phase 2.3.14 settlement lifecycle events
    | "PAPER_TRADE_SETTLEMENT_PENDING"
    | "PAPER_TRADE_SETTLED_VERIFIED"
    | "PAPER_TRADE_SETTLEMENT_UNVERIFIED";
  marketDataTimestamp: string | null;
  price: number | null;
  reason: string;
  details?: Record<string, unknown>;
  // Durable Event Sourcing & Crash Recovery fields (WBS 2.3 Gate M1)
  eventId?: string; // UUID v4, globally unique, stable across retries
  sequenceNumber?: number; // 1-based monotonically increasing integer per ledger
  ledgerVersion?: number; // Snapshot version this event was applied on top of
  checksum?: string; // SHA-256 digest of canonical event representation
}

export interface PaperTradeSettlementLeg {
  strike: number;
  type: "CE" | "PE";
  settlementPrice: number;
  underlyingSettlementPrice?: number;
  intrinsicValue?: number;
  discrepancyFlag?: boolean;
}

export interface PaperTradeSettlementMetadata {
  settledAt: string; // ISO
  tradeDate: string; // YYYY-MM-DD
  archiveHash: string; // SHA-256
  csvHash: string; // SHA-256
  sourceFile: string;
  costVerificationStatus: "VERIFIED" | "UNVERIFIED_MISSING_EXERCISE_SPECIFICATION";
  legs: PaperTradeSettlementLeg[];
  unverifiedReason?: string;
  advisoryDiscrepancy?: boolean;
}

// Health of the price feed for an OPEN position. STALE_QUOTES = the last cycle could not value it,
// so no stop/target decision was taken on that cycle and unrealizedPnL is the last verified value.
export interface PaperTradeMonitoring {
  status: "OK" | "STALE_QUOTES";
  lastValidQuoteAt: string | null; // ISO
  reason: string | null;
}

export interface PaperTrade {
  id: string; // UUID / unique string
  status: PaperTradeStatus;
  index: UnderlyingId | string;
  instrumentType?: "OPTION" | "STOCK";
  symbol?: string | null;
  strategy: StrategyName | "Swing-V1 Mode B";
  signalDate?: string | null;
  maxExitDate?: string | null;
  breakevenTrigger?: number | null;
  breakevenTriggered?: boolean;
  createdAt: string; // ISO
  updatedAt: string; // ISO

  signalTimestamp: string; // ISO
  entryTimestamp: string | null; // ISO
  exitTimestamp: string | null; // ISO

  expiry: string; // YYYY-MM-DD
  legs: PaperTradeLeg[];

  entryPrice: number; // Combined net entry per unit
  currentPrice: number | null; // Combined net current exit price per unit
  exitPrice: number | null; // Combined net exit price per unit

  quantity: number; // Total quantity (lots * lotSize)
  lots: number;
  lotSize: number;

  stopLoss: number;
  // Lab Stocks Intraday only: the ATR and risk the stop trails on, the direction, and the bar the monitor last applied.
  labStock?: { direction: "LONG" | "SHORT"; atr: number; riskPerShare: number; signalTime: string; stopKind: "INITIAL" | "BREAKEVEN" | "TRAIL"; lastBar: string | null } | null;
  // Lab options runner only: the underlying direction and ATR at entry, for the Day 2+ adverse-gap exit (runner.ts).
  labRunner?: { direction: "LONG" | "SHORT"; atr: number } | null;
  // Lab paper trades only: the lane breaker or heat stop that would have refused this entry. Paper evidence keeps
  // collecting past a halt; this tag lets readiness compare trades taken after a halt with the rest.
  afterHalt?: string | null;
  peakPrice?: number | null; // lab trades: highest observed mark since entry, drives the trailing stop
  peakNetR?: number | null; // lab trades: highest net R (after estimated charges) since entry, for the post-entry manager
  target1: number;
  target2: number;
  target3?: number | null;

  // Net of modeled transaction costs once closed. Gross and costs are kept alongside so the
  // ledger can be reconciled independently. Absent on records created before costs were modeled.
  realizedPnL: number | null; // Total INR realized (NET of transactionCosts when present)
  grossPnL?: number | null; // Total INR realized before transaction costs
  transactionCosts?: TradeCosts | null; // Modeled brokerage + statutory charges (entry + exit)
  unrealizedPnL: number | null; // Total INR unrealized (net of estimated round-trip costs)

  maxProfit: number | null;
  maxLoss: number | null;

  exitReason: ExitReason | null;
  targetReached: 1 | 2 | 3 | null;

  recommendationScore: number;
  confidence: number;

  riskAmount: number;
  riskReward: number;

  marketDataTimestamp: string | null; // ISO
  // Entry telemetry from the WebSocket book (depth currentTs). Null for trades opened without the depth gate (mock engines, pre-v1.2).
  entryQuoteAgeMs?: number | null;   // worst leg: now − feed frame currentTs of the book, ms
  entrySpreadPct?: number | null;    // worst leg: (ask − bid) / mid of the book, percent
  entryFreshnessFlag?: "LOW_FRESHNESS" | null; // any leg's book aged past 5 s at entry (accepted up to 30 s)
  // The filter version this trade was opened under. Its exit rules stay with that version; absent means exec-v1.1.
  filterVersion?: string | null;
  // Telegram outcome of the entry and exit alerts (exec-v1.2 trades). Absent: not yet sent. Persisted in the ledger JSON.
  entryAlertStatus?: "SENT" | "ALERT_FAILED" | null;
  exitAlertStatus?: "SENT" | "ALERT_FAILED" | null;
  // exec-v1.2: the entry alert carried a green BUY verdict. Only these trades get lifecycle milestone alerts.
  entryBuy?: boolean | null;
  // Milestone alerts already sent for this trade (e.g. "BE_0.6R", "T1_85"). Persisted, so a restart never repeats one.
  milestonesSent?: string[] | null;
  // exec-v1.2: the 5m opening-range level at entry (spot when the range was missing). Absent or null on older trades.
  entryTriggerPrice?: number | null;
  // Exit fill vs the book's reference side, bps (positive = worse). Null when no quote was available at exit.
  exitSlippageBps?: number | null;
  // UPSTOX_LIVE only when the snapshot source was LIVE; MOCK_SIMULATION when it was MOCK.
  marketDataSource: string;
  executionMode: "PAPER";
  monitoring?: PaperTradeMonitoring;
  // The opportunity this trade was opened from. Readiness joins on it; the opportunity keeps the reverse link in
  // openedPaperTradeId. Absent on trades opened without an opportunity (manual entry).
  opportunityId?: string | null;
  // Absent means exec-v1. Lab profiles are paper-only research and are excluded from exec-v1 readiness.
  strategyProfile?: StrategyProfile;

  riskConfigSnapshot: RiskConfig;
  riskAssessmentSnapshot: RiskAssessment;

  settlement?: PaperTradeSettlementMetadata;
  // Highest event sequence this trade reflects in the last committed ledger save. On load it tells committed events
  // from a torn tail (see paperLedgerStore). Absent on ledgers written before the marker existed.
  lastEventSequence?: number | null;
}

export interface PaperPortfolioSummary {
  startingCapital: number;
  currentCapital: number;
  realizedPnL: number;
  unrealizedPnL: number;
  totalPnL: number;

  openRisk: number;
  usedRisk: number;
  availableRisk: number;

  openPositions: number;
  closedTrades: number;

  winningTrades: number;
  losingTrades: number;

  winRate: number | null; // 0..100 or null if 0 trades
  averageWin: number | null;
  averageLoss: number | null;

  maxDrawdown: number | null; // INR, peak-to-trough of cumulative net realized P&L (null if no closed trades)

  grossPnL: number; // realized, before costs
  totalCosts: number; // modeled costs on closed trades
  profitFactor: number | null; // null when there is no loss (never Infinity)
  expectancy: number | null; // mean net P&L per closed trade (INR)
}
