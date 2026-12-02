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
  revenue: [{ period: "Mar 2026", value: 1000, change: 12 }, { period: "Mar 2025", value: 900, change: 5 }],
  netProfit: [{ period: "Mar 2026", value: 200, change: 15 }, { period: "Mar 2025", value: 170, change: 4 }],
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
    operatingCashFlow: [{ period: "Mar 2026", value: -50, change: null }],
    liabilityToAsset: [{ period: "Mar 2026", ratio: 0.9 }],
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
    assert.equal(r.verdict, "AVOID");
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
