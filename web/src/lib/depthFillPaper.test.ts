import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { calculateEntryFill, calculateExitFill } from "./paperEngine.ts";
import type { Quote } from "./types.ts";

const leg = { side: "BUY" as const, type: "CE" as const, strike: 22000, ltp: 100 };
const quote = (depth: Quote["depth"]): Quote => ({
  ltp: 100, bid: 99, ask: 101, oi: 0, chgOi: null, volume: 0, iv: null, delta: null, depth,
});
const book = {
  buy: [{ price: 99, quantity: 50 }, { price: 98, quantity: 50 }],   // bids
  sell: [{ price: 101, quantity: 50 }, { price: 103, quantity: 50 }], // asks
};

describe("paper fills walk the order book when depth and a lot size are known", () => {
  it("a BUY entry lifts the asks across partial levels (a)", () => {
    const f = calculateEntryFill(leg, quote(book), 1.0, 80);
    // 50 @101 + 30 @103 = (5050 + 3090) / 80 = 101.75
    assert.equal(f.source, "DEPTH_WALK");
    assert.equal(f.fillPrice, 101.75);
  });

  it("a SELL exit into the bids is a walk too, with the flat slippage only as the tail", () => {
    const sellLeg = { ...leg, side: "BUY" as const, entryFillPrice: 100, currentPrice: 100 };
    const f = calculateExitFill(sellLeg as never, quote(book), 1.0, 60);
    // sell 60 into bids: 50 @99 + 10 @98 = (4950 + 980) / 60 = 98.83
    assert.equal(f.source, "DEPTH_WALK");
    assert.equal(f.fillPrice, 98.83);
  });

  it("the book is never wider than it looks: beyond the visible depth the tail is priced worse (a)", () => {
    const f = calculateEntryFill(leg, quote(book), 1.0, 200);
    assert.equal(f.source, "DEPTH_WALK");
    // visible 100 units: 50@101 + 50@103; remaining 100 at 103 * 1.01 = 104.03
    assert.equal(f.fillPrice, Math.round(((50 * 101 + 50 * 103 + 100 * 103 * 1.01) / 200) * 100) / 100);
  });

  it("falls back to the flat model when the quote has no depth (b)", () => {
    const f = calculateEntryFill(leg, quote(null), 1.0, 80);
    assert.equal(f.source, "ASK");
    assert.equal(f.fillPrice, Math.round(101 * 1.01 * 100) / 100);
  });

  it("falls back to the flat model when no lot size is given (b)", () => {
    const f = calculateEntryFill(leg, quote(book), 1.0);
    assert.equal(f.source, "ASK");
  });

  it("falls back when the book has no usable level on that side (b)", () => {
    const f = calculateEntryFill(leg, quote({ buy: book.buy, sell: [] }), 1.0, 80);
    assert.equal(f.source, "ASK");
  });
});
