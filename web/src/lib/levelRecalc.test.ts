import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { grossPnl, impliedStopPct, recalcSwingLevels, SWING_DEFAULT_STOP_PCT } from "./levelRecalc.ts";

describe("swing levels from entry price", () => {
  it("defaults the stop to -4.5% and derives target 1 (+2.5R) and breakeven (+1.5R) from it", () => {
    const l = recalcSwingLevels(300);
    assert.equal(l.stopPct, SWING_DEFAULT_STOP_PCT);
    assert.equal(l.stopLoss, 286.5);
    assert.equal(l.riskPerShare, 13.5);
    assert.equal(l.target1, 333.75);
    assert.equal(l.breakevenTrigger, 320.25);
  });

  it("changing the entry price recalculates every level, keeping the same stop percentage", () => {
    const a = recalcSwingLevels(300, 4.5);
    const b = recalcSwingLevels(400, 4.5);
    assert.equal(b.stopLoss, 382);
    assert.equal(b.target1, 400 + 2.5 * 18);
    assert.equal(b.breakevenTrigger, 400 + 1.5 * 18);
    assert.ok(b.target1 > a.target1);
    assert.equal(impliedStopPct(400, b.stopLoss), 4.5);
  });

  it("the stop percentage can be overridden", () => {
    const l = recalcSwingLevels(200, 3);
    assert.equal(l.stopLoss, 194);
    assert.equal(l.target1, 200 + 2.5 * 6);
  });
});

describe("position P&L", () => {
  it("is gross move times quantity, before delivery charges", () => {
    assert.equal(grossPnl(100, 110, 7), 70);
    assert.equal(grossPnl(100, 90, 7), -70);
  });
});
