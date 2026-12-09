// Phase 2 swing checks: the unadjusted-gap guard fails closed, quote freshness is explicit, and daily corporate-action
// adjustment is applied only to verified records.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { evaluateSingleStockSwingModeB, firstUnadjustedGap } from "./swingCheck.ts";
import { adjustDailyBackward, type CorporateActionEvent } from "./dataset.ts";
import type { DailyBar } from "./swingV1.ts";

// Bars end on 2026-11-04 so the quote's session date is the last bar's date.
const dayOf = (i: number) => new Date(Date.UTC(2026, 10, 4) - (59 - i) * 86_400_000).toISOString().slice(0, 10);
function bars(n: number, close = 100): DailyBar[] {
  return Array.from({ length: n }, (_, i) => ({ date: dayOf(i), open: close, high: close + 1, low: close - 1, close, volume: 100_000 }));
}
// 2026-11-04 10:00 IST: a trading day inside market hours.
const MARKET_OPEN = new Date("2026-11-04T04:30:00Z");

describe("firstUnadjustedGap", () => {
  it("flags an open more than 25% away from the prior close, and ignores a 10% move", () => {
    const b = bars(5);
    b[3] = { ...b[3]!, open: 50 };
    const gap = firstUnadjustedGap(b);
    assert.equal(gap?.date, dayOf(3));
    assert.equal(gap?.movePct, -50);
    const ok = bars(5);
    ok[2] = { ...ok[2]!, open: 110 };
    assert.equal(firstUnadjustedGap(ok), null);
  });
});

describe("evaluateSingleStockSwingModeB: fail closed on an unadjusted gap", () => {
  it("returns NO_TRADE with the gap as the first reason, and says so in dataQuality", () => {
    const b = bars(60, 100);
    b[50] = { ...b[50]!, open: 40, high: 41, low: 39, close: 40 };
    const r = evaluateSingleStockSwingModeB({ symbol: "TEST", stockBars: b, niftyBars: bars(60, 20000), now: MARKET_OPEN });
    assert.equal(r.verdict, "NO_TRADE");
    assert.match(r.failedReasons[0] ?? "", /Unadjusted price gap -60% on/);
    assert.equal(r.dataQuality.unadjustedGap.flagged, true);
  });
});

describe("quote freshness is explicit", () => {
  const base = bars(60, 100);
  const last = base[base.length - 1]!;
  it("STALE when the quote is 42 minutes old during market hours", () => {
    const r = evaluateSingleStockSwingModeB({
      symbol: "TEST", stockBars: base, niftyBars: bars(60, 20000), now: MARKET_OPEN,
      liveQuote: { ltp: last.close, open: last.close, exchangeTimestamp: new Date(MARKET_OPEN.getTime() - 42 * 60_000).toISOString(), sessionDate: "2026-11-04" },
    });
    assert.equal(r.dataQuality.quote.status, "STALE");
    assert.equal(r.dataQuality.quote.ageMinutes, 42);
  });
  it("UNAVAILABLE when no quote came back, and the check says it ran on the last daily bar", () => {
    const r = evaluateSingleStockSwingModeB({ symbol: "TEST", stockBars: base, niftyBars: bars(60, 20000), now: MARKET_OPEN, liveQuote: null });
    assert.equal(r.dataQuality.quote.status, "UNAVAILABLE");
    assert.match(r.dataQuality.quote.detail, /last completed daily bar/);
  });
});

describe("adjustDailyBackward", () => {
  const b = bars(4, 200);
  it("rescales bars before the ex-date for a verified split only", () => {
    const verified: CorporateActionEvent = { symbol: "TEST", exDate: dayOf(2), factor: 0.5, verdict: "VERIFIED" };
    const out = adjustDailyBackward(b, "TEST", [verified]);
    assert.equal(out.applied, 1);
    assert.equal(out.bars[0]!.close, 100, "before the ex-date: price halved");
    assert.equal(out.bars[0]!.volume, 200_000, "volume doubled");
    assert.equal(out.bars[2]!.close, 200, "ex-date and after are unchanged");
  });
  it("applies nothing for a contradicted record, and counts it as skipped", () => {
    const contradicted: CorporateActionEvent = { symbol: "TEST", exDate: dayOf(2), factor: 0.5, verdict: "CONTRADICTED (no price step at ex-date)" };
    const out = adjustDailyBackward(b, "TEST", [contradicted]);
    assert.equal(out.applied, 0);
    assert.equal(out.skipped, 1);
    assert.deepEqual(out.bars, b);
  });
});
