// Component test for the Mutual Funds page surface: the comparison table (Direct and Regular plans, best risk-adjusted pick)
// and the SIP panel's first render. Run with: npm run test:dom
import test from "node:test";
import assert from "node:assert/strict";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FundComparisonTable } from "./FundComparisonTable.tsx";
import { SipLumpsumPanel } from "./SipLumpsumPanel.tsx";
import type { FundAnalytics } from "../../lib/mutualFunds/analytics.ts";

const fund = (over: Partial<FundAnalytics>): FundAnalytics => ({
  schemeCode: 1, schemeName: "Fund", category: "Equity Scheme - Flexi Cap Fund", plan: "DIRECT", latestNav: 96.3596, latestNavDate: "2026-12-04",
  historyYears: 13.5, cagr1y: 0.12, cagr3y: 0.18, cagr5y: 0.2, cagr10y: null,
  rolling3y: { count: 2000, avg: 0.17, min: -0.02, max: 0.34, positiveShare: 0.93 },
  maxDrawdown: -0.31, volatility: 0.16, consistencyScore: 72, consistencyParts: null, ...over,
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

test("the SIP panel opens on the real-fund backtest and asks for a fund before it can run", () => {
  const html = renderToStaticMarkup(React.createElement(SipLumpsumPanel, { code: null, fundName: null }));
  assert.match(html, /Real fund backtest/);
  assert.match(html, /Select a fund to backtest\./);
});
