import assert from "node:assert/strict";
import { test } from "node:test";
import type { PaperOpportunity } from "./paperOpportunityStore.ts";
import type { PaperTrade } from "../paperTypes.ts";
import { classifyPopulation, countBefore, istDayWindow } from "./readinessPopulation.ts";
import { buildPaperReadinessReport, currentPaperReadiness } from "./strategyReadiness.ts";
import { EXEC_V1_EFFECTIVE_FROM } from "./executionFilters.ts";

const IN_WINDOW = "2026-12-11T04:00:00.000Z"; // after EXEC_V1_EFFECTIVE_FROM (2026-12-10 IST midnight)
const BEFORE_WINDOW = "2026-11-20T04:00:00.000Z";

function signal(overrides: Record<string, unknown> = {}): PaperOpportunity {
  return {
    id: "opp-1",
    instrumentType: "OPTION",
    underlying: "NIFTY",
    provenance: "LIVE_COLLECTOR",
    source: "LIVE",
    status: "OPEN",
    openedPaperTradeId: null,
    strategyType: "BREAKOUT",
    regime: "BULLISH",
    createdAt: IN_WINDOW,
    updatedAt: IN_WINDOW,
    realizedR: null,
    closedAt: null,
    ...overrides,
  } as unknown as PaperOpportunity;
}

function trade(overrides: Record<string, unknown> = {}): PaperTrade {
  return {
    id: "t-1",
    index: "NIFTY",
    instrumentType: "OPTION",
    strategy: "BREAKOUT",
    status: "CLOSED",
    opportunityId: null,
    signalTimestamp: IN_WINDOW,
    entryTimestamp: IN_WINDOW,
    exitTimestamp: "2026-12-11T05:00:00.000Z",
    createdAt: IN_WINDOW,
    realizedPnL: 900,
    riskAmount: 1000,
    transactionCosts: 50,
    marketDataSource: "UPSTOX_LIVE",
    legs: [{ exitFillSource: "LIVE_QUOTE" }],
    ...overrides,
  } as unknown as PaperTrade;
}

test("an exit priced at the last known mark is excluded as stale_exit_mark, not counted as costed evidence", () => {
  const stale = trade({ legs: [{ exitFillSource: "LTP_FALLBACK" }] });
  const [record] = classifyPopulation({
    opportunities: [signal({ openedPaperTradeId: stale.id })],
    trades: [stale],
    from: EXEC_V1_EFFECTIVE_FROM,
  });
  assert.deepEqual(record!.outcome, { kind: "EXCLUDED", reason: "stale_exit_mark" });

  // The same trade with a verified exit is costed: the exclusion comes from the exit price, not from anything else.
  const verified = trade();
  const [costed] = classifyPopulation({
    opportunities: [signal({ openedPaperTradeId: verified.id, status: "TARGET1_HIT" })],
    trades: [verified],
    from: EXEC_V1_EFFECTIVE_FROM,
  });
  assert.equal(costed!.outcome.kind, "COSTED");
  if (costed!.outcome.kind === "COSTED") assert.equal(costed!.outcome.realizedR, 0.9);
});

test("a terminal signal that never opened is signal_not_opened and creates no linkage error", () => {
  const unopened = signal({ status: "TARGET1_HIT", realizedR: 1.2, closedAt: IN_WINDOW });
  const reports = buildPaperReadinessReport({ opportunities: [unopened], trades: [], from: EXEC_V1_EFFECTIVE_FROM });
  const nifty = reports.find((r) => r.strategy === "NIFTY_OPTIONS")!;
  assert.equal(nifty.exclusionReasons.signal_not_opened, 1);
  assert.equal(nifty.linkageErrors, 0);
});

test("a signal that names a trade the ledger does not hold is a trade_missing linkage error", () => {
  const dangling = signal({ status: "STOP_HIT", openedPaperTradeId: "gone", realizedR: -1, closedAt: IN_WINDOW });
  const nifty = buildPaperReadinessReport({ opportunities: [dangling], trades: [], from: EXEC_V1_EFFECTIVE_FROM })
    .find((r) => r.strategy === "NIFTY_OPTIONS")!;
  assert.equal(nifty.exclusionReasons.trade_missing, 1);
  assert.equal(nifty.linkageErrors, 1);
});

test("a live trade that names an opportunity which does not link back is an orphan_trade, never invisible", () => {
  const nifty = buildPaperReadinessReport({ opportunities: [], trades: [trade({ opportunityId: "opp-gone" })], from: EXEC_V1_EFFECTIVE_FROM })
    .find((r) => r.strategy === "NIFTY_OPTIONS")!;
  assert.equal(nifty.exclusionReasons.orphan_trade, 1);
  assert.equal(nifty.linkageErrors, 1);
});

test("a manual trade opened without an opportunity is non_live and never blocks the verdict", () => {
  const nifty = buildPaperReadinessReport({ opportunities: [], trades: [trade()], from: EXEC_V1_EFFECTIVE_FROM })
    .find((r) => r.strategy === "NIFTY_OPTIONS")!;
  assert.equal(nifty.exclusionReasons.non_live, 1);
  assert.equal(nifty.exclusionReasons.orphan_trade, 0);
  assert.equal(nifty.linkageErrors, 0);
});

test("an unlinked trade on non-live data is non_live even when it names an opportunity", () => {
  const nifty = buildPaperReadinessReport({ opportunities: [], trades: [trade({ opportunityId: "opp-gone", marketDataSource: "MANUAL_UI" })], from: EXEC_V1_EFFECTIVE_FROM })
    .find((r) => r.strategy === "NIFTY_OPTIONS")!;
  assert.equal(nifty.exclusionReasons.non_live, 1);
  assert.equal(nifty.exclusionReasons.orphan_trade, 0);
  assert.equal(nifty.linkageErrors, 0);
});

test("a trade is windowed by its entry, so a signal from before the cutoff does not hide an in-window trade", () => {
  const early = trade({ signalTimestamp: BEFORE_WINDOW, entryTimestamp: IN_WINDOW, createdAt: BEFORE_WINDOW });
  const records = classifyPopulation({ opportunities: [], trades: [early], from: EXEC_V1_EFFECTIVE_FROM });
  assert.equal(records.length, 1);
  assert.equal(countBefore({ opportunities: [], trades: [early], cutoff: EXEC_V1_EFFECTIVE_FROM }).trades, 0);
});

test("current readiness reports legacy rows separately and never mixes them into evidence", () => {
  const legacy = signal({ id: "old", createdAt: BEFORE_WINDOW, status: "TARGET1_HIT", realizedR: 1 });
  const view = currentPaperReadiness([legacy], []);
  assert.equal(view.cutoff, EXEC_V1_EFFECTIVE_FROM);
  assert.equal(view.legacyPreExecV1.opportunities, 1);
  assert.equal(view.strategies.every((r) => r.completedTrades === 0), true);
});

test("an IST calendar day runs from local midnight to the next local midnight", () => {
  assert.deepEqual(istDayWindow("2026-12-03"), { from: "2026-12-02T18:30:00.000Z", to: "2026-12-03T18:30:00.000Z" });
});

const LAB = { strategyProfile: "lab-scalp-2m" };
const priced = { entryPrice: 100, exitPrice: 105 };

test("Strategy Lab: a linked trade closed on a last-known mark is costed with its ledger P&L, not dropped as stale_exit_mark", () => {
  const closed = trade({ ...priced, legs: [{ exitFillSource: "LTP_FALLBACK" }] });
  const opp = signal({ ...LAB, openedPaperTradeId: closed.id, status: "TARGET1_HIT" });
  const [lab] = classifyPopulation({ opportunities: [opp], trades: [closed], from: EXEC_V1_EFFECTIVE_FROM, linkedMarksCount: true });
  assert.deepEqual(lab!.outcome, { kind: "COSTED", realizedR: 0.9, closedAt: "2026-12-11T05:00:00.000Z" });
  // The exec-v1 population keeps the verified-quote rule for the same trade.
  const [exec] = classifyPopulation({ opportunities: [opp], trades: [closed], from: EXEC_V1_EFFECTIVE_FROM });
  assert.deepEqual(exec!.outcome, { kind: "EXCLUDED", reason: "stale_exit_mark" });
});

test("Strategy Lab: a linked trade with no valid exit price is unpriced, not costed", () => {
  const unpriced = trade({ ...priced, exitPrice: null, legs: [{ exitFillSource: "LTP_FALLBACK" }] });
  const [lab] = classifyPopulation({
    opportunities: [signal({ ...LAB, openedPaperTradeId: unpriced.id, status: "EOD_UNPRICED" })],
    trades: [unpriced],
    from: EXEC_V1_EFFECTIVE_FROM,
    linkedMarksCount: true,
  });
  assert.deepEqual(lab!.outcome, { kind: "EXCLUDED", reason: "unpriced" });
});

test("exec-v1 readiness: a closed live stock trade counts in EQUITY_STOCKS, and an MCX trade in its own commodity card", () => {
  const stockOpp = signal({ instrumentType: "STOCK", underlying: "RELIANCE", openedPaperTradeId: "t-stock" });
  const stock = trade({ id: "t-stock", index: "RELIANCE", instrumentType: "STOCK", opportunityId: stockOpp.id, ...priced });
  const crudeOpp = signal({ id: "opp-crude", instrumentType: "OPTION", underlying: "CRUDEOIL", openedPaperTradeId: "t-crude" });
  const crude = trade({ id: "t-crude", index: "CRUDEOIL", opportunityId: crudeOpp.id, ...priced });
  const reports = buildPaperReadinessReport({ opportunities: [stockOpp, crudeOpp], trades: [stock, crude], from: EXEC_V1_EFFECTIVE_FROM });
  const equity = reports.find((r) => r.strategy === "EQUITY_STOCKS")!;
  const mcx = reports.find((r) => r.strategy === "MCX_CRUDEOIL")!;
  // A setup counts toward Trades only after its 30-trade quarantine, so a single costed trade is held, not dropped.
  assert.equal(equity.costedLedgerRecords, 1);
  assert.equal(equity.quarantinedTrades, 1);
  assert.equal(equity.completedTrades, 0);
  assert.equal(mcx.costedLedgerRecords, 1);
  assert.equal(mcx.linkageErrors, 0);
});
