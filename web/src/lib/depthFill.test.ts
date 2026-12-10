import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { walkDepth } from "./depthFill.ts";

const asks = [{ price: 100, quantity: 50 }, { price: 101, quantity: 50 }, { price: 103, quantity: 100 }];

describe("walkDepth (5-level book fill)", () => {
  it("fills across partial levels at a volume-weighted average", () => {
    // 80 units: 50 @100 + 30 @101 = (5000 + 3030) / 80 = 100.375, rounded to paise
    const f = walkDepth(asks, 80, "BUY", 0.01)!;
    assert.equal(f.fillPrice, 100.38);
    assert.equal(f.levelsUsed, 2);
    assert.equal(f.filledQty, 80);
    assert.equal(f.unfilledQty, 0);
  });

  it("a fill inside the best level is exactly the best price", () => {
    assert.equal(walkDepth(asks, 20, "BUY", 0.01)!.fillPrice, 100);
  });

  it("sorts the book itself: a SELL walks the bids dearest first and an out-of-order input still fills correctly", () => {
    const bids = [{ price: 98, quantity: 40 }, { price: 99, quantity: 40 }];
    const f = walkDepth(bids, 50, "SELL", 0.01)!;
    // 40 @99 + 10 @98 = (3960 + 980) / 50 = 98.8
    assert.equal(f.fillPrice, 98.8);
  });

  it("prices any remainder beyond the visible depth at the deepest level moved against us by the tail slippage", () => {
    // 250 requested, 200 visible (50@100, 50@101, 100@103); the remaining 50 are priced at 103 * 1.01
    const f = walkDepth(asks, 250, "BUY", 0.01)!;
    assert.equal(f.filledQty, 200);
    assert.equal(f.unfilledQty, 50);
    const expected = Math.round(((50 * 100 + 50 * 101 + 100 * 103 + 50 * 103 * 1.01) / 250) * 100) / 100;
    assert.equal(f.fillPrice, expected);
  });

  it("returns null when there is no usable level (caller falls back to the flat slippage model)", () => {
    assert.equal(walkDepth([], 10, "BUY", 0.01), null);
    assert.equal(walkDepth([{ price: 0, quantity: 5 }, { price: 100, quantity: 0 }], 10, "BUY", 0.01), null);
    assert.equal(walkDepth(asks, 0, "BUY", 0.01), null);
  });
});
