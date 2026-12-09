// Per-fund figures, the 50/30/20 Consistency Score, category-relative drawdowns and the best risk-adjusted pick.
// Synthetic NAV paths, so the outcomes are known.
import { test } from "node:test";
import assert from "node:assert/strict";
import { analyseFund, bestRiskAdjusted, consistency, explainFund, relativeResilience, SCORE_WEIGHTS, type FundAnalytics, type SchemeMeta } from "./analytics.ts";
import type { NavPoint } from "./nav.ts";
import { classifyPlan, MF_WATCHLIST } from "./schemes.ts";

function weekly(start: string, count: number, navAt: (i: number) => number): NavPoint[] {
  const out: NavPoint[] = [];
  const t0 = Date.parse(`${start}T00:00:00Z`);
  for (let i = 0; i < count; i++) out.push({ date: new Date(t0 + i * 7 * 86_400_000).toISOString().slice(0, 10), nav: navAt(i) });
  return out;
}

const meta = (code: number, name: string, category = "Equity Scheme - Flexi Cap Fund"): SchemeMeta => ({ scheme_code: code, scheme_name: name, scheme_category: category });

test("weights: return and alpha 50, rolling beat 30, drawdown 20", () => {
  assert.deepEqual(SCORE_WEIGHTS, { returnAlpha: 50, rollingBeat: 30, drawdown: 20 });
  assert.equal(SCORE_WEIGHTS.returnAlpha + SCORE_WEIGHTS.rollingBeat + SCORE_WEIGHTS.drawdown, 100);
});

test("a steadily rising fund is scored with three parts, each inside 0 to 1", () => {
  const s = weekly("2019-01-01", 400, (i) => 100 * 1.003 ** i);
  const f = analyseFund(meta(122639, "Parag Parikh Flexi Cap Fund - Direct Plan - Growth"), s);
  assert.equal(f.plan, "DIRECT");
  assert.equal(f.cagr10y, null); // under ten years of history
  assert.equal(f.maxDrawdown, 0);
  assert.ok(f.consistencyScore !== null && f.consistencyScore >= 0 && f.consistencyScore <= 100);
  for (const v of Object.values(f.consistencyParts!)) assert.ok(v >= 0 && v <= 1);
});

test("a perfect fund scores 100, and the parts are reported as fractions", () => {
  const r = consistency({ cagr3y: 0.2, cagr5y: 0.2, rollingMedian: 0.2, rollingBeatShare: 1, drawdownResilience: 1 });
  assert.equal(r.score, 100);
  assert.deepEqual(r.parts, { returnAlpha: 1, rollingBeatShare: 1, drawdownResilience: 1 });
});

test("a 15% CAGR equity fund outscores a 9.5% hybrid on the return part, with the other parts equal", () => {
  const equity = consistency({ cagr3y: 0.15, cagr5y: 0.15, rollingMedian: 0.15, rollingBeatShare: 0.8, drawdownResilience: 0.5 });
  const hybrid = consistency({ cagr3y: 0.095, cagr5y: 0.095, rollingMedian: 0.095, rollingBeatShare: 0.8, drawdownResilience: 0.5 });
  assert.ok(equity.score! - hybrid.score! >= 20, `gap ${equity.score! - hybrid.score!}`);
});

test("a fund that loses money and falls hard scores zero", () => {
  const r = consistency({ cagr3y: -0.05, cagr5y: -0.04, rollingMedian: -0.05, rollingBeatShare: 0, drawdownResilience: 0 });
  assert.equal(r.score, 0);
});

test("the rolling hurdle is 10%: a fund growing 9% a year beats no window, one growing 11% beats every window", () => {
  const nine = analyseFund(meta(1, "Nine Fund - Direct Plan - Growth"), weekly("2019-01-07", 300, (i) => 100 * 1.09 ** (i / 52)));
  const eleven = analyseFund(meta(2, "Eleven Fund - Direct Plan - Growth"), weekly("2019-01-07", 300, (i) => 100 * 1.11 ** (i / 52)));
  assert.equal(nine.rollingBeatShare, 0);
  assert.equal(eleven.rollingBeatShare, 1);
});

test("consistency is null without three years of history or a drawdown figure", () => {
  assert.deepEqual(consistency({ cagr3y: null, cagr5y: null, rollingMedian: null, rollingBeatShare: null, drawdownResilience: 1 }), { score: null, parts: null });
  assert.deepEqual(consistency({ cagr3y: 0.1, cagr5y: null, rollingMedian: 0.1, rollingBeatShare: 0.5, drawdownResilience: null }), { score: null, parts: null });
});

test("drawdown is judged against the category: shallowest scores 1, deepest 0, and a lone fund has no category score", () => {
  const peers = [
    { schemeCode: 1, category: "Flexi", maxDrawdown: -0.1 },
    { schemeCode: 2, category: "Flexi", maxDrawdown: -0.2 },
    { schemeCode: 3, category: "Flexi", maxDrawdown: -0.4 },
    { schemeCode: 4, category: "Hybrid", maxDrawdown: -0.01 }, // other categories do not count
  ];
  assert.equal(relativeResilience(peers[0]!, peers), 1);
  assert.equal(relativeResilience(peers[2]!, peers), 0);
  assert.ok(Math.abs(relativeResilience(peers[1]!, peers)! - 2 / 3) < 1e-9); // falls 10/20/40%: (40-20)/(40-10)
  assert.equal(relativeResilience({ schemeCode: 9, category: "Solo", maxDrawdown: -0.3 }, [{ schemeCode: 9, category: "Solo", maxDrawdown: -0.3 }]), null);
});

test("reasons quote the same benchmarks as the score: the equity hurdle, and the 10% rolling hurdle", () => {
  const f = analyseFund(meta(3, "Fund - Direct Plan - Growth"), weekly("2019-01-07", 300, (i) => 100 * 1.15 ** (i / 52)));
  const reasons = explainFund(f);
  assert.ok(reasons.some((r) => /against the 12\.0% equity hurdle/.test(r)), reasons.join(" | "));
  assert.ok(reasons.some((r) => /Beat 10\.0% CAGR in 100% of 3-year rolling windows/.test(r)), reasons.join(" | "));
  assert.ok(reasons.length <= 3);
});

test("Best risk-adjusted pick: the highest score wins; with fewer than two scored funds there is no pick", () => {
  const make = (code: number, score: number | null): FundAnalytics => ({
    schemeCode: code, schemeName: `F${code}`, category: null, plan: "DIRECT", latestNav: 1, latestNavDate: "2026-01-01", historyYears: 5,
    navChange: null, annualReturns: [], gross: [], rollingBeatShare: null, categoryBeat: null,
    cagr1y: null, cagr3y: null, cagr5y: null, cagr10y: null, rolling3y: null, rolling5y: null, maxDrawdown: null, volatility: null,
    downsideDeviation: null, sortino: null, consistencyScore: score, consistencyParts: null,
  });
  assert.equal(bestRiskAdjusted([make(1, 40), make(2, 75), make(3, null)]), 2);
  assert.equal(bestRiskAdjusted([make(1, 40), make(2, null)]), null);
});

test("a fund that only rises has no downside: zero downside deviation and no Sortino ratio", () => {
  const f = analyseFund(meta(5, "Rise Fund - Direct Plan - Growth"), weekly("2019-01-07", 300, (i) => 100 * 1.1 ** (i / 52)));
  assert.equal(f.downsideDeviation, 0);
  assert.equal(f.sortino, null, "the ratio is unbounded with no downside, so it is not shown");
  assert.equal(f.categoryBeat, null, "category beats are filled in by the watchlist loader, not here");
});

test("a fund that falls now and then gets a finite Sortino: its 3-year CAGR above the 6% risk-free rate, over its downside deviation", () => {
  const s = weekly("2019-01-07", 300, (i) => 100 * 1.15 ** (i / 52) * (i % 3 === 2 ? 0.96 : 1));
  const f = analyseFund(meta(6, "Dip Fund - Direct Plan - Growth"), s);
  assert.ok(f.downsideDeviation !== null && f.downsideDeviation > 0);
  assert.ok(f.sortino !== null && Number.isFinite(f.sortino) && f.sortino > 0, `sortino ${f.sortino}`);
});

test("rolling 5-year stats need a window: a 300-week history (about 5.7 years) has some, a 100-week one has none", () => {
  const long = analyseFund(meta(7, "Long Fund - Direct Plan - Growth"), weekly("2019-01-07", 300, (i) => 100 * 1.1 ** (i / 52)));
  assert.ok(long.rolling5y !== null && long.rolling5y.count > 0, "about 0.8 years of 5-year windows exist");
  const short = analyseFund(meta(8, "Short Fund - Direct Plan - Growth"), weekly("2024-01-07", 100, (i) => 100 * 1.1 ** (i / 52)));
  assert.equal(short.rolling5y, null);
});

test("Plan detection: Direct and Regular plans are read from the scheme name, and a name with neither is UNKNOWN", () => {
  assert.equal(classifyPlan("Parag Parikh Flexi Cap Fund - Direct Plan - Growth"), "DIRECT");
  assert.equal(classifyPlan("Parag Parikh Flexi Cap Fund - Regular Plan - Growth"), "REGULAR");
  assert.equal(classifyPlan("HSBC - Small Cap Fund - Growth Direct"), "DIRECT");
  assert.equal(classifyPlan("Some Fund - Growth"), "UNKNOWN");
});

test("Watchlist: thirteen unique codes, and every category has at least two funds", () => {
  const codes = MF_WATCHLIST.map((f) => f.code);
  assert.equal(codes.length, 13);
  assert.equal(new Set(codes).size, codes.length);
  for (const cat of ["FLEXI_CAP", "NIFTY_50", "MID_CAP", "SMALL_CAP", "BALANCED_ADVANTAGE"] as const) {
    assert.ok(MF_WATCHLIST.filter((f) => f.category === cat).length >= 2, cat);
  }
});
