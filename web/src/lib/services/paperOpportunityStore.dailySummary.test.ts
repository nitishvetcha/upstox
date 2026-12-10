import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildDailySummary, isPricedExit, type PaperOpportunity } from "./paperOpportunityStore.ts";
import type { PaperTrade } from "../paperTypes.ts";

const DAY = "2026-12-11"; // on or after EXEC_V1_EFFECTIVE_FROM (2026-12-10 IST midnight)

// The summary's performance is the ledger's costed population: a closed trade, linked to the signal it was opened from.
function closedTrade(id: string, realizedR: number, exitReason: string, status = "CLOSED") {
  const signalId = `signal-${id}`;
  const trade = {
    id,
    index: "NIFTY",
    instrumentType: "OPTION",
    strategy: "BREAKOUT",
    status,
    exitReason,
    opportunityId: signalId,
    signalTimestamp: `${DAY}T04:00:00.000Z`,
    entryTimestamp: `${DAY}T04:00:00.000Z`,
    createdAt: `${DAY}T04:00:00.000Z`,
    exitTimestamp: `${DAY}T06:00:00.000Z`,
    realizedPnL: realizedR * 1000,
    riskAmount: 1000,
    transactionCosts: { totalCosts: 0 },
    marketDataSource: "UPSTOX_LIVE",
    legs: [{ exitFillSource: "MARKET_QUOTE" }],
  } as unknown as PaperTrade;
  const signal = {
    id: signalId,
    createdAt: `${DAY}T04:00:00.000Z`,
    status: "TIME_EXIT_45M",
    openedPaperTradeId: id,
    provenance: "LIVE_COLLECTOR",
    source: "LIVE",
    instrumentType: "OPTION",
    underlying: "NIFTY",
    strategyType: "BREAKOUT",
    regime: "BULLISH",
    realizedR,
    mfeR: null,
    maeR: null,
  } as unknown as PaperOpportunity;
  return { trade, signal };
}

describe("buildDailySummary priced exits", () => {
  it("counts a 45-minute theta exit as a win or a loss by realized R, like EOD_EXIT", () => {
    const a = closedTrade("t1", 1.2, "TIME_EXIT_45M");
    const b = closedTrade("t2", -0.8, "TIME_EXIT_45M");
    const summary = buildDailySummary([a.signal, b.signal], DAY, [a.trade, b.trade]);
    assert.equal(summary.wins, 1);
    assert.equal(summary.losses, 1);
    assert.equal(summary.completedTrades, 2);
    assert.ok(Math.abs((summary.averageR ?? NaN) - 0.2) < 1e-9, "average R includes both exits");
  });

  it("still counts EOD_EXIT by realized R", () => {
    const a = closedTrade("t3", 0.5, "EOD_SQUARE_OFF");
    const b = closedTrade("t4", -0.4, "EOD_SQUARE_OFF");
    const summary = buildDailySummary([a.signal, b.signal], DAY, [a.trade, b.trade]);
    assert.equal(summary.wins, 1);
    assert.equal(summary.losses, 1);
  });

  it("excludes unpriced exits from win/loss", () => {
    const u = closedTrade("t5", 0, "EOD_SQUARE_OFF", "SETTLEMENT_UNVERIFIED");
    const summary = buildDailySummary([u.signal], DAY, [u.trade]);
    assert.equal(summary.wins, 0);
    assert.equal(summary.losses, 0);
    assert.equal(summary.completedTrades, 0);
  });

  it("isPricedExit recognises the priced exits and not the unpriced ones", () => {
    assert.equal(isPricedExit("EOD_EXIT"), true);
    assert.equal(isPricedExit("TIME_EXIT_45M"), true);
    assert.equal(isPricedExit("EOD_UNPRICED"), false);
    assert.equal(isPricedExit("TARGET1_HIT"), false);
  });
});
