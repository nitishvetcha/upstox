import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { plainNextAction } from "./nextAction.ts";

const pick = { stopLoss: 1744.5, targets: [2100] };

describe("plain-English next action", () => {
  it("near the +1.5R breakeven trigger: prepare to move the GTT stop to entry", () => {
    const a = plainNextAction({ stopLoss: 1900, targets: [2100] }, 2048, 2049.79, 10);
    assert.equal(a.tone, "amber");
    assert.equal(a.text, "Almost at Breakeven Trigger (₹2,050) — prepare to move GTT SL to Entry");
  });

  it("within 5% of the stop: let the GTT handle it, do not average down", () => {
    const a = plainNextAction(pick, 1790, 1850, 2.0);
    assert.equal(a.tone, "red");
    assert.equal(a.text, "Near Stop-Loss (₹1,744.50) — let GTT handle exit, do not average down");
  });

  it("a stop 3% away is not a warning: swing-v1 starts at -4.5%", () => {
    assert.equal(plainNextAction(pick, 1790, 1850, 3).tone, "sky");
  });

  it("the warning starts at 2.5% from the stop, inclusive", () => {
    assert.equal(plainNextAction(pick, 1790, 1850, 2.5).tone, "red");
  });

  it("otherwise: on track, holding for the target and keeping the stop", () => {
    const a = plainNextAction(pick, 1950, 1850, 12);
    assert.equal(a.tone, "sky");
    assert.equal(a.text, "On Track — hold for Target ₹2,100, keep SL at ₹1,744.50");
  });

  it("with no live quote, the breakeven and stop rules cannot fire", () => {
    assert.equal(plainNextAction(pick, null, 1850, null).tone, "sky");
  });

  it("the breakeven rule takes precedence over the stop rule when both could apply", () => {
    assert.equal(plainNextAction({ stopLoss: 100, targets: [120] }, 110, 110.5, 2).tone, "amber");
  });
});
