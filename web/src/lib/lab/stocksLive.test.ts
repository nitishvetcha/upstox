import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Candle } from "../types.ts";
import type { PaperTrade } from "../paperTypes.ts";
import type { PaperOpportunity } from "../services/paperOpportunityStore.ts";
import { runLabStocksCycle, type LabStocksDeps, type LabStocksLedger } from "./stocksLive.ts";
import { breakoutBars, istStamp } from "./testFixtures/stockBreakout.ts";
import { STOCK_MAX_OPEN, type StockSetup } from "./stocks.ts";

const NOW = new Date("2026-12-03T05:35:00Z"); // 11:05 IST, the breakout bar closes at 11:10, so the bar is current
const UNIVERSE = [{ symbol: "TESTCO", instrumentKey: "NSE_EQ|TEST" }];

function fakeLedger(opts: { open?: number; created?: boolean } = {}) {
  const calls: unknown[] = [];
  const openTrades = Array.from({ length: opts.open ?? 0 }, (_, i) => ({
    id: `t${i}`, strategy: "Lab Stocks Intraday", status: "OPEN", symbol: `OLD${i}`, index: `OLD${i}`,
    legs: [{ instrumentKey: `NSE_EQ|OLD${i}` }],
  })) as unknown as PaperTrade[];
  const ledger: LabStocksLedger = {
    trades: () => openTrades,
    openLabStockTrade: (input) => {
      calls.push(input);
      const created = opts.created ?? true;
      return { created, trade: created ? ({ id: "trade-1" } as unknown as PaperTrade) : null, reason: created ? "PAPER_TRADE_OPENED" : "NOPE" };
    },
    evaluateOpenLabStockTrades: () => [],
  };
  return { ledger, calls };
}

function deps(overrides: Partial<LabStocksDeps> & { ledger: LabStocksLedger }): LabStocksDeps & { saved: PaperOpportunity[] } {
  const saved: PaperOpportunity[] = [];
  const bars = breakoutBars();
  return {
    now: NOW,
    universe: UNIVERSE,
    bars: async () => bars,
    niftyBars: async () => bars,
    makeOpportunity: (setup: StockSetup, symbol: string) => ({ id: `opp-${symbol}`, symbol, grade: setup.grade } as unknown as PaperOpportunity),
    saveOpportunity: (opp) => saved.push(opp),
    saved,
    ...overrides,
  } as LabStocksDeps & { saved: PaperOpportunity[] };
}

describe("runLabStocksCycle", () => {
  it("opens a setup that passes every gate and saves its record with the trade attached", async () => {
    const { ledger, calls } = fakeLedger();
    const d = deps({ ledger });
    const result = await runLabStocksCycle(d);
    assert.deepEqual(result.opened, ["TESTCO"]);
    assert.equal(calls.length, 1);
    assert.equal((calls[0] as { quantity: number }).quantity > 0, true);
    assert.equal(d.saved.length, 1);
    assert.equal((d.saved[0] as unknown as { openedPaperTradeId: string }).openedPaperTradeId, "trade-1");
  });

  it("never opens a sixth position: at the cap it returns before scanning", async () => {
    const { ledger, calls } = fakeLedger({ open: STOCK_MAX_OPEN });
    const result = await runLabStocksCycle(deps({ ledger }));
    assert.deepEqual(result.opened, []);
    assert.equal(calls.length, 0);
  });

  it("saves no opportunity when the ledger refuses the trade", async () => {
    const { ledger } = fakeLedger({ created: false });
    const d = deps({ ledger });
    const result = await runLabStocksCycle(d);
    assert.deepEqual(result.opened, []);
    assert.equal(d.saved.length, 0, "an opportunity is never left OPEN without its position");
  });

  it("takes no entry on a stale bar (more than six minutes after its close)", async () => {
    const { ledger, calls } = fakeLedger();
    const later = new Date(Date.parse(istStamp(11 * 60 + 40)));
    await runLabStocksCycle(deps({ ledger, now: later }));
    assert.equal(calls.length, 0);
  });

  it("fails closed when NIFTY has no volume to build its VWAP: no stock is entered", async () => {
    const { ledger, calls } = fakeLedger();
    const noVolume: Candle[] = breakoutBars().map((b) => ({ ...b, volume: null }));
    const result = await runLabStocksCycle(deps({ ledger, niftyBars: async () => noVolume }));
    assert.deepEqual(result.opened, []);
    assert.equal(calls.length, 0);
  });
});
