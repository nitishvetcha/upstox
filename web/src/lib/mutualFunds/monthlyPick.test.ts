// Monthly picks: the Equity Wealth Pick and the Conservative / Lumpsum Parking Pick, the Telegram text, and the once-per-month
// send. Pure except for the injected fakes. Codes are real watchlist codes, since buckets come from the watchlist.
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import type { FundAnalytics } from "./analytics.ts";
import { formatMonthlyPicks, resetMonthlyMarkers, runMonthlyPick, selectMonthlyTopMutualFund } from "./monthlyPick.ts";

const GROWTH = "Fund - Direct Plan - Growth";

// Codes from the watchlist: 122639 Flexi Cap, 119807 Mid Cap, 118778 Small Cap, 120377 Balanced Advantage.
function fund(over: Partial<FundAnalytics> & { schemeCode: number; schemeName: string }): FundAnalytics {
  return {
    category: "Equity Scheme - Flexi Cap Fund", plan: "DIRECT", latestNav: 96.3596, latestNavDate: "2026-12-04", navChange: null, historyYears: 13,
    cagr1y: 0.12, cagr3y: 0.18, cagr5y: 0.2, cagr10y: null, annualReturns: [], gross: [],
    rolling3y: { count: 100, avg: 0.17, min: -0.02, max: 0.34, median: 0.17, positiveShare: 0.9 }, rollingBeatShare: 0.9,
    rolling5y: null, categoryBeat: null, sortino: null, downsideDeviation: null,
    maxDrawdown: -0.2, volatility: 0.16, consistencyScore: 70, consistencyParts: null, ...over,
  };
}

const io = { enabled: () => false, load: async () => ({ ok: true as const, value: null }), save: async () => true };

beforeEach(() => resetMonthlyMarkers());

test("the equity pick is the highest-scoring Flexi, Nifty 50, Mid or Small Cap; the conservative pick is the best Balanced Advantage", () => {
  const picks = selectMonthlyTopMutualFund([
    fund({ schemeCode: 122639, schemeName: GROWTH, consistencyScore: 70 }), // Flexi
    fund({ schemeCode: 119807, schemeName: "L&T Mid Cap - Direct Plan - Growth", consistencyScore: 85 }), // Mid
    fund({ schemeCode: 120377, schemeName: "ICICI BA - Direct Plan - Growth", category: "Hybrid Scheme - Balanced Advantage", consistencyScore: 90 }),
    fund({ schemeCode: 149134, schemeName: "SBI BA - Direct Plan - Growth", category: "Hybrid Scheme - Balanced Advantage", consistencyScore: 80 }),
  ]);
  assert.equal(picks.equity?.schemeCode, 119807, "the Balanced Advantage 90 does not compete for the equity pick");
  assert.equal(picks.conservative?.schemeCode, 120377);
});

test("regular plans, IDCW plans and funds under three years are never picked", () => {
  const picks = selectMonthlyTopMutualFund([
    fund({ schemeCode: 148990, schemeName: "ICICI Flexi - Regular Plan - Growth", consistencyScore: 99 }),
    fund({ schemeCode: 122639, schemeName: "Flexi - Direct Plan - IDCW", consistencyScore: 98 }),
    fund({ schemeCode: 118778, schemeName: GROWTH, historyYears: 2, consistencyScore: 97 }),
    fund({ schemeCode: 122639, schemeName: GROWTH, consistencyScore: 60 }),
  ]);
  assert.equal(picks.equity?.consistencyScore, 60);
});

test("a tie on score goes to the 3-year rolling windows that beat the category, then Sortino, then the 5-year median, then the smaller drawdown", () => {
  const beats = selectMonthlyTopMutualFund([
    fund({ schemeCode: 122639, schemeName: GROWTH, consistencyScore: 80, categoryBeat: { threeYear: 0.4, fiveYear: null }, sortino: 2 }),
    fund({ schemeCode: 119807, schemeName: GROWTH, consistencyScore: 80, categoryBeat: { threeYear: 0.7, fiveYear: null }, sortino: 1 }),
  ]);
  assert.equal(beats.equity?.schemeCode, 119807, "category consistency outranks a higher Sortino");
  const sortino = selectMonthlyTopMutualFund([
    fund({ schemeCode: 122639, schemeName: GROWTH, consistencyScore: 80, sortino: 0.8 }),
    fund({ schemeCode: 119807, schemeName: GROWTH, consistencyScore: 80, sortino: 1.4 }),
  ]);
  assert.equal(sortino.equity?.schemeCode, 119807);
  const fiveYear = selectMonthlyTopMutualFund([
    fund({ schemeCode: 122639, schemeName: GROWTH, consistencyScore: 80, rolling5y: { count: 1, avg: 0.1, min: 0, max: 0, median: 0.1, positiveShare: 1 } }),
    fund({ schemeCode: 119807, schemeName: GROWTH, consistencyScore: 80, rolling5y: { count: 1, avg: 0.15, min: 0, max: 0, median: 0.15, positiveShare: 1 } }),
  ]);
  assert.equal(fiveYear.equity?.schemeCode, 119807);
  const drawdown = selectMonthlyTopMutualFund([
    fund({ schemeCode: 122639, schemeName: GROWTH, consistencyScore: 80, maxDrawdown: -0.3 }),
    fund({ schemeCode: 119807, schemeName: GROWTH, consistencyScore: 80, maxDrawdown: -0.1 }),
  ]);
  assert.equal(drawdown.equity?.schemeCode, 119807);
});

test("a fund that only wins over one year is not picked: the 1-year figure does not enter the ranking", () => {
  const picks = selectMonthlyTopMutualFund([
    fund({ schemeCode: 122639, schemeName: GROWTH, consistencyScore: 80, cagr1y: 0.9, categoryBeat: { threeYear: 0.2, fiveYear: null } }),
    fund({ schemeCode: 119807, schemeName: GROWTH, consistencyScore: 80, cagr1y: 0.01, categoryBeat: { threeYear: 0.8, fiveYear: null } }),
  ]);
  assert.equal(picks.equity?.schemeCode, 119807);
});

test("the Telegram text states which NAV a purchase placed now gets, when the cut-off is given", () => {
  const pick = fund({ schemeCode: 119807, schemeName: GROWTH, consistencyScore: 80 });
  const text = formatMonthlyPicks({ equity: pick, conservative: null }, [pick], "Dec 2026", {
    applicableDate: "2026-12-10",
    status: "AT_OR_AFTER_CUTOFF",
  });
  assert.match(text, /after the 15:00 IST cut-off\) takes the NAV dated 2026-12-10/);
  assert.doesNotMatch(formatMonthlyPicks({ equity: pick, conservative: null }, [pick], "Dec 2026"), /cut-off/);
});

test("a missing bucket leaves its pick empty and the other pick still stands", () => {
  const picks = selectMonthlyTopMutualFund([fund({ schemeCode: 120377, schemeName: GROWTH, consistencyScore: 75 })]);
  assert.equal(picks.equity, null);
  assert.equal(picks.conservative?.schemeCode, 120377);
});

test("the Telegram text shows both picks, why each is used, and escapes dynamic text", () => {
  const pick = fund({
    schemeCode: 119807, schemeName: "L&T <Mid> - Direct Plan - Growth", consistencyScore: 85,
    gross: [{ years: 3, lumpsum: { invested: 100000, value: 150000, gainPct: 0.5 }, sip: { invested: 360000, value: 500000, xirr: 0.2 } }],
  });
  const ba = fund({ schemeCode: 120377, schemeName: "ICICI BA - Direct Plan - Growth", category: "Hybrid Scheme - Balanced Advantage", consistencyScore: 72 });
  const text = formatMonthlyPicks({ equity: pick, conservative: ba }, [pick, ba], "Dec 2026");
  assert.match(text, /^🏆 <b>Monthly Top Mutual Fund Picks \(Dec 2026\)<\/b>/);
  assert.match(text, /<b>1\. Equity Wealth Pick<\/b>/);
  assert.match(text, /<b>2\. Conservative \/ Lumpsum Parking Pick<\/b>/);
  assert.match(text, /L&amp;T &lt;Mid&gt;/);
  assert.match(text, /<b>Score:<\/b> 85\/100/);
  assert.match(text, /5-year-plus SIP/); // why the equity pick wins
  assert.match(text, /one-time lumpsum/); // when to use the conservative pick
  assert.match(text, /₹1,00,000 One-Time \(3Y Gross\): ₹1,50,000/);
  assert.match(text, /₹10,000\/mo SIP \(3Y Gross\): ₹5,00,000 \(Invested ₹3,60,000\)/);
});

test("a missing pick says so in the text rather than disappearing", () => {
  const text = formatMonthlyPicks({ equity: null, conservative: null }, [], "Dec 2026");
  assert.match(text, /No equity fund qualifies this month\./);
  assert.match(text, /No Balanced Advantage fund qualifies this month\./);
});

test("the picks are sent once per IST month, inside the first week and the 09:30 window", async () => {
  const sent: string[] = [];
  const deps = {
    loadFunds: async () => [fund({ schemeCode: 119807, schemeName: GROWTH, consistencyScore: 80 })],
    send: async (text: string) => {
      sent.push(text);
      return { success: true };
    },
    io,
  };
  const first = await runMonthlyPick(new Date("2026-12-03T09:35:00+05:30"), deps);
  assert.deepEqual(first, { sent: true, reason: "PICKS_SENT", key: "mf-monthly-2026-12" });
  const again = await runMonthlyPick(new Date("2026-12-04T09:31:00+05:30"), deps);
  assert.equal(again.reason, "ALREADY_SENT_THIS_MONTH");
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /Monthly Top Mutual Fund Picks \(Dec 2026\)/);
});

test("outside the window, or with no eligible pick, nothing is sent and the month is not marked", async () => {
  const deps = {
    loadFunds: async () => [fund({ schemeCode: 119807, schemeName: GROWTH, historyYears: 1 })],
    send: async () => ({ success: true }),
    io,
  };
  assert.equal((await runMonthlyPick(new Date("2026-12-10T09:35:00+05:30"), deps)).reason, "OUTSIDE_WINDOW");
  assert.equal((await runMonthlyPick(new Date("2026-12-03T10:00:00+05:30"), deps)).reason, "OUTSIDE_WINDOW");
  assert.equal((await runMonthlyPick(new Date("2026-12-03T09:35:00+05:30"), deps)).reason, "NO_ELIGIBLE_FUND");
});

test("a failed send is not marked, so the next day's tick can retry", async () => {
  const loadFunds = async () => [fund({ schemeCode: 119807, schemeName: GROWTH, consistencyScore: 80 })];
  const failing = await runMonthlyPick(new Date("2026-12-03T09:35:00+05:30"), { loadFunds, io, send: async () => ({ success: false, error: "down" }) });
  assert.equal(failing.reason, "SEND_FAILED: down");
  const retry = await runMonthlyPick(new Date("2026-12-04T09:35:00+05:30"), { loadFunds, io, send: async () => ({ success: true }) });
  assert.equal(retry.sent, true);
});
