// Component test for the Mutual Funds page surface: the comparison table (Direct and Regular plans, best risk-adjusted pick)
// and the SIP panel's first render. Run with: npm run test:dom
import test from "node:test";
import assert from "node:assert/strict";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FundComparisonTable } from "./FundComparisonTable.tsx";
import { MonthlySpotlight } from "./MonthlySpotlight.tsx";
import { SipLumpsumPanel } from "./SipLumpsumPanel.tsx";
import type { FundReport } from "../../lib/mutualFunds/reports.ts";

const fund = (over: Partial<FundReport>): FundReport => ({
  schemeCode: 1, schemeName: "Fund", category: "Equity Scheme - Flexi Cap Fund", plan: "DIRECT", latestNav: 96.3596, latestNavDate: "2026-12-04",
  historyYears: 13.5, cagr1y: 0.12, cagr3y: 0.18, cagr5y: 0.2, cagr10y: null,
  navChange: { abs: 0.42, pct: 0.0044 },
  annualReturns: [{ year: 2026, ret: 0.05 }, { year: 2025, ret: 0.14 }],
  gross: [{ years: 3, lumpsum: { invested: 100000, value: 167000, gainPct: 0.67 }, sip: { invested: 360000, value: 520000, xirr: 0.19 } }],
  rollingBeatShare: 0.94,
  rolling3y: { count: 2000, avg: 0.17, min: -0.02, max: 0.34, median: 0.17, positiveShare: 0.93 },
  maxDrawdown: -0.31, volatility: 0.16, consistencyScore: 72, consistencyParts: null,
  reasons: ["Beat 10.0% CAGR in 94% of 3-year rolling windows"], betterAlternative: null, ...over,
});

test("the comparison table names the best risk-adjusted pick, flags a Regular plan, and shows the Direct badge", () => {
  const funds = [
    fund({ schemeCode: 122639, schemeName: "Parag Parikh Flexi Cap Fund - Direct Plan - Growth", consistencyScore: 72 }),
    fund({ schemeCode: 122640, schemeName: "Parag Parikh Flexi Cap Fund - Regular Plan - Growth", plan: "REGULAR", consistencyScore: 65 }),
  ];
  const html = renderToStaticMarkup(React.createElement(FundComparisonTable, { funds, bestCode: 122639 }));
  assert.match(html, /Best Risk-Adjusted Pick:/);
  assert.match(html, /Consistency 72\/100/);
  assert.match(html, />Direct</);
  assert.match(html, />Regular</);
  assert.match(html, /Regular plan: higher expense drag than Direct\./);
  assert.match(html, /-31\.00%/); // max drawdown, shown as a percentage
});

test("the comparison table shows no pick when there is none, and shows a dash for a missing figure", () => {
  const html = renderToStaticMarkup(React.createElement(FundComparisonTable, {
    funds: [fund({ schemeName: "Short History Fund", consistencyScore: null, consistencyParts: null, cagr3y: null, rolling3y: null })],
    bestCode: null,
  }));
  assert.doesNotMatch(html, /Best Risk-Adjusted Pick/);
  assert.match(html, /needs 3 years/);
  assert.match(html, /<td class="py-2 pr-3 text-right">—<\/td>/);
});

test("the plan builder opens on real NAV history with two default plans, and asks for a fund before it can compare", () => {
  const html = renderToStaticMarkup(React.createElement(SipLumpsumPanel, { code: null, fundName: null, cagr3y: null }));
  assert.match(html, /Real fund NAV history/);
  assert.match(html, /₹1,00,000 one-time/);
  assert.match(html, /₹10,000\/mo SIP/);
  assert.match(html, /\+ Add Plan/);
  assert.match(html, /Select a fund to compare plans\./);
});

test("the detail card shows NAV and its day change, year-by-year returns, gross growth, and a better alternative", () => {
  const alt = { schemeCode: 9, schemeName: "Better Flexi Fund - Direct Growth", scoreDelta: 8, extraSipValue5y: 123456 };
  const html = renderToStaticMarkup(React.createElement(FundComparisonTable, {
    funds: [fund({ schemeName: "Regular Flexi - Regular Plan - Growth", plan: "REGULAR", betterAlternative: alt })],
    bestCode: null,
  }));
  assert.match(html, /Flexi Cap Fund/); // the category section heading
  assert.match(html, /1-day \+₹0\.4200/);
  assert.match(html, />2026 YTD: \+5\.00%</);
  assert.match(html, />2025: \+14\.00%</);
  assert.match(html, /₹1,67,000 \(67\.0%\)/);
  assert.match(html, /Beat 10\.0% CAGR in 94% of 3-year rolling windows/);
  assert.match(html, /Better alternative:/);
  assert.match(html, /\+8 pts/);
  assert.match(html, /₹1,23,456 more gross on ₹10,000\/month SIP over 5 years/);
});

test("the spotlight shows both picks with their use case, and says so when a pick is missing", () => {
  const html = renderToStaticMarkup(React.createElement(MonthlySpotlight, {
    equity: fund({ schemeName: "Mid Fund - Direct Plan - Growth", category: "Equity Scheme - Mid Cap Fund", consistencyScore: 84 }),
    conservative: null,
  }));
  assert.match(html, /#1 Equity Wealth Pick/);
  assert.match(html, /Score 84\/100/);
  assert.match(html, /5-year-plus SIP/);
  assert.match(html, /#1 Conservative \/ Lumpsum Parking Pick/);
  assert.match(html, /No fund qualifies this month/);
});
