// NSE quarterly figures -> the record longTermQuarterly serves: BVPS, D/E, ROE and promoter pledge, and the EPS run check.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildQuarterly, type NseFundamentalsInput } from "./nseFundamentals.ts";
import { pledgeWarning, priceToBook, priceToEarnings } from "../services/longTermQuarterly.ts";

const ISIN = "INE040A01034";
const input = (over: Partial<NseFundamentalsInput> = {}): NseFundamentalsInput => ({
  isin: ISIN,
  quarters: [
    { period: "2026-09", eps: 12 },
    { period: "2026-06", eps: 11 },
    { period: "2026-03", eps: 10 },
    { period: "2025-12", eps: 9 },
  ],
  netWorthCr: 1000,
  totalDebtCr: 500,
  patTtmCr: 150,
  sharesOutstanding: 1e8, // 10 crore shares: ₹1,000 crore net worth is ₹100 a share
  promoterShares: 4e7,
  promoterPledgedShares: 8e6, // 20% of the promoter holding
  source: "NSE results and shareholding",
  ...over,
});

test("book value per share, debt to equity, ROE and pledge come from the inputs at the stated denominators", () => {
  const q = buildQuarterly(input());
  assert.ok(q);
  assert.equal(q.bookValuePerShare, 100, "₹1,000 crore over 10 crore shares");
  assert.equal(q.debtToEquity, 0.5, "₹500 crore debt over ₹1,000 crore net worth");
  assert.equal(q.roePct, 15, "₹150 crore PAT over ₹1,000 crore net worth");
  assert.equal(q.promoterPledgePct, 20, "8 crore pledged of 40 crore promoter shares");
  assert.equal(q.asOf, "2026-09");
  assert.equal(pledgeWarning(q.promoterPledgePct), true, "20% is above the 15% warning");
});

test("the TTM EPS and the price ratios use the mapped record", () => {
  const q = buildQuarterly(input());
  assert.ok(q);
  assert.equal(priceToEarnings(420, q), 10, "TTM EPS 12 + 11 + 10 + 9 = 42; 420 / 42");
  assert.equal(priceToBook(250, q), 2.5, "₹250 over ₹100 book value per share");
});

test("a missing input leaves only its own ratio null, and a non-positive denominator is not divided by", () => {
  const noShares = buildQuarterly(input({ sharesOutstanding: null }));
  assert.ok(noShares);
  assert.equal(noShares.bookValuePerShare, null);
  assert.equal(noShares.debtToEquity, 0.5, "the other ratios still map");

  const noEquity = buildQuarterly(input({ netWorthCr: 0 }));
  assert.ok(noEquity);
  assert.equal(noEquity.bookValuePerShare, null);
  assert.equal(noEquity.debtToEquity, null, "no net worth means no debt to equity");
  assert.equal(noEquity.roePct, null);

  const noPromoter = buildQuarterly(input({ promoterShares: 0 }));
  assert.ok(noPromoter);
  assert.equal(noPromoter.promoterPledgePct, null);
});

test("a pledge above 100% of the promoter holding is invalid and drops only that ratio", () => {
  const q = buildQuarterly(input({ promoterPledgedShares: 5e7 }));
  assert.ok(q);
  assert.equal(q.promoterPledgePct, null);
  assert.equal(q.bookValuePerShare, 100);
});

test("a record without four consecutive quarters is not built at all", () => {
  assert.equal(buildQuarterly(input({ quarters: [{ period: "2026-09", eps: 12 }, { period: "2026-06", eps: 11 }] })), null);
  assert.equal(
    buildQuarterly(input({ quarters: [{ period: "2026-09", eps: 12 }, { period: "2026-03", eps: 11 }, { period: "2026-02", eps: 10 }, { period: "2025-12", eps: 9 }] })),
    null,
    "a skipped quarter",
  );
});
