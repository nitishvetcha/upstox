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
  rolling5y: null, categoryBeat: { threeYear: 0.62, fiveYear: null }, sortino: 1.23, downsideDeviation: 0.12,
  reasons: ["Beat 10.0% CAGR in 94% of 3-year rolling windows"], betterAlternative: null, holdings: null, expenseRatio: null, overlap: [], ...over,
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

test("the comparison shows Sortino and the category beat share, and the holdings overlap says unavailable, never 0%", () => {
  const html = renderToStaticMarkup(React.createElement(FundComparisonTable, {
    funds: [
      fund({ schemeCode: 1, schemeName: "A - Direct Plan - Growth" }),
      fund({ schemeCode: 2, schemeName: "B - Direct Plan - Growth" }),
    ],
    bestCode: null,
  }));
  assert.match(html, />3Y 62\.00%</); // category beat, 3Y
  assert.match(html, />1\.23</); // Sortino
  // One pair, no holdings: it says unavailable, and no percentage appears in the overlap list.
  assert.equal(html.split("Holdings data unavailable").length - 1, 1);
});

test("holdings overlap above 35% is flagged, and a pair below it is not", () => {
  const holds = (names: [string, number][]) => names.map(([name, weightPct]) => ({ name, weightPct }));
  const html = renderToStaticMarkup(React.createElement(FundComparisonTable, {
    funds: [
      fund({ schemeCode: 1, schemeName: "A - Direct Plan - Growth", holdings: holds([["HDFC Bank", 30], ["ICICI Bank", 20]]) }),
      fund({ schemeCode: 2, schemeName: "B - Direct Plan - Growth", holdings: holds([["HDFC Bank", 25], ["ICICI Bank", 15]]) }),
      fund({ schemeCode: 3, schemeName: "C - Direct Plan - Growth", holdings: holds([["Infosys", 40]]) }),
    ],
    bestCode: null,
  }));
  // A and B share HDFC (25) and ICICI (15): 40% overlap, flagged. A and C share nothing: 0.0%, not flagged.
  assert.match(html, /40\.0% · above 35%: mostly the same stocks/);
  assert.match(html, />0\.0%</);
  assert.equal(html.split("above 35%").length - 1, 1, "only the A and B pair is flagged");
});

test("ELSS shows the per-instalment lock-in and no exit load; an equity fund shows the 1% exit load and no lock-in", () => {
  const elss = renderToStaticMarkup(React.createElement(FundComparisonTable, {
    funds: [fund({ schemeCode: 1, schemeName: "Tax Saver - Direct Plan - Growth", category: "Equity Scheme - ELSS" })],
    bestCode: null,
  }));
  assert.match(elss, /ELSS: each SIP instalment is locked for 3 years from its own purchase date/);
  assert.doesNotMatch(elss, /Exit load/);

  const flexi = renderToStaticMarkup(React.createElement(FundComparisonTable, {
    funds: [fund({ schemeCode: 2, schemeName: "Flexi - Direct Plan - Growth" })],
    bestCode: null,
  }));
  assert.match(flexi, /Exit load: 1% if redeemed within 365 days of purchase/);
  assert.doesNotMatch(flexi, /ELSS:/);
});

test("a Regular plan says the expense drag is not quantified, and names its Direct twin for the switch check", () => {
  const html = renderToStaticMarkup(React.createElement(FundComparisonTable, {
    funds: [fund({ schemeCode: 1, schemeName: "Parag Parikh Flexi Cap Fund - Regular Plan - Growth", plan: "REGULAR" })],
    bestCode: null,
  }));
  assert.match(html, /Expense ratio is not in this data, so the drag is not quantified\. Switch check: compare with Parag Parikh Flexi Cap Fund - Direct Plan - Growth/);
});

test("the spotlight shows the NAV date a purchase placed at 15:30 IST gets, after the cut-off", () => {
  const html = renderToStaticMarkup(React.createElement(MonthlySpotlight, {
    equity: fund({ schemeName: "Mid Fund - Direct Plan - Growth", category: "Equity Scheme - Mid Cap Fund" }),
    conservative: null,
    now: new Date("2026-12-09T15:30:00+05:30"),
  }));
  assert.match(html, /after the 15:00 IST cut-off\) takes the NAV dated 2026-12-10/);
  assert.match(html, /Sortino \(3Y\) 1\.23/);
});

test("the plan builder shows the cut-off outcome for a purchase placed before 15:00 on a trading day", () => {
  const html = renderToStaticMarkup(React.createElement(SipLumpsumPanel, {
    code: 122639, fundName: "Tax Saver - Direct Plan - Growth", cagr3y: null, category: "Equity Scheme - ELSS", now: new Date("2026-12-09T10:00:00+05:30"),
  }));
  assert.match(html, /before the 15:00 IST cut-off\) takes the NAV dated 2026-12-09/);
  assert.match(html, /ELSS: each SIP instalment is locked for 3 years/);
});

test("the comparison table shows the Direct-vs-Regular TER drag when both ratios are loaded, and unavailable holdings as a reason", () => {
  const ter = { direct: 0.5, regular: 1.5, asOf: "2026-11" };
  const html = renderToStaticMarkup(React.createElement(FundComparisonTable, {
    funds: [
      fund({ schemeCode: 1, schemeName: "Parag Parikh Flexi Cap Fund - Direct Plan - Growth", expenseRatio: ter }),
      fund({ schemeCode: 2, schemeName: "Other Flexi Fund - Direct Plan - Growth", expenseRatio: null }),
    ],
    bestCode: null,
  }));
  assert.match(html, /Expense drag: Direct vs Regular/);
  assert.match(html, /TER Direct 0\.50% vs Regular 1\.50% \(as of 2026-11\)/);
  assert.match(html, /Holdings data unavailable/);
});

test("the plan builder shows the Direct-vs-Regular drag only when a drag is passed in", () => {
  const drag = [{ years: 3, directValue: 167000, regularValue: 160000, dragRs: 7000, dragPct: 0.0419 }];
  const withDrag = renderToStaticMarkup(React.createElement(SipLumpsumPanel, { code: null, fundName: null, cagr3y: null, expenseDrag: drag }));
  assert.match(withDrag, /Direct vs Regular, lumpsum/);
  const without = renderToStaticMarkup(React.createElement(SipLumpsumPanel, { code: null, fundName: null, cagr3y: null }));
  assert.doesNotMatch(without, /Direct vs Regular, lumpsum/);
});
