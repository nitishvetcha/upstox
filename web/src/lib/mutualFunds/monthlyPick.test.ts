// Monthly #1 pick: selection, the Telegram text, and the once-per-month send. Pure except for the injected fakes.
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import type { FundAnalytics } from "./analytics.ts";
import { formatMonthlyPick, resetMonthlyMarkers, runMonthlyPick, selectMonthlyTopMutualFund } from "./monthlyPick.ts";

const DIRECT_GROWTH = "Equity Scheme - Flexi Cap Fund";

function fund(over: Partial<FundAnalytics> & { schemeCode: number; schemeName: string }): FundAnalytics {
  return {
    category: DIRECT_GROWTH, plan: "DIRECT", latestNav: 96.3596, latestNavDate: "2026-12-04", navChange: null, historyYears: 13,
    cagr1y: 0.12, cagr3y: 0.18, cagr5y: 0.2, cagr10y: null, annualReturns: [], gross: [],
    rolling3y: { count: 100, avg: 0.17, min: -0.02, max: 0.34, positiveShare: 0.9 }, rollingAboveRiskFreeShare: 0.9,
    maxDrawdown: -0.2, volatility: 0.16, consistencyScore: 70, consistencyParts: null, ...over,
  };
}

const GROWTH = "Fund - Direct Plan - Growth";

beforeEach(() => resetMonthlyMarkers());

test("the pick is the highest Consistency Score among Direct-Growth funds with at least three years of NAVs", () => {
  const picked = selectMonthlyTopMutualFund([
    fund({ schemeCode: 1, schemeName: GROWTH, consistencyScore: 70 }),
    fund({ schemeCode: 2, schemeName: "Fund - Regular Plan - Growth", plan: "REGULAR", consistencyScore: 99 }),
    fund({ schemeCode: 3, schemeName: "Fund - Direct Plan - IDCW", consistencyScore: 98 }),
    fund({ schemeCode: 4, schemeName: GROWTH, historyYears: 2, consistencyScore: 97 }),
    fund({ schemeCode: 5, schemeName: GROWTH, consistencyScore: 82 }),
  ]);
  assert.equal(picked?.schemeCode, 5);
});

test("a tie on score goes to the higher 3-year rolling average, then the smaller maximum drawdown", () => {
  const rollingWins = selectMonthlyTopMutualFund([
    fund({ schemeCode: 1, schemeName: GROWTH, consistencyScore: 80, rolling3y: { count: 1, avg: 0.12, min: 0, max: 0, positiveShare: 1 } }),
    fund({ schemeCode: 2, schemeName: GROWTH, consistencyScore: 80, rolling3y: { count: 1, avg: 0.16, min: 0, max: 0, positiveShare: 1 } }),
  ]);
  assert.equal(rollingWins?.schemeCode, 2);
  const drawdownWins = selectMonthlyTopMutualFund([
    fund({ schemeCode: 1, schemeName: GROWTH, consistencyScore: 80, maxDrawdown: -0.3 }),
    fund({ schemeCode: 2, schemeName: GROWTH, consistencyScore: 80, maxDrawdown: -0.1 }),
  ]);
  assert.equal(drawdownWins?.schemeCode, 2);
});

test("no pick when no fund qualifies", () => {
  assert.equal(selectMonthlyTopMutualFund([fund({ schemeCode: 1, schemeName: GROWTH, historyYears: 1 })]), null);
});

test("the Telegram text carries the template's lines, with dynamic text escaped", () => {
  const pick = fund({
    schemeCode: 7, schemeName: "Parag & Co <Flexi> - Direct Plan - Growth", consistencyScore: 81,
    gross: [{ years: 3, lumpsum: { invested: 100000, value: 150000, gainPct: 0.5 }, sip: { invested: 360000, value: 500000, xirr: 0.2 } }],
  });
  const text = formatMonthlyPick(pick, [pick], "Dec 2026");
  assert.match(text, /^🏆 <b>Monthly Top Mutual Fund Pick \(Dec 2026\)<\/b>/);
  assert.match(text, /Parag &amp; Co &lt;Flexi&gt;/);
  assert.match(text, /<b>Score:<\/b> 81\/100/);
  assert.match(text, /Latest NAV:<\/b> ₹96\.3596 \(2026-12-04\)/);
  assert.match(text, /₹1,00,000 One-Time \(3Y Gross\): ₹1,50,000/);
  assert.match(text, /₹10,000\/mo SIP \(3Y Gross\): ₹5,00,000 \(Invested ₹3,60,000\)/);
  assert.match(text, /<b>Why It Is Better:<\/b>\n1\. /);
});

test("the pick is sent once per IST month, inside the first week and the 09:30 window", async () => {
  const sent: string[] = [];
  const deps = {
    loadFunds: async () => [fund({ schemeCode: 1, schemeName: GROWTH, consistencyScore: 80 })],
    send: async (text: string) => {
      sent.push(text);
      return { success: true };
    },
    io: { enabled: () => false, load: async () => ({ ok: true as const, value: null }), save: async () => true },
  };
  const inWindow = new Date("2026-12-03T09:35:00+05:30");
  const first = await runMonthlyPick(inWindow, deps);
  assert.deepEqual(first, { sent: true, reason: "PICK_SENT", key: "mf-monthly-2026-12" });
  const again = await runMonthlyPick(new Date("2026-12-04T09:31:00+05:30"), deps);
  assert.equal(again.reason, "ALREADY_SENT_THIS_MONTH");
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /Monthly Top Mutual Fund Pick \(Dec 2026\)/);
});

test("outside the window, or with no eligible fund, nothing is sent and the month is not marked", async () => {
  const deps = {
    loadFunds: async () => [fund({ schemeCode: 1, schemeName: GROWTH, historyYears: 1 })],
    send: async () => ({ success: true }),
    io: { enabled: () => false, load: async () => ({ ok: true as const, value: null }), save: async () => true },
  };
  assert.equal((await runMonthlyPick(new Date("2026-12-10T09:35:00+05:30"), deps)).reason, "OUTSIDE_WINDOW");
  assert.equal((await runMonthlyPick(new Date("2026-12-03T10:00:00+05:30"), deps)).reason, "OUTSIDE_WINDOW");
  assert.equal((await runMonthlyPick(new Date("2026-12-03T09:35:00+05:30"), deps)).reason, "NO_ELIGIBLE_FUND");
});

test("a failed send is not marked, so the next day's tick can retry", async () => {
  const io = { enabled: () => false, load: async () => ({ ok: true as const, value: null }), save: async () => true };
  const loadFunds = async () => [fund({ schemeCode: 1, schemeName: GROWTH, consistencyScore: 80 })];
  const failing = await runMonthlyPick(new Date("2026-12-03T09:35:00+05:30"), { loadFunds, io, send: async () => ({ success: false, error: "down" }) });
  assert.equal(failing.reason, "SEND_FAILED: down");
  const retry = await runMonthlyPick(new Date("2026-12-04T09:35:00+05:30"), { loadFunds, io, send: async () => ({ success: true }) });
  assert.equal(retry.sent, true);
});
