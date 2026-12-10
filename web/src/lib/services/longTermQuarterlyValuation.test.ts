// The evaluator uses the live price with the quarterly EPS and BVPS for P/E and P/B, and surfaces a high pledge as a warning.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { DailyBar } from "../stockV2/swingV1.ts";
import type { FundamentalsBundle } from "./longTermFundamentals.ts";
import { evaluateLongTerm } from "./longTermEvaluator.ts";
import { parseQuarterly, type QuarterlyFundamentals } from "./longTermQuarterly.ts";

const NOW = new Date("2026-12-01T05:00:00Z");
const ISIN = "INE040A01034";
const bars = (): DailyBar[] => Array.from({ length: 260 }, (_, i) => {
  const close = 100 + i * 0.4;
  return { date: `d${i}`, open: close, high: close * 1.01, low: close * 0.99, close, volume: 1 };
});
const fundamentals: FundamentalsBundle = {
  isin: ISIN, fetchedAt: NOW.toISOString(),
  keyRatios: { "P/E": { company: 20, sector: 25 }, "P/B": { company: 3, sector: 4 } },
  revenue: null, netProfit: null, liabilityToAsset: null, operatingCashFlow: null, holdings: null, corporateActions: null, errors: [],
};
const quarterly = (over: Record<string, unknown> = {}): QuarterlyFundamentals => parseQuarterly({
  isin: ISIN,
  quarters: [{ period: "2026-09", eps: 5 }, { period: "2026-06", eps: 4 }, { period: "2026-03", eps: 4 }, { period: "2025-12", eps: 3 }],
  bookValuePerShare: 200,
  promoterPledgePct: 3,
  ...over,
}, ISIN)!;
const run = (q: QuarterlyFundamentals | null, ltp: number | null = 250) =>
  evaluateLongTerm({ symbol: "TEST", capital: 25_000, now: NOW, ltp, fundamentals, candles: bars(), quarterly: q });

test("with a quarterly record, P/E and P/B come from the live price and the basis says so", () => {
  const r = run(quarterly());
  assert.equal(r.valuation.valuationBasis, "TTM_EPS_BVPS_AT_LIVE_PRICE");
  assert.equal(r.valuation.peRepriced, 15.63);
  assert.equal(r.valuation.pbRepriced, 1.25);
  assert.equal(r.valuation.repricedFrom, null, "no close rescaling is used");
  assert.equal(r.valuation.earningsYieldPct, 6.4, "100 / 15.63");
});

test("the pledge figure carries through, and a pledge above 15% raises the warning", () => {
  assert.equal(run(quarterly({ promoterPledgePct: 3 })).proof.pledgeWarning, false);
  const high = run(quarterly({ promoterPledgePct: 22 }));
  assert.equal(high.proof.pledgeWarning, true);
  assert.equal(high.proof.promoterPledgePct, 22);
});

test("without a quarterly record, the served multiples are rescaled from the snapshot close as before", () => {
  const r = run(null, 250);
  assert.notEqual(r.valuation.valuationBasis, "TTM_EPS_BVPS_AT_LIVE_PRICE");
  assert.equal(r.proof.pledgeWarning, false);
});
