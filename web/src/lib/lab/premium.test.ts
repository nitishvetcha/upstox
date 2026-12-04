import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { atmRow, buildLabAnalysis, candlePremiumLevels, labBreakevenStop } from "./premium.ts";
import { mockSnapshotTradeInputs as mockSnapshot } from "../testFixtures/mockSnapshotTradeInputs.ts";
import type { OptionRow } from "../types.ts";

const M = new Date("2026-10-05T07:00:00Z");

describe("candlePremiumLevels (decision 4: -25% stop, +1.5R target, +1R breakeven)", () => {
  it("places the stop 25% below entry and targets and breakeven in R multiples of that risk", () => {
    assert.deepEqual(candlePremiumLevels(100), { risk: 25, stop: 75, target1: 137.5, breakeven: 125 });
  });
});

describe("labBreakevenStop", () => {
  const trade = { entryPrice: 100, stopLoss: 75 };
  it("moves the stop to entry once the mark is +1R", () => {
    assert.equal(labBreakevenStop({ ...trade, currentPrice: 125 }), 100);
  });
  it("does not move below +1R, without a mark, or when there is no risk", () => {
    assert.equal(labBreakevenStop({ ...trade, currentPrice: 124.99 }), null);
    assert.equal(labBreakevenStop({ ...trade, currentPrice: null }), null);
    assert.equal(labBreakevenStop({ entryPrice: 100, stopLoss: 100, currentPrice: 150 }), null);
  });
});

describe("atmRow", () => {
  const row = (strike: number) => ({ strike }) as OptionRow;
  it("picks the strike nearest spot, and the lower strike on a tie", () => {
    assert.equal(atmRow([row(90), row(100), row(110)], 104)?.strike, 100);
    assert.equal(atmRow([row(100), row(110)], 105)?.strike, 100);
    assert.equal(atmRow([], 105), null);
  });
});

describe("buildLabAnalysis field mapping", () => {
  it("maps a fresh executable quote into the single-leg plan the engine consumes", () => {
    // ATM, the contract the collector picks: liquid enough to pass the execution filters (far strikes are thin).
    const snap = mockSnapshot("nifty", M);
    const row = atmRow(snap.chain, snap.spot)!;
    const a = buildLabAnalysis(snap, { direction: "LONG", strike: row.strike, optionType: "CE" }, M);
    const ask = row.call.ask!;
    const levels = candlePremiumLevels(ask);
    assert.equal(a.status, "TRADE", a.blockers.join("; "));
    assert.equal(a.plan?.strategy, "Lab Candle 5m ORB");
    assert.deepEqual(a.plan?.legs, [{ side: "BUY", type: "CE", strike: row.strike, ltp: row.call.ltp }]);
    assert.equal(a.plan?.entry, ask);
    assert.deepEqual(a.plan?.entryZone, [row.call.bid, ask]);
    assert.equal(a.plan?.stop, levels.stop);
    assert.equal(a.plan?.target1, levels.target1);
    assert.equal(a.plan?.target2, levels.target1);
    assert.equal(a.plan?.rr, 1.5);
    assert.deepEqual(a.candidates, [a.plan]);
    assert.equal(a.bias, "BULLISH");
    assert.equal(a.regime, "BULLISH");
    assert.deepEqual(a.factors, []);
    assert.equal(a.total, 0);
  });

  it("refuses a contract that is not in the live chain, with the reason in blockers", () => {
    const a = buildLabAnalysis(mockSnapshot("nifty", M), { direction: "SHORT", strike: 1, optionType: "PE" }, M);
    assert.equal(a.status, "NO TRADE");
    assert.equal(a.plan, null);
    assert.match(a.blockers[0] ?? "", /not in the live chain/);
  });
});
