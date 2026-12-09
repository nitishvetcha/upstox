import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { annotatePickQuality } from "./swingLiveScanner.ts";
import type { DailyBar } from "./swingV1.ts";
import type { SwingScanResult } from "./swingLiveScanner.ts";

const NOW = new Date("2099-01-05T10:15:00.000Z"); // 15:45 IST
const bar = (date: string, open: number, close: number): DailyBar => ({ date, open, high: Math.max(open, close), low: Math.min(open, close), close, volume: 1 } as DailyBar);
const pickResult = (symbol: string): SwingScanResult =>
  ({ status: "PICK", scannedAt: "", signalDate: "2099-01-05", universeCount: 1, qualifiedCount: 1, pick: { symbol } as never } as SwingScanResult);

describe("swing pick data quality", () => {
  it("marks the quote LIVE only when the pick's bar came from a live exchange quote", () => {
    const quotes = new Map([["BEL", { ltp: 300, exchangeTimestamp: "2099-01-05T10:14:00.000Z" }]]);
    const out = annotatePickQuality(pickResult("BEL"), new Map([["BEL", [bar("2099-01-04", 290, 295)]]]), quotes, NOW);
    assert.equal(out.pick?.quoteStatus, "LIVE");
  });

  it("is UNAVAILABLE when no live quote was fetched for the pick", () => {
    const out = annotatePickQuality(pickResult("BEL"), new Map([["BEL", [bar("2099-01-04", 290, 295)]]]), new Map(), NOW);
    assert.equal(out.pick?.quoteStatus, "UNAVAILABLE");
  });

  it("fails the price-gap guard on an unadjusted move above the limit, and passes otherwise", () => {
    const gapped = [bar("2099-01-02", 100, 100), bar("2099-01-03", 40, 41)];
    const clean = [bar("2099-01-02", 100, 101), bar("2099-01-03", 102, 103)];
    assert.equal(annotatePickQuality(pickResult("GAP"), new Map([["GAP", gapped]]), new Map(), NOW).pick?.priceGapGuard, "FAILED");
    assert.equal(annotatePickQuality(pickResult("OK"), new Map([["OK", clean]]), new Map(), NOW).pick?.priceGapGuard, "PASS");
  });

  it("leaves a no-setup result untouched", () => {
    const none = { status: "NO_SETUP", scannedAt: "", signalDate: "", universeCount: 0, qualifiedCount: 0, pick: null } as SwingScanResult;
    assert.equal(annotatePickQuality(none, new Map(), new Map(), NOW), none);
  });
});
