// exec-v1.2 Layer 2 (hard premium brake) and exit slippage, through PaperTradingEngine.evaluateOpenTrades.
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { mockSnapshotTradeInputs } from "./testFixtures/mockSnapshotTradeInputs.ts";
import { PaperTradingEngine } from "./paperEngine.ts";
import { EXEC_V1_2_FILTER_VERSION } from "./services/executionFilters.ts";
import type { PaperTrade } from "./paperTypes.ts";
import type { Snapshot } from "./types.ts";
import { _clearMomentumForTesting, recordMomentum } from "./lab/postEntryManager.ts";

const EXPIRY_TODAY = "2099-01-05"; // the test clock below is 12:00 IST on this day
const NOW = new Date("2099-01-05T06:30:00.000Z");

let dir: string;
before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "exec-stops-"));
  process.env.PAPER_TRADES_DIR = path.join(dir, "trades");
  process.env.PAPER_OPPORTUNITY_DIR = path.join(dir, "opps");
  process.env.COLLECTION_LOG_DIR = path.join(dir, "logs");
});
after(() => {
  _clearMomentumForTesting();
  delete process.env.PAPER_TRADES_DIR;
  delete process.env.PAPER_OPPORTUNITY_DIR;
  delete process.env.COLLECTION_LOG_DIR;
  fs.rmSync(dir, { recursive: true, force: true });
});

// A live snapshot whose first chain strike carries a CE quote with the given bid. Expiry is the trade's expiry.
function snapshotWithBid(bid: number, expiry: string): { snap: Snapshot; strike: number } {
  const base = mockSnapshotTradeInputs("nifty", NOW);
  const sources = Object.fromEntries(Object.keys(base.sources).map((k) => [k, { source: "LIVE", provider: "UPSTOX" }]));
  const row = base.chain[0]!;
  const chain = base.chain.map((r) =>
    r.strike === row.strike ? { ...r, call: { ltp: bid + 0.5, bid, ask: bid + 1, oi: 1, chgOi: null, volume: 1, iv: 15, delta: 0.5 } } : r,
  );
  return { snap: { ...base, sources, chain, expiry } as unknown as Snapshot, strike: row.strike };
}

function openTrade(strike: number, entry: number, expiry: string): PaperTrade {
  return {
    id: `pt_${strike}_${expiry}`, index: "nifty", instrumentType: "OPTION", strategy: "Long Call", status: "OPEN", expiry,
    legs: [{ side: "BUY", type: "CE", strike, entryLtp: entry, entryFillPrice: entry, entryFillSource: "LTP", currentPrice: entry, exitPrice: null }],
    entryPrice: entry, currentPrice: entry, exitPrice: null, quantity: 75, lots: 1, lotSize: 75,
    stopLoss: entry * 0.6, target1: entry * 1.6, target2: entry * 2, realizedPnL: null, grossPnL: null, transactionCosts: null,
    unrealizedPnL: 0, maxProfit: 0, maxLoss: 0, exitReason: null, targetReached: null, recommendationScore: 70, confidence: 70,
    riskAmount: 1000, riskReward: 2, marketDataTimestamp: NOW.toISOString(), signalTimestamp: NOW.toISOString(),
    createdAt: NOW.toISOString(), updatedAt: NOW.toISOString(), entryTimestamp: NOW.toISOString(), exitTimestamp: null,
    monitoring: { status: "OK", lastValidQuoteAt: null, reason: null }, marketDataSource: "UPSTOX_LIVE", executionMode: "PAPER",
    filterVersion: EXEC_V1_2_FILTER_VERSION,
  } as unknown as PaperTrade;
}

function run(bid: number, expiry: string, entry = 100) {
  const { snap, strike } = snapshotWithBid(bid, expiry);
  const engine = new PaperTradingEngine({ accountCapital: 10_000_000 }, { allowMock: false });
  const trade = openTrade(strike, entry, expiry);
  engine.setTrades([trade]);
  const result = engine.evaluateOpenTrades(snap, NOW);
  assert.equal(result.ok, true);
  return engine.getTrade(trade.id)!;
}

describe("exec-v1.2 Layer 2 through evaluateOpenTrades", () => {
  it("non-expiry: 18.1% adverse closes as PREMIUM_STOP with exit slippage recorded", () => {
    // Entry 100, bid 81.9 is 18.1% down. No depth on the quote, so the fill is bid × 0.99 (100 bps), rounded to the paisa.
    const t = run(81.9, "2099-12-31");
    assert.equal(t.status, "STOPPED_OUT");
    assert.equal(t.exitReason, "PREMIUM_STOP");
    assert.ok(Math.abs(t.exitSlippageBps! - 100) < 1, `exit slippage ${t.exitSlippageBps} bps`);
  });

  it("non-expiry: 17.9% adverse holds", () => {
    const t = run(82.1, "2099-12-31");
    assert.equal(t.status, "OPEN");
    assert.equal(t.exitReason, null);
  });

  it("expiry day: 15.1% adverse closes as PREMIUM_STOP", () => {
    const t = run(84.9, EXPIRY_TODAY);
    assert.equal(t.status, "STOPPED_OUT");
    assert.equal(t.exitReason, "PREMIUM_STOP");
  });

  it("expiry day: 14.9% adverse holds (the 18% non-expiry level does not apply)", () => {
    const t = run(85.1, EXPIRY_TODAY);
    assert.equal(t.status, "OPEN");
  });
});

// TIME_STOP (Layer 3) and the removed 45-minute exit for exec-v1.2. The clock is 12:00 IST; the trade was entered 46 minutes earlier.
describe("exec-v1.2 TIME_STOP through evaluateOpenTrades", () => {
  function runHeld(bid: number, atr: number) {
    recordMomentum("nifty", { at: new Date(NOW.getTime() - 5 * 60_000).toISOString(), close: 24500, vwap: 24480, ema9: 24490, ema21: 24480, atr });
    const { snap, strike } = snapshotWithBid(bid, "2099-12-31");
    const engine = new PaperTradingEngine({ accountCapital: 10_000_000 }, { allowMock: false });
    const trade = openTrade(strike, 100, "2099-12-31");
    trade.entryTimestamp = new Date(NOW.getTime() - 46 * 60_000).toISOString();
    engine.setTrades([trade]);
    assert.equal(engine.evaluateOpenTrades(snap, NOW).ok, true);
    return engine.getTrade(trade.id)!;
  }

  it("fires TIME_STOP at 46 minutes when below +0.3R and T1 cannot be reached in the time left", () => {
    // Expected move 3 × sqrt(190/5) ≈ 18.5 against 120 points still needed to T1: reachability ≈ 0.15.
    const t = runHeld(100, 3);
    assert.equal(t.status, "CLOSED");
    assert.equal(t.exitReason, "TIME_STOP");
  });

  it("holds at 46 minutes when T1 is reachable, and no 45-minute exit fires for exec-v1.2", () => {
    const t = runHeld(100, 300);
    assert.equal(t.status, "OPEN");
    assert.equal(t.exitReason, null);
  });
});

// ATR fail-safe (commit 3h-d). The clock is 12:00 IST; the trade was entered `entryAgoMin` minutes earlier, below +0.3R.
describe("exec-v1.2 ATR fail-safe for TIME_STOP", () => {
  function runAged(bid: number, atr: number | null, entryAgoMin: number) {
    _clearMomentumForTesting();
    if (atr !== null) {
      recordMomentum("nifty", { at: new Date(NOW.getTime() - 5 * 60_000).toISOString(), close: 24500, vwap: 24480, ema9: 24490, ema21: 24480, atr });
    }
    const { snap, strike } = snapshotWithBid(bid, "2099-12-31");
    const engine = new PaperTradingEngine({ accountCapital: 10_000_000 }, { allowMock: false });
    const trade = openTrade(strike, 100, "2099-12-31");
    trade.entryTimestamp = new Date(NOW.getTime() - entryAgoMin * 60_000).toISOString();
    engine.setTrades([trade]);
    assert.equal(engine.evaluateOpenTrades(snap, NOW).ok, true);
    return engine.getTrade(trade.id)!;
  }

  it("ATR null -> TIME_EXIT_45M fires at 45 min unconditionally", () => {
    const at46 = runAged(100, null, 46);
    assert.equal(at46.status, "CLOSED");
    assert.equal(at46.exitReason, "TIME_EXIT_45M");
    const at44 = runAged(100, null, 44);
    assert.equal(at44.status, "OPEN", "no exit before 45 minutes");
  });

  it("ATR fresh -> conditional TIME_STOP, not unconditional", () => {
    // Reachable T1 (ATR 300): the trade holds at 46 minutes, and no 45-minute exit fires.
    const reachable = runAged(100, 300, 46);
    assert.equal(reachable.status, "OPEN");
    assert.equal(reachable.exitReason, null);
    // Unreachable T1 (ATR 3): the same trade closes as TIME_STOP, not as TIME_EXIT_45M.
    const unreachable = runAged(100, 3, 46);
    assert.equal(unreachable.exitReason, "TIME_STOP");
  });
});
