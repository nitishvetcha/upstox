// Per-fund figures, Consistency Score and the best risk-adjusted pick. Synthetic NAV paths, so the outcomes are known.
import { test } from "node:test";
import assert from "node:assert/strict";
import { analyseFund, bestRiskAdjusted, consistency, type FundAnalytics, type SchemeMeta } from "./analytics.ts";
import type { NavPoint } from "./nav.ts";
import { classifyPlan, MF_WATCHLIST } from "./schemes.ts";

function weekly(start: string, count: number, navAt: (i: number) => number): NavPoint[] {
  const out: NavPoint[] = [];
  const t0 = Date.parse(`${start}T00:00:00Z`);
  for (let i = 0; i < count; i++) out.push({ date: new Date(t0 + i * 7 * 86_400_000).toISOString().slice(0, 10), nav: navAt(i) });
  return out;
}

const meta = (code: number, name: string): SchemeMeta => ({ scheme_code: code, scheme_name: name, scheme_category: "Equity Scheme - Flexi Cap Fund" });

test("A steadily rising fund: Direct plan, positive 3Y CAGR, no drawdown, and a Consistency Score inside 0-100", () => {
  const s = weekly("2019-01-01", 400, (i) => 100 * 1.003 ** i);
  const f = analyseFund(meta(122639, "Parag Parikh Flexi Cap Fund - Direct Plan - Growth"), s);
  assert.equal(f.plan, "DIRECT");
  assert.ok((f.cagr3y ?? 0) > 0);
  assert.equal(f.cagr10y, null); // under ten years of history
  assert.equal(f.maxDrawdown, 0);
  assert.ok(f.consistencyScore !== null && f.consistencyScore >= 0 && f.consistencyScore <= 100);
  for (const v of Object.values(f.consistencyParts!)) assert.ok(v >= 0 && v <= 1);
});

test("Consistency Score: the three equal parts, rounded, so a perfect fund scores 100", () => {
  const rolling = { count: 10, avg: 0.2, min: 0.1, max: 0.3, positiveShare: 1 };
  // Volatility 0.05 with a 3Y CAGR of 0.5 gives a risk-adjusted part of 1; no drawdown gives resilience 1.
  const r = consistency(rolling, 0.5, 0.05, 0);
  assert.equal(r.score, 100);
  assert.deepEqual(r.parts, { rollingPositiveShare: 1, riskAdjusted: 1, drawdownResilience: 1 });
});

test("Consistency Score: a 50% drawdown or worse scores zero for resilience, and a loss-making fund scores low", () => {
  const rolling = { count: 10, avg: -0.05, min: -0.2, max: 0.01, positiveShare: 0 };
  const r = consistency(rolling, -0.05, 0.3, -0.6);
  assert.equal(r.parts!.drawdownResilience, 0);
  assert.equal(r.parts!.riskAdjusted, 0);
  assert.equal(r.score, 0);
});

test("Consistency Score: null without three years of history", () => {
  assert.deepEqual(consistency(null, null, 0.2, -0.1), { score: null, parts: null });
});

test("Best risk-adjusted pick: the highest score wins; with fewer than two scored funds there is no pick", () => {
  const make = (code: number, score: number | null): FundAnalytics => ({
    schemeCode: code, schemeName: `F${code}`, category: null, plan: "DIRECT", latestNav: 1, latestNavDate: "2026-01-01", historyYears: 5,
    navChange: null, annualReturns: [], gross: [], rollingAboveRiskFreeShare: null,
    cagr1y: null, cagr3y: null, cagr5y: null, cagr10y: null, rolling3y: null, maxDrawdown: null, volatility: null,
    consistencyScore: score, consistencyParts: null,
  });
  assert.equal(bestRiskAdjusted([make(1, 40), make(2, 75), make(3, null)]), 2);
  assert.equal(bestRiskAdjusted([make(1, 40), make(2, null)]), null);
});

test("Plan detection: Direct and Regular plans are read from the scheme name, and a name with neither is UNKNOWN", () => {
  assert.equal(classifyPlan("Parag Parikh Flexi Cap Fund - Direct Plan - Growth"), "DIRECT");
  assert.equal(classifyPlan("Parag Parikh Flexi Cap Fund - Regular Plan - Growth"), "REGULAR");
  assert.equal(classifyPlan("HSBC - Small Cap Fund - Growth Direct"), "DIRECT");
  assert.equal(classifyPlan("Some Fund - Growth"), "UNKNOWN");
});

test("Watchlist: every code appears once, and every category has at least two funds", () => {
  const codes = MF_WATCHLIST.map((f) => f.code);
  assert.equal(new Set(codes).size, codes.length);
  for (const cat of ["FLEXI_CAP", "NIFTY_50", "MID_CAP", "SMALL_CAP", "BALANCED_ADVANTAGE"] as const) {
    assert.ok(MF_WATCHLIST.filter((f) => f.category === cat).length >= 2, cat);
  }
});
