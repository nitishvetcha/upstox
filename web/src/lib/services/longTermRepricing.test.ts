// Long-term valuation at the current price, and the as-of provenance of the fundamentals behind it.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { evaluateLongTerm, snapshotReference } from "./longTermEvaluator.ts";
import type { FundamentalsBundle } from "./longTermFundamentals.ts";
import type { DailyBar } from "../stockV2/swingV1.ts";

// 260 bars ending on 2026-11-04 (the fetch date), closing at 100.
const dayOf = (i: number) => new Date(Date.UTC(2026, 10, 4) - (259 - i) * 86_400_000).toISOString().slice(0, 10);
const candles: DailyBar[] = Array.from({ length: 260 }, (_, i) => ({ date: dayOf(i), open: 100, high: 101, low: 99, close: 100, volume: 1000 }));
const fetchedAt = "2026-11-04T04:30:00.000Z"; // 10:00 IST on 2026-11-04
const now = new Date("2026-11-04T04:35:00.000Z");

function bundle(overrides: Partial<FundamentalsBundle> = {}): FundamentalsBundle {
  return {
    isin: "INE000000000", fetchedAt, errors: [], liabilityToAsset: null, operatingCashFlow: null, holdings: null, corporateActions: null,
    keyRatios: { "P/E": { company: 20, sector: 25 }, "P/B": { company: 3, sector: 4 } },
    revenue: [{ period: "Mar 2026", value: 100, change: 5 }],
    netProfit: [{ period: "Mar 2026", value: 10, change: 5 }],
    ...overrides,
  };
}

describe("snapshotReference", () => {
  it("takes the close on the IST date of the fetch", () => {
    assert.deepEqual(snapshotReference(candles, fetchedAt), { date: "2026-11-04", close: 100 });
  });
  it("is null when the bundle has no fetch time", () => {
    assert.equal(snapshotReference(candles, null), null);
  });
});

describe("evaluateLongTerm: valuation at the current price", () => {
  it("scales the served P/E by price over the snapshot close, and derives earnings yield from it", () => {
    // The fetch-date close stays 100 (the snapshot basis); the live price has moved to 150.
    const r = evaluateLongTerm({ symbol: "TEST", capital: 25_000, now, ltp: 150, fundamentals: bundle(), candles });
    assert.equal(r.valuation.pe, 20, "served P/E is kept as served");
    assert.equal(r.valuation.peRepriced, 30, "20 x 150 / 100");
    assert.equal(r.valuation.pbRepriced, 4.5, "3 x 150 / 100");
    assert.equal(r.valuation.earningsYieldPct, 3.33);
    assert.equal(r.valuation.valuationBasis, "REPRICED_AT_CURRENT_PRICE");
    assert.deepEqual(r.valuation.repricedFrom, { date: "2026-11-04", close: 100 });
  });
  it("keeps the served multiples and says so when there is no price basis", () => {
    const r = evaluateLongTerm({ symbol: "TEST", capital: 25_000, now, ltp: 150, fundamentals: bundle({ fetchedAt: null as never, keyRatios: { "P/E": { company: 20, sector: 25 } } as never }), candles: [] });
    assert.equal(r.valuation.peRepriced, null);
    assert.equal(r.valuation.valuationBasis, "SNAPSHOT_AS_SERVED");
  });
});

describe("evaluateLongTerm: provenance", () => {
  it("names the fiscal period the fundamentals are as of, and the fetch time", () => {
    const r = evaluateLongTerm({ symbol: "TEST", capital: 25_000, now, ltp: 100, fundamentals: bundle(), candles });
    assert.equal(r.fundamentals.asOf, "Mar 2026");
    assert.equal(r.fundamentals.fetchedAt, fetchedAt);
    assert.equal(r.fundamentals.source, "Upstox fundamentals");
  });
  it("labels the price as a live quote only when one is passed, else as the last close", () => {
    const live = evaluateLongTerm({ symbol: "TEST", capital: 25_000, now, ltp: 100, fundamentals: bundle(), candles });
    const close = evaluateLongTerm({ symbol: "TEST", capital: 25_000, now, ltp: null, fundamentals: bundle(), candles });
    assert.equal(live.plan.priceSource, "LIVE_QUOTE");
    assert.equal(close.plan.priceSource, "LAST_CLOSE");
  });
  it("reports unavailable fundamentals instead of an as-of date", () => {
    const r = evaluateLongTerm({ symbol: "TEST", capital: 25_000, now, ltp: 100, fundamentals: null, candles });
    assert.equal(r.fundamentals.asOf, null);
    assert.equal(r.fundamentals.source, "unavailable");
  });
});
