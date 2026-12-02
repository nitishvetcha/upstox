import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DailyBar } from "../stockV2/swingV1.ts";
import type { FundamentalsBundle } from "./longTermFundamentals.ts";
import { evaluateLongTerm } from "./longTermEvaluator.ts";

const NOW = new Date("2026-12-01T05:00:00Z");

// Linear daily closes from `from` to `to` over 260 sessions, +/-1% daily range.
function bars(from: number, to: number, n = 260): DailyBar[] {
  return Array.from({ length: n }, (_, i) => {
    const close = from + ((to - from) * i) / (n - 1);
    return { date: `d${i}`, open: close, high: close * 1.01, low: close * 0.99, close, volume: 1 };
  });
}
const UP = () => bars(100, 200);
const DOWN = () => bars(200, 100);

const strong = (over: Partial<FundamentalsBundle> = {}): FundamentalsBundle => ({
  isin: "INE000000001",
  fetchedAt: NOW.toISOString(),
  keyRatios: {
    "P/E": { company: 20, sector: 25 },
    "P/B": { company: 3, sector: 4 },
    ROE: { company: 18, sector: 16 },
    ROCE: { company: 20, sector: 17 },
  },
  // Four fiscal years of steady growth: 8-10% revenue and 12-15% profit a year.
  revenue: [{ period: "Mar 2026", value: 1300, change: 12 }, { period: "Mar 2025", value: 1200, change: 9 }, { period: "Mar 2024", value: 1100, change: 10 }, { period: "Mar 2023", value: 1000, change: null }],
  netProfit: [{ period: "Mar 2026", value: 200, change: 11 }, { period: "Mar 2025", value: 180, change: 12.5 }, { period: "Mar 2024", value: 160, change: 14.3 }, { period: "Mar 2023", value: 140, change: null }],
  liabilityToAsset: [{ period: "Mar 2026", ratio: 0.5 }],
  operatingCashFlow: [{ period: "Mar 2026", value: 300, change: 10 }],
  holdings: {
    promoters: [{ period: "Mar 2026", value: 50 }, { period: "Dec 2025", value: 49 }],
    fii: [{ period: "Mar 2026", value: 10 }, { period: "Dec 2025", value: 9 }],
    other_dii: [{ period: "Mar 2026", value: 5 }, { period: "Dec 2025", value: 5 }],
  },
  corporateActions: null,
  errors: [],
  ...over,
});

const weak = (): FundamentalsBundle =>
  strong({
    keyRatios: { "P/E": { company: 20, sector: 25 }, "P/B": { company: 3, sector: 4 }, ROE: { company: 5, sector: 16 }, ROCE: { company: 5, sector: 17 } },
    revenue: [{ period: "Mar 2026", value: 1000, change: -2 }],
    netProfit: [{ period: "Mar 2026", value: 200, change: -1 }],
    operatingCashFlow: [{ period: "Mar 2026", value: 50, change: null }],
    liabilityToAsset: [{ period: "Mar 2026", ratio: 0.5 }],
    holdings: {
      promoters: [{ period: "Mar 2026", value: 48 }, { period: "Dec 2025", value: 50 }],
      fii: [{ period: "Mar 2026", value: 8 }, { period: "Dec 2025", value: 10 }],
      other_dii: [{ period: "Mar 2026", value: 4 }, { period: "Dec 2025", value: 5 }],
    },
  });

const input = (candles: DailyBar[], fundamentals: FundamentalsBundle | null, extra: Partial<Parameters<typeof evaluateLongTerm>[0]> = {}) =>
  evaluateLongTerm({ symbol: "TEST", capital: 25_000, now: NOW, ltp: null, fundamentals, candles, ...extra });

describe("long-term horizons", () => {
  it("CORE_LONG_TERM: strong fundamentals, reasonable valuation, uptrend", () => {
    const r = input(UP(), strong());
    assert.equal(r.horizon.code, "CORE_LONG_TERM");
    assert.equal(r.horizon.label, "12–36+ Months (Core Long-Term)");
    assert.equal(r.verdict, "CORE_ACCUMULATE");
    assert.equal(r.subscores.fundamentals, 48);
    assert.equal(r.subscores.valuation, 20);
  });

  it("MEDIUM_POSITIONAL: strong growth and trend but rich valuation against the sector", () => {
    const rich = strong({ keyRatios: { "P/E": { company: 40, sector: 25 }, "P/B": { company: 6, sector: 4 }, ROE: { company: 18, sector: 16 }, ROCE: { company: 20, sector: 17 } } });
    const r = input(UP(), rich);
    assert.equal(r.horizon.code, "MEDIUM_POSITIONAL");
    assert.equal(r.horizon.label, "6–12 Months (Medium-Term Positional)");
    assert.equal(r.verdict, "ACCUMULATE_ON_DIPS");
    assert.equal(r.subscores.valuation, 0);
  });

  it("SHORT_POSITIONAL: strong technicals with average fundamentals", () => {
    const r = input(UP(), weak());
    assert.equal(r.horizon.code, "SHORT_POSITIONAL");
    assert.equal(r.horizon.label, "1–3 Months (Short Positional)");
    assert.equal(r.verdict, "POSITIONAL_ONLY");
    assert.ok(r.subscores.technicals >= 20);
  });

  it("AVOID: weak fundamentals in a downtrend, even with otherwise strong fundamentals", () => {
    const r = input(DOWN(), strong());
    assert.equal(r.horizon.code, "AVOID");
    assert.equal(r.horizon.label, "0 Months (Avoid)");
    // Strong fundamentals below the 200 DMA are a watch, not an avoid: the 200 DMA reclaim is the trigger.
    assert.equal(r.verdict, "WATCHLIST_DOWNTREND");
    assert.ok(r.horizon.reasons.some((x) => /downtrend/.test(x)));
  });
});

describe("sector-relative valuation", () => {
  it("scores P/E and P/B within 1.2x of the sector at 5 points each, at or below it at 10", () => {
    const r = input(UP(), strong({ keyRatios: { "P/E": { company: 27.5, sector: 25 }, "P/B": { company: 4, sector: 4 }, ROE: { company: 18, sector: 16 }, ROCE: { company: 20, sector: 17 } } }));
    assert.equal(r.subscores.valuation, 15);
    assert.equal(r.valuation.verdict, "Reasonable vs sector");
    assert.equal(r.valuation.sectorPe, 25);
  });

  it("reports an unknown valuation when no sector benchmark is served", () => {
    const r = input(UP(), strong({ keyRatios: { ROE: { company: 18, sector: 16 } } }));
    assert.equal(r.subscores.valuation, 0);
    assert.equal(r.valuation.verdict, "Unknown (no sector benchmark)");
    assert.ok(r.dataQuality.missing.includes("P/E vs sector"));
  });
});

describe("partial data", () => {
  it("with no fundamentals, the horizon is limited to technicals and says so", () => {
    const r = input(UP(), null);
    assert.equal(r.subscores.fundamentals, null);
    assert.equal(r.dataQuality.partial, true);
    assert.equal(r.horizon.code, "SHORT_POSITIONAL");
    assert.ok(r.horizon.reasons.some((x) => /Fundamentals unavailable/.test(x)));
    assert.equal(input(DOWN(), null).horizon.code, "AVOID");
  });

  it("a failed endpoint is listed as missing and never scored as a pass", () => {
    const r = input(UP(), strong({ errors: ["cash-flow: /v2/fundamentals/X/cash-flow HTTP 500"], operatingCashFlow: null }));
    assert.equal(r.dataQuality.partial, true);
    assert.ok(r.dataQuality.missing.some((m) => /endpoint failed: cash-flow/.test(m)));
    assert.equal(r.subscores.fundamentals, 42, "cash-flow points are not awarded when the endpoint failed");
  });

  it("a short candle history reports the 200-day gap and leaves the 200-day average empty", () => {
    const r = input(bars(100, 120, 60), strong());
    assert.equal(r.technicals.sma200, null);
    assert.ok(r.dataQuality.missing.some((m) => /200-day window/.test(m)));
  });
});

describe("capital plan", () => {
  it("sizes the quantity from capital and the last price, with a 90-day review date", () => {
    const r = input(UP(), strong(), { ltp: 200 });
    assert.equal(r.plan.price, 200);
    assert.equal(r.plan.qty, 125);
    assert.ok((r.plan.deliveryChargesRoundTripEst ?? 0) > 0);
    assert.equal(r.plan.reviewDate, "2027-03-01");
  });

  it("gives an accumulation zone between the 200-day and 50-day averages, and a review level below price", () => {
    const r = input(UP(), strong());
    assert.ok(r.plan.accumulationZone);
    assert.ok(r.plan.accumulationZone!.low < r.plan.accumulationZone!.high);
    assert.ok(r.plan.reviewLevel! < r.technicals.ltp!);
  });

  it("returns zero quantity when capital cannot buy one share", () => {
    assert.equal(input(UP(), strong(), { capital: 100, ltp: 200 }).plan.qty, 0);
  });
});

describe("corporate actions", () => {
  it("splits dated actions into upcoming and recent", () => {
    const r = input(UP(), strong({
      corporateActions: [
        { name: "Dividend", expiryDate: "14 Dec 2026", amount: 5, ratio: null },
        { name: "Bonus", expiryDate: "20 Nov 2026", amount: null, ratio: "1:1" },
        { name: "Split", expiryDate: "01 Jan 2020", amount: null, ratio: "2:1" },
      ],
    }));
    assert.deepEqual(r.corporateActions.upcoming.map((a) => a.name), ["Dividend"]);
    assert.deepEqual(r.corporateActions.recent.map((a) => a.name), ["Bonus"]);
  });
});

describe("multi-year consistency", () => {
  it("rejects a cyclical one-year spike: growth in the latest year only is not a compounder", () => {
    const spike = strong({
      revenue: [{ period: "Mar 2026", value: 1300, change: 30 }, { period: "Mar 2025", value: 1000, change: -5 }, { period: "Mar 2024", value: 1050, change: -4 }, { period: "Mar 2023", value: 1100, change: null }],
      netProfit: [{ period: "Mar 2026", value: 200, change: 40 }, { period: "Mar 2025", value: 143, change: -9 }, { period: "Mar 2024", value: 157, change: -6 }, { period: "Mar 2023", value: 167, change: null }],
    });
    const r = input(UP(), spike);
    assert.notEqual(r.verdict, "CORE_ACCUMULATE");
    assert.equal(r.verdict, "ACCUMULATE_ON_DIPS");
    assert.ok(r.horizon.reasons.some((x) => /Fewer than 2 of the last 3/.test(x)));
    assert.equal(r.proof.multiYear, "1 of 3 checkable fiscal years with revenue and profit growth");
  });

  it("approves a multi-year compounder and states its 3-year profit CAGR", () => {
    const r = input(UP(), strong());
    assert.equal(r.verdict, "CORE_ACCUMULATE");
    assert.equal(r.proof.multiYear, "3 of 3 checkable fiscal years with revenue and profit growth");
    assert.ok(Math.abs((r.proof.profitCagr3y ?? 0) - 12.6) < 0.2, `CAGR ${r.proof.profitCagr3y}`);
    assert.equal(r.proof.goldenCross, true);
    assert.equal(r.proof.ltpVs200, "ABOVE");
  });
});

describe("leverage guard", () => {
  it("downgrades a core name with liabilities above equity to POSITIONAL_ONLY when operating cash flow is positive", () => {
    const levered = strong({ liabilityToAsset: [{ period: "Mar 2026", ratio: 0.7 }], operatingCashFlow: [{ period: "Mar 2026", value: 300, change: null }] });
    const r = input(UP(), levered);
    assert.equal(r.verdict, "POSITIONAL_ONLY");
    assert.ok(r.proof.liabToEquity != null && r.proof.liabToEquity > 1);
  });

  it("avoids a levered name whose operating cash flow is not clearly positive", () => {
    const weakCash = strong({ liabilityToAsset: [{ period: "Mar 2026", ratio: 0.7 }], operatingCashFlow: [{ period: "Mar 2026", value: -40, change: null }] });
    assert.equal(input(UP(), weakCash).verdict, "AVOID");
  });

  it("treats unknown operating cash flow as not clearly positive", () => {
    const unknown = strong({ liabilityToAsset: [{ period: "Mar 2026", ratio: 0.7 }], operatingCashFlow: null });
    assert.equal(input(UP(), unknown).verdict, "AVOID");
  });
});

describe("falling-knife guard", () => {
  it("strong fundamentals with price below the 200 DMA are WATCHLIST_DOWNTREND with a reclaim note", () => {
    const r = input(DOWN(), strong());
    assert.equal(r.verdict, "WATCHLIST_DOWNTREND");
    assert.ok(r.horizon.reasons.some((x) => /reclaim the 200 DMA/.test(x)));
    assert.equal(r.proof.ltpVs200, "BELOW");
  });

  it("a golden cross is required for CORE: 50 DMA below 200 DMA is not core even with a rising price", () => {
    const r = input(bars(200, 100, 260).map((b, i, a) => ({ ...b, close: i < 200 ? 200 : 120 + i * 0.1 })), strong());
    assert.notEqual(r.verdict, "CORE_ACCUMULATE");
  });
});
