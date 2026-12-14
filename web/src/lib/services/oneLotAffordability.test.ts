import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { oneLotBlock } from "./oneLotAffordability.ts";

// Capital ₹10,000 and 1.5% per trade (₹150), as on the Render env.
const base = { accountCapital: 10_000, riskPerTradePercent: 1.5 };

describe("oneLotBlock", () => {
  it("blocks SENSEX 84400 PE from the live feed: 1 lot costs more than the account", () => {
    // Entry 555.30, stop 388.71, lot 25 (live candidate, 2026-12-14 feed).
    const b = oneLotBlock({ ...base, entry: 555.3, stop: 388.71, lotSize: 25 });
    assert.equal(b?.code, "ONE_LOT_OVER_CAPITAL");
  });

  it("blocks when the outlay fits but the 1-lot stop-loss is above the per-trade cap", () => {
    // 100 × 30 = ₹3,000 outlay; stop 50 points × 30 = ₹1,500 SL, far above ₹150.
    const b = oneLotBlock({ ...base, entry: 100, stop: 50, lotSize: 30 });
    assert.equal(b?.code, "ONE_LOT_SL_OVER_TRADE_CAP");
  });

  it("passes a 1-lot trade that fits capital and the per-trade cap", () => {
    // 20 × 30 = ₹600 outlay; stop 15 points × 30 = ₹450 is above ₹150, so use a 4-point stop: ₹120.
    assert.equal(oneLotBlock({ ...base, entry: 20, stop: 16, lotSize: 30 }), null);
  });

  it("fails closed on a missing or zero entry price", () => {
    assert.equal(oneLotBlock({ ...base, entry: 0, stop: 0, lotSize: 30 })?.code, "ONE_LOT_UNPRICED");
  });
});
