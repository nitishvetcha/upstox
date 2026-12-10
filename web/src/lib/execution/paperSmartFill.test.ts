import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { simulateSmartFill, singleLegMaxEntry } from "./paperSmartFill.ts";

const book = {
  buy: [{ price: 99, quantity: 50 }],
  sell: [{ price: 101, quantity: 50 }],
};
const quote = { bid: 99, ask: 101 }; // mid 100

describe("simulated smart fill: Max Entry refusal", () => {
  it("refuses an OPEN BUY whose simulated book fill is above Max Entry", () => {
    const { record, refused } = simulateSmartFill({ action: "OPEN", legSide: "BUY", quote, depth: book, qty: 10, maxEntry: 100.5 });
    assert.equal(record.simulatedBookFill, 101);
    assert.equal(record.maxEntry, 100.5);
    assert.match(refused ?? "", /simulated book fill 101 above Max Entry 100.5/);
  });

  it("allows the same OPEN BUY when Max Entry clears the book fill", () => {
    const { refused } = simulateSmartFill({ action: "OPEN", legSide: "BUY", quote, depth: book, qty: 10, maxEntry: 102 });
    assert.equal(refused, null);
  });

  it("never refuses a CLOSE, even when the book is above a Max Entry", () => {
    const { record, refused } = simulateSmartFill({ action: "CLOSE", legSide: "BUY", quote, depth: book, qty: 10, maxEntry: 90 });
    assert.equal(refused, null);
    assert.equal(record.maxEntry, null);
  });

  it("does not cap an OPEN SELL leg", () => {
    const { refused } = simulateSmartFill({ action: "OPEN", legSide: "SELL", quote, depth: book, qty: 10, maxEntry: 90 });
    assert.equal(refused, null);
  });

  it("does not cap when no Max Entry applies (spreads, unknown lot)", () => {
    const { record, refused } = simulateSmartFill({ action: "OPEN", legSide: "BUY", quote, depth: book, qty: 10, maxEntry: null });
    assert.equal(refused, null);
    assert.equal(record.maxEntry, null);
  });
});

describe("simulated smart fill: telemetry", () => {
  it("records expected mid vs the book fill as adverse bps on an OPEN BUY", () => {
    const { record } = simulateSmartFill({ action: "OPEN", legSide: "BUY", quote, depth: book, qty: 10, maxEntry: null });
    assert.equal(record.expectedMid, 100);
    assert.equal(record.simulatedBookFill, 101);
    assert.equal(record.slippageBps, 100); // (101 - 100) / 100 × 10,000
  });

  it("prices a CLOSE of a BUY leg against the bid side, so a worse sell shows as a positive gap", () => {
    const { record } = simulateSmartFill({ action: "CLOSE", legSide: "BUY", quote, depth: book, qty: 10, maxEntry: null });
    assert.equal(record.simulatedBookFill, 99);
    assert.equal(record.slippageBps, 100); // (100 - 99) / 100 × 10,000: selling below mid is worse
  });

  it("returns null fills and gaps without a usable book, but keeps the mid", () => {
    const { record, refused } = simulateSmartFill({ action: "OPEN", legSide: "BUY", quote, depth: null, qty: 10, maxEntry: 90 });
    assert.equal(record.expectedMid, 100);
    assert.equal(record.simulatedBookFill, null);
    assert.equal(record.slippageBps, null);
    assert.equal(refused, null, "no book, no refusal");
  });

  it("returns a null mid when the quote is missing or crossed", () => {
    assert.equal(simulateSmartFill({ action: "OPEN", legSide: "BUY", quote: null, depth: book, qty: 10, maxEntry: null }).record.expectedMid, null);
    assert.equal(simulateSmartFill({ action: "OPEN", legSide: "BUY", quote: { bid: 101, ask: 99 }, depth: book, qty: 10, maxEntry: null }).record.expectedMid, null);
  });
});

describe("single-leg Max Entry", () => {
  it("is null for a spread (two legs)", () => {
    assert.equal(singleLegMaxEntry({
      legs: [{ side: "BUY", ltp: 50 }, { side: "SELL", ltp: 30 }], stop: 40, target1: 70, lotSize: 50,
    }), null);
  });

  it("is null for a single SELL leg, or when stop or target is missing", () => {
    assert.equal(singleLegMaxEntry({ legs: [{ side: "SELL", ltp: 50 }], stop: 40, target1: 70, lotSize: 50 }), null);
    assert.equal(singleLegMaxEntry({ legs: [{ side: "BUY", ltp: 50 }], stop: null, target1: 70, lotSize: 50 }), null);
    assert.equal(singleLegMaxEntry({ legs: [{ side: "BUY", ltp: 50 }], stop: 40, target1: null, lotSize: 50 }), null);
  });

  it("gives a finite ceiling for a single BUY leg with a stop and target", () => {
    const max = singleLegMaxEntry({ legs: [{ side: "BUY", ltp: 50 }], stop: 40, target1: 70, lotSize: 50 });
    assert.equal(typeof max, "number");
    assert.ok(Number.isFinite(max as number));
  });
});
