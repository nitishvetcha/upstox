// Milestone math: post-tax breakeven, the +0.6R and 85%-of-T1 triggers, and dedupe on what was already sent.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { dueMilestones, MILESTONE_BE_KEY, MILESTONE_T1_KEY, netPnlAt, postTaxBreakevenPrice } from "./tradeMilestones.ts";

describe("postTaxBreakevenPrice", () => {
  it("is above entry by the round-trip cost, and netPnlAt is zero or positive there", () => {
    const be = postTaxBreakevenPrice(100, 65);
    assert.ok(be > 100, `breakeven ${be} must sit above entry 100`);
    assert.ok(netPnlAt(100, be, 65) >= 0, "net at breakeven is not negative");
    assert.ok(netPnlAt(100, be - 0.05, 65) < 0, "a paisa below breakeven is a loss");
  });
});

describe("dueMilestones", () => {
  const base = { entry: 100, t1: 140, lot: 65, riskAmount: 2000, sent: [] as string[] };

  it("the BE milestone fires exactly when net profit reaches +0.6R after charges", () => {
    // First LTP (in paise) where the net reaches 0.6 x riskAmount: the milestone must fire there and not one paisa below.
    let ltp = 100;
    while (!dueMilestones({ ...base, ltp }).includes(MILESTONE_BE_KEY)) ltp = Math.round((ltp + 0.01) * 100) / 100;
    assert.ok(netPnlAt(100, ltp, 65) >= 0.6 * 2000, "net at the trigger is at least +0.6R");
    assert.ok(netPnlAt(100, ltp - 0.01, 65) < 0.6 * 2000, "one paisa lower it has not fired");
    assert.deepEqual(dueMilestones({ ...base, ltp: 101 }), [], "a small gain does not fire it");
  });

  it("the T1 milestone fires at 85% of T1 and above entry, and not below", () => {
    assert.ok(dueMilestones({ ...base, ltp: 119 }).includes(MILESTONE_T1_KEY), "119 is 85% of 140");
    assert.ok(!dueMilestones({ ...base, ltp: 118 }).includes(MILESTONE_T1_KEY));
  });

  it("does not fire T1 when the entry already sits above 85% of a tight T1", () => {
    assert.deepEqual(dueMilestones({ entry: 110, t1: 110, lot: 65, riskAmount: 2000, ltp: 110, sent: [] }), []);
  });

  it("a milestone already in the sent list is never repeated", () => {
    assert.deepEqual(dueMilestones({ ...base, ltp: 150, sent: [MILESTONE_BE_KEY, MILESTONE_T1_KEY] }), []);
    assert.deepEqual(dueMilestones({ ...base, ltp: 150, sent: [MILESTONE_T1_KEY] }), [MILESTONE_BE_KEY]);
  });

  it("no risk amount means no R, so no BE milestone", () => {
    assert.deepEqual(dueMilestones({ ...base, riskAmount: 0, ltp: 200 }), [MILESTONE_T1_KEY]);
  });
});
