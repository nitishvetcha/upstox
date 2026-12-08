// The paper ledger for Lab Stocks Intraday: the 5-position cap, one position per symbol, the 2.2R target, the trailing
// stop, the 15:15 square-off, and the costs booked on the closed trade.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PaperTradingEngine } from "./paperEngine.ts";
import { istDay } from "./paperMath.ts";
import { STOCK_MAX_OPEN } from "./lab/stocks.ts";
import { istStamp } from "./lab/testFixtures/stockBreakout.ts";

const NOW = new Date("2026-12-03T05:35:00Z"); // 11:05 IST

function order(symbol: string, overrides: Record<string, unknown> = {}) {
  return {
    symbol,
    instrumentKey: `NSE_EQ|${symbol}`,
    direction: "LONG" as const,
    signalTime: istStamp(11 * 60),
    entry: 100,
    stop: 99,
    target: 102.2,
    atr: 0.5,
    riskPerShare: 1,
    quantity: 10,
    score: 80,
    opportunityId: `opp-${symbol}`,
    ...overrides,
  };
}

const bar = (ts: string, open: number, high: number, low: number, close: number) => ({ timestamp: ts, open, high, low, close });

describe("Lab Stocks Intraday ledger", () => {
  it("opens up to the cap of five and refuses a sixth", () => {
    const engine = new PaperTradingEngine({ accountCapital: 500_000 }, { allowMock: true });
    for (let i = 0; i < STOCK_MAX_OPEN; i++) assert.equal(engine.openLabStockTrade(order(`S${i}`), NOW).created, true);
    const sixth = engine.openLabStockTrade(order("S9"), NOW);
    assert.equal(sixth.created, false);
    assert.match(sixth.reason, /MAX_LAB_STOCK_POSITIONS/);
  });

  it("refuses a second open position in the same symbol and a repeat of the same signal bar", () => {
    const engine = new PaperTradingEngine({ accountCapital: 500_000 }, { allowMock: true });
    assert.equal(engine.openLabStockTrade(order("DUP"), NOW).created, true);
    assert.match(engine.openLabStockTrade(order("DUP", { signalTime: istStamp(11 * 60 + 5) }), NOW).reason, /DUPLICATE/);
    const other = new PaperTradingEngine({ accountCapital: 500_000 }, { allowMock: true });
    assert.equal(other.openLabStockTrade(order("REP"), NOW).created, true);
    assert.match(other.openLabStockTrade(order("REP"), NOW).reason, /DUPLICATE/);
  });

  it("books the 2.2R target with modeled charges and a closed status", () => {
    const engine = new PaperTradingEngine({ accountCapital: 500_000 }, { allowMock: true });
    const { trade } = engine.openLabStockTrade(order("TGT"), NOW);
    assert.ok(trade);
    assert.equal(trade.signalDate, istDay(NOW));
    const [updated] = engine.evaluateOpenLabStockTrades({ TGT: bar(istStamp(11 * 60 + 5), 100.5, 102.5, 100.4, 102.3) }, new Date(NOW.getTime() + 300_000));
    assert.equal(updated!.status, "TARGET_HIT");
    assert.equal(updated!.exitReason, "TARGET");
    assert.ok(updated!.transactionCosts && updated!.transactionCosts.totalCosts > 0);
    assert.equal(updated!.grossPnL, 21.5); // 10 shares x (102.2 target - 100.05 fill after 0.05% slippage)
  });

  it("trails the stop after +1.5R and exits on the trailing stop", () => {
    const engine = new PaperTradingEngine({ accountCapital: 500_000 }, { allowMock: true });
    engine.openLabStockTrade(order("TRL"), NOW);
    // Fill 100.05, risk 1.05 to the 99 stop. +1R is 101.10: the peak 101.2 moves the stop to entry.
    engine.evaluateOpenLabStockTrades({ TRL: bar(istStamp(11 * 60 + 5), 100, 101.2, 100, 101.1) }, NOW);
    // Peak 101.8 is +1.67R: the trail sits 0.8 x ATR(0.5) = 0.4 below it, at 101.4.
    const [trailing] = engine.evaluateOpenLabStockTrades({ TRL: bar(istStamp(11 * 60 + 10), 101.1, 101.8, 101.0, 101.6) }, NOW);
    assert.equal(trailing!.labStock?.stopKind, "TRAIL");
    assert.ok(Math.abs(trailing!.stopLoss - 101.4) < 0.01, `stop ${trailing!.stopLoss}`);
    const [out] = engine.evaluateOpenLabStockTrades({ TRL: bar(istStamp(11 * 60 + 15), 101.3, 101.4, 101.2, 101.25) }, NOW);
    assert.equal(out!.status, "STOPPED_OUT");
    assert.equal(out!.exitReason, "TRAILING_SL");
  });

  it("squares off at 15:15 IST and closes the position", () => {
    const engine = new PaperTradingEngine({ accountCapital: 500_000 }, { allowMock: true });
    engine.openLabStockTrade(order("EOD"), NOW);
    const [closed] = engine.evaluateOpenLabStockTrades({ EOD: bar(istStamp(15 * 60 + 10), 100.1, 100.3, 100, 100.2) }, NOW);
    assert.equal(closed!.status, "CLOSED");
    assert.equal(closed!.exitReason, "EOD_SQUARE_OFF");
  });

  it("skips a bar it has already applied, so repeated cycles cannot double-step a position", () => {
    const engine = new PaperTradingEngine({ accountCapital: 500_000 }, { allowMock: true });
    engine.openLabStockTrade(order("ONCE"), NOW);
    const b = bar(istStamp(11 * 60 + 5), 100, 101.2, 100, 101.1);
    engine.evaluateOpenLabStockTrades({ ONCE: b }, NOW);
    assert.equal(engine.evaluateOpenLabStockTrades({ ONCE: b }, NOW).length, 0);
  });
});
