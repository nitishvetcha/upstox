import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { atmRow, buildLabAnalysis, labBreakevenStop, premiumLevels } from "./premium.ts";
import { mockSnapshotTradeInputs as mockSnapshot } from "../testFixtures/mockSnapshotTradeInputs.ts";
import type { OptionRow, Snapshot } from "../types.ts";

const M = new Date("2026-10-05T07:00:00Z");

describe("premiumLevels (per-profile rules from LAB_RULES)", () => {
  it("candle: 25% premium stop, Target 1 at +1.5R, breakeven at +1R of that risk", () => {
    assert.deepEqual(premiumLevels("lab-candle-5m", 100), { risk: 25, stop: 75, target1: 137.5, breakeven: 125 });
  });
  it("scalp: 18% premium stop, Target 1 at +22%, no breakeven trail", () => {
    assert.deepEqual(premiumLevels("lab-scalp-2m", 100), { risk: 18, stop: 82, target1: 122, breakeven: null });
  });
});

describe("labBreakevenStop", () => {
  const trade = { entryPrice: 100, stopLoss: 75 };
  it("moves the stop to entry once the mark reaches the breakeven R", () => {
    assert.equal(labBreakevenStop({ ...trade, currentPrice: 125 }, 1), 100);
  });
  it("does not move below the breakeven R, without a mark, when there is no risk, or with no trail", () => {
    assert.equal(labBreakevenStop({ ...trade, currentPrice: 124.99 }, 1), null);
    assert.equal(labBreakevenStop({ ...trade, currentPrice: null }, 1), null);
    assert.equal(labBreakevenStop({ entryPrice: 100, stopLoss: 100, currentPrice: 150 }, 1), null);
    assert.equal(labBreakevenStop({ ...trade, currentPrice: 150 }, null), null);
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

// Replaces the ATM call quote in the shared fixture, so a test controls the bid, ask and LTP exactly.
function withCallQuote(snap: Snapshot, strike: number, quote: { ltp: number; bid: number; ask: number }): Snapshot {
  return { ...snap, chain: snap.chain.map((r) => (r.strike === strike ? { ...r, call: { ...r.call, ...quote } } : r)) };
}

describe("buildLabAnalysis field mapping", () => {
  it("candle: maps a fresh executable quote into the single-leg plan the engine consumes", () => {
    // ATM, the contract the collector picks: liquid enough to pass the execution filters (far strikes are thin).
    const snap = mockSnapshot("nifty", M);
    const row = atmRow(snap.chain, snap.spot)!;
    const a = buildLabAnalysis(snap, { profile: "lab-candle-5m", direction: "LONG", strike: row.strike, optionType: "CE" }, M);
    const ask = row.call.ask!;
    const levels = premiumLevels("lab-candle-5m", ask);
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

  it("scalp: the same contract maps to the 18% stop, 22% target and the scalp plan name", () => {
    const base = mockSnapshot("nifty", M);
    const strike = atmRow(base.chain, base.spot)!.strike;
    const snap = withCallQuote(base, strike, { ltp: 100, bid: 99.9, ask: 100.1 }); // 0.2% gap, inside the limit
    const a = buildLabAnalysis(snap, { profile: "lab-scalp-2m", direction: "LONG", strike, optionType: "CE" }, M);
    const levels = premiumLevels("lab-scalp-2m", 100.1);
    assert.equal(a.status, "TRADE", a.blockers.join("; "));
    assert.equal(a.plan?.strategy, "Lab Scalp 2m Momentum");
    assert.equal(a.plan?.stop, levels.stop);
    assert.equal(a.plan?.target1, levels.target1);
    assert.equal(a.plan?.breakevens[0], strike + 100.1);
  });

  it("scalp: refuses a bid-ask gap above 0.8% of LTP, while the candle profile still trades the same quote", () => {
    const base = mockSnapshot("nifty", M);
    const strike = atmRow(base.chain, base.spot)!.strike;
    const snap = withCallQuote(base, strike, { ltp: 100, bid: 99.25, ask: 100.75 }); // 1.5% gap
    const scalp = buildLabAnalysis(snap, { profile: "lab-scalp-2m", direction: "LONG", strike, optionType: "CE" }, M);
    assert.equal(scalp.status, "NO TRADE");
    assert.match(scalp.blockers[0] ?? "", /bid-ask gap 1\.50% of LTP is above the 0\.8% limit/);
    const candle = buildLabAnalysis(snap, { profile: "lab-candle-5m", direction: "LONG", strike, optionType: "CE" }, M);
    assert.equal(candle.status, "TRADE", candle.blockers.join("; "));
  });

  it("refuses a contract that is not in the live chain, with the reason in blockers", () => {
    const a = buildLabAnalysis(mockSnapshot("nifty", M), { profile: "lab-candle-5m", direction: "SHORT", strike: 1, optionType: "PE" }, M);
    assert.equal(a.status, "NO TRADE");
    assert.equal(a.plan, null);
    assert.match(a.blockers[0] ?? "", /not in the live chain/);
  });
});
