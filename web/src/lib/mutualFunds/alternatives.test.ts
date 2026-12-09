// Search ranking and Better Alternative. Synthetic NAV paths, so the outcomes are known.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { FundAnalytics } from "./analytics.ts";
import { directSwitchName, findBetterAlternative, optionOf, rankSearchHits } from "./alternatives.ts";
import type { NavPoint } from "./nav.ts";

function weekly(start: string, count: number, navAt: (i: number) => number): NavPoint[] {
  const out: NavPoint[] = [];
  const t0 = Date.parse(`${start}T00:00:00Z`);
  for (let i = 0; i < count; i++) out.push({ date: new Date(t0 + i * 7 * 86_400_000).toISOString().slice(0, 10), nav: navAt(i) });
  return out;
}

const CATEGORY = "Equity Scheme - Flexi Cap Fund";

function fund(code: number, name: string, score: number | null, category: string | null = CATEGORY): FundAnalytics {
  return {
    schemeCode: code, schemeName: name, category, plan: /\bdirect\b/i.test(name) ? "DIRECT" : /\bregular\b/i.test(name) ? "REGULAR" : "UNKNOWN",
    latestNav: 10, latestNavDate: "2024-10-01", navChange: null, historyYears: 5.8, cagr1y: null, cagr3y: null, cagr5y: null, cagr10y: null,
    annualReturns: [], gross: [], rolling3y: null, rolling5y: null, rollingBeatShare: null, categoryBeat: null, maxDrawdown: null, volatility: null,
    downsideDeviation: null, sortino: null, consistencyScore: score, consistencyParts: null,
  };
}

test("the Direct switch check names the Direct twin of a Regular plan, and nothing for other plans", () => {
  assert.equal(directSwitchName("Parag Parikh Flexi Cap Fund - Regular Plan - Growth"), "Parag Parikh Flexi Cap Fund - Direct Plan - Growth");
  assert.equal(directSwitchName("Parag Parikh Flexi Cap Fund - Direct Plan - Growth"), null);
  assert.equal(directSwitchName("Some Fund - Growth"), null, "an unknown plan is not a Regular plan");
});

test("option is GROWTH unless the name says IDCW or dividend", () => {
  assert.equal(optionOf("Parag Parikh Flexi Cap Fund - Direct Plan - Growth"), "GROWTH");
  assert.equal(optionOf("Parag Parikh Flexi Cap Fund - Direct Plan - IDCW"), "IDCW");
  assert.equal(optionOf("Some Fund - Regular Plan - Dividend Payout"), "IDCW");
});

test("search ranks Direct-Growth first, then Direct-IDCW, then Regular Growth, and keeps the rest in order", () => {
  const ranked = rankSearchHits([
    { schemeCode: 1, schemeName: "Fund X - Regular Plan - Growth" },
    { schemeCode: 2, schemeName: "Fund X - Direct Plan - IDCW" },
    { schemeCode: 3, schemeName: "Fund X - Direct Plan - Growth" },
    { schemeCode: 4, schemeName: "Fund X - Regular Plan - IDCW" },
  ]);
  assert.deepEqual(ranked.map((r) => r.schemeCode), [3, 2, 1, 4]);
  assert.equal(ranked[0]!.plan, "DIRECT");
  assert.equal(ranked[0]!.option, "GROWTH");
});

test("a Regular plan gets the best Direct-Growth fund of its category, with the score delta and a 5-year SIP corpus gap", () => {
  const regularSeries = weekly("2019-01-07", 300, (i) => 100 * 1.08 ** (i / 52));
  const directSeries = weekly("2019-01-07", 300, (i) => 100 * 1.14 ** (i / 52));
  const regular = fund(10, "Fund - Regular Plan - Growth", 60);
  const direct = fund(20, "Fund - Direct Plan - Growth", 72);
  const alt = findBetterAlternative(regular, regularSeries, [{ fund: direct, series: directSeries }]);
  assert.ok(alt);
  assert.equal(alt.schemeCode, 20);
  assert.equal(alt.scoreDelta, 12);
  assert.ok(alt.extraSipValue5y! > 0, "the faster fund leaves more value");
});

test("no alternative when this fund is already the best Direct-Growth, or the other fund is in another category", () => {
  const series = weekly("2019-01-07", 300, (i) => 100 * 1.1 ** (i / 52));
  const best = fund(20, "Fund - Direct Plan - Growth", 80);
  const other = fund(30, "Fund - Direct Plan - Growth", 90, "Equity Scheme - Small Cap Fund");
  assert.equal(findBetterAlternative(best, series, [{ fund: best, series }]), null, "it cannot be its own alternative");
  assert.equal(findBetterAlternative(best, series, [{ fund: other, series }]), null, "a different category never counts");
  assert.equal(findBetterAlternative(fund(40, "Fund - Direct Plan - Growth", null), series, [{ fund: other, series }]), null, "no score, no comparison");
});
