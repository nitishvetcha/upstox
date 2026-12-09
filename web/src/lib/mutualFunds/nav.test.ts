// NAV maths: parsing, CAGR, rolling 3-year returns, maximum drawdown and volatility. Synthetic series, so every answer is known.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  annualisedVolatility,
  applicableNavDate,
  beatShareAgainst,
  calendarYearReturns,
  dayChange,
  describeCutoff,
  downsideDeviation,
  maxDrawdown,
  navCutoffStatus,
  parseNavRows,
  rollingShareAbove,
  rollingStats,
  rollingThreeYear,
  shiftYears,
  sortinoRatio,
  trailingCagr,
  type NavPoint,
} from "./nav.ts";

// Points every `stepDays` days from `start`, with NAV given by `navAt(i)`.
function series(start: string, count: number, navAt: (i: number) => number, stepDays = 7): NavPoint[] {
  const out: NavPoint[] = [];
  const t0 = Date.parse(`${start}T00:00:00Z`);
  for (let i = 0; i < count; i++) {
    out.push({ date: new Date(t0 + i * stepDays * 86_400_000).toISOString().slice(0, 10), nav: navAt(i) });
  }
  return out;
}

test("NAV rows: DD-MM-YYYY becomes ISO, rows sort oldest first, bad rows are dropped, one NAV per date", () => {
  const parsed = parseNavRows([
    { date: "04-12-2026", nav: "96.5" },
    { date: "02-12-2026", nav: "96.1" },
    { date: "02-12-2026", nav: "96.2" }, // duplicate date: the later row in the feed wins
    { date: "31-02-2026", nav: "x" },
    { date: "03-12-2026", nav: "0" }, // non-positive NAV is dropped
  ]);
  assert.deepEqual(parsed, [
    { date: "2026-12-02", nav: 96.2 },
    { date: "2026-12-04", nav: 96.5 },
  ]);
});

test("CAGR: a NAV that doubles every five years is 2^(1/5) - 1 over 5Y, whatever the window's start point", () => {
  // Exponential in calendar time, so the CAGR is the same for any start point inside the window.
  const s = series("2019-06-01", 300, (i) => 100 * 2 ** ((i * 7) / 365.25 / 5));
  assert.ok(Math.abs((trailingCagr(s, 5) ?? NaN) - (2 ** (1 / 5) - 1)) < 1e-3);
});

test("CAGR: null when the history does not reach back to the requested window", () => {
  const s = series("2024-01-01", 60, () => 100);
  assert.equal(trailingCagr(s, 5), null);
  assert.equal(trailingCagr(s, 1) === null, false);
});

test("Max drawdown: the deepest fall from a running peak (120 down to 90 is -25%), not the overall change", () => {
  const s = series("2024-01-01", 4, (i) => [100, 120, 90, 130][i]!);
  assert.ok(Math.abs((maxDrawdown(s) ?? NaN) + 0.25) < 1e-12);
  assert.equal(maxDrawdown([]), null);
});

test("Max drawdown: a fund that only rises has no drawdown", () => {
  assert.equal(maxDrawdown(series("2024-01-01", 5, (i) => 100 + i)), 0);
});

test("Volatility: a steady, identical daily move has no volatility", () => {
  const s = series("2024-01-01", 40, (i) => 100 * 1.01 ** i, 1);
  assert.ok((annualisedVolatility(s) ?? NaN) < 1e-9);
});

test("Volatility: alternating daily moves of about 1% annualise to about 19% (per-day move times the square root of 365.25)", () => {
  const s = series("2024-01-01", 800, (i) => (i % 2 === 0 ? 100 : 101), 1);
  const expected = Math.log(101 / 100) * Math.sqrt(365.25);
  assert.ok(Math.abs((annualisedVolatility(s) ?? NaN) - expected) < 0.005);
});

test("Rolling 3-year: a rising fund has a positive average and every window is positive", () => {
  const s = series("2019-01-01", 600, (i) => 100 * 1.001 ** i);
  const r = rollingThreeYear(s);
  assert.ok(r);
  assert.equal(r!.positiveShare, 1);
  // Every window has the same CAGR here, so avg and min can differ only by rounding.
  assert.ok(r!.min > 0 && r!.avg >= r!.min - 1e-12 && r!.max >= r!.avg - 1e-12);
});

test("Rolling 3-year: null when there is less than three years of history", () => {
  assert.equal(rollingThreeYear(series("2025-01-01", 40, () => 100)), null);
});

test("shiftYears: 29 February in a non-leap year falls back to 28 February", () => {
  assert.equal(shiftYears("2024-02-29", -1), "2023-02-28");
  assert.equal(shiftYears("2024-02-29", 1), "2025-02-28");
  assert.equal(shiftYears("2024-02-29", -4), "2020-02-29", "a leap day stays when the target year is leap");
});

// 2026-12-09 is a Wednesday; 2026-12-12 Saturday; 2026-12-25 Christmas (NSE holiday); 2026-11-10 Diwali (NSE holiday).
test("applicableNavDate: before 15:00 IST on a trading day takes that day's NAV", () => {
  assert.equal(applicableNavDate(new Date("2026-12-09T10:00:00+05:30")), "2026-12-09");
  assert.equal(applicableNavDate(new Date("2026-12-09T14:59:00+05:30")), "2026-12-09");
});

test("applicableNavDate: at or after 15:00 IST takes the next trading day's NAV", () => {
  assert.equal(applicableNavDate(new Date("2026-12-09T15:00:00+05:30")), "2026-12-10");
  assert.equal(applicableNavDate(new Date("2026-12-09T15:30:00+05:30")), "2026-12-10");
});

test("applicableNavDate: a weekend takes the next trading day (Monday)", () => {
  assert.equal(applicableNavDate(new Date("2026-12-12T10:00:00+05:30")), "2026-12-14");
});

test("applicableNavDate: a holiday takes the next trading day, skipping any weekend after it", () => {
  assert.equal(applicableNavDate(new Date("2026-11-10T10:00:00+05:30")), "2026-11-11");
  assert.equal(applicableNavDate(new Date("2026-12-25T10:00:00+05:30")), "2026-12-28", "Friday holiday: the weekend is skipped");
});

test("shiftYears moves a calendar date by whole years", () => {
  assert.equal(shiftYears("2026-12-04", -3), "2023-12-04");
});

test("calendar-year returns: each full year from its last NAV of the year before, and the latest year to date", () => {
  const daily: NavPoint[] = [
    { date: "2024-12-31", nav: 100 },
    { date: "2025-06-30", nav: 120 },
    { date: "2025-12-31", nav: 110 },
    { date: "2026-03-31", nav: 132 },
  ];
  const rounded = calendarYearReturns(daily, 3).map((r) => ({ year: r.year, ret: r.ret === null ? null : Math.round(r.ret * 1e6) / 1e6 }));
  assert.deepEqual(rounded, [
    { year: 2026, ret: 0.2 }, // 110 at end of 2025 to 132
    { year: 2025, ret: 0.1 }, // 100 at end of 2024 to 110
    { year: 2024, ret: null }, // no NAV before 2024 year-end: not covered
  ]);
});

test("day change: latest NAV against the one before, and null with a single NAV", () => {
  const change = dayChange([{ date: "2026-12-03", nav: 100 }, { date: "2026-12-04", nav: 101 }]);
  assert.ok(change && Math.abs(change.abs - 1) < 1e-9 && Math.abs(change.pct - 0.01) < 1e-9);
  assert.equal(dayChange([{ date: "2026-12-04", nav: 101 }]), null);
});

test("share of 3-year windows that beat a hurdle rate", () => {
  // 3-year CAGR of about 7.2% in every window (100 to 124 over 3 years, then growth in steps)
  const steady = series("2019-01-07", 260, (i) => 100 * 1.07 ** (i / 52));
  assert.ok(Math.abs((rollingShareAbove(steady, 0.06) ?? 0) - 1) < 1e-9, "every window beats 6%");
  assert.equal(rollingShareAbove(steady, 0.08), 0, "no window beats 8%");
  assert.equal(rollingShareAbove(series("2025-01-01", 40, () => 100), 0.06), null, "no 3-year window yet");
});

test("rolling 5-year stats: a steady 7% fund has a median 5-year CAGR of about 7%, and windows only from year five", () => {
  const s = series("2015-01-07", 400, (i) => 100 * 1.07 ** (i / 52));
  const r = rollingStats(s, 5);
  assert.ok(r && r.count > 0);
  assert.ok(Math.abs(r!.median - 0.07) < 0.002, `median ${r!.median}`);
  assert.equal(rollingStats(series("2024-01-01", 100, () => 100), 5), null, "under five years of history: no window");
});

test("category beat: a fund growing 12% beats peers at 8% in every window, and loses to peers at 15%", () => {
  const own = series("2019-01-07", 300, (i) => 100 * 1.12 ** (i / 52));
  const slow = series("2019-01-07", 300, (i) => 100 * 1.08 ** (i / 52));
  const fast = series("2019-01-07", 300, (i) => 100 * 1.15 ** (i / 52));
  assert.equal(beatShareAgainst(own, [slow], 3), 1);
  assert.equal(beatShareAgainst(own, [fast], 3), 0);
  assert.equal(beatShareAgainst(own, [], 3), null, "no peers, no comparison");
});

test("category beat compares on the same end dates: the median of peers, and a peer with no window on a date is skipped", () => {
  const own = series("2019-01-07", 300, (i) => 100 * 1.12 ** (i / 52));
  const slow = series("2019-01-07", 300, (i) => 100 * 1.08 ** (i / 52));
  const fast = series("2019-01-07", 300, (i) => 100 * 1.15 ** (i / 52));
  // Median of (8%, 15%) is 11.5%: the 12% fund beats the median in every window.
  assert.equal(beatShareAgainst(own, [slow, fast], 3), 1);
  // A peer that only starts after the fund's windows end gives no comparison at all.
  assert.equal(beatShareAgainst(own, [series("2030-01-01", 10, () => 100)], 3), null);
});

test("downside deviation: only falling log returns count, so an alternating 1% fund has about half the volatility", () => {
  const s = series("2024-01-01", 800, (i) => (i % 2 === 0 ? 100 : 101), 1);
  const expected = Math.log(101 / 100) * Math.sqrt(0.5) * Math.sqrt(365.25);
  assert.ok(Math.abs((downsideDeviation(s) ?? NaN) - expected) < 0.01, `got ${downsideDeviation(s)}`);
  assert.equal(downsideDeviation(series("2024-01-01", 40, (i) => 100 * 1.01 ** i, 1)), 0, "a rising fund has no downside");
});

test("Sortino: needs three years of history, and is null when the fund never falls", () => {
  assert.equal(sortinoRatio(series("2025-01-01", 40, (i) => 100 + (i % 2), 7)), null, "under three years");
  assert.equal(sortinoRatio(series("2019-01-07", 300, (i) => 100 * 1.1 ** (i / 52))), null, "no downside");
  const dipping = series("2019-01-07", 300, (i) => 100 * 1.15 ** (i / 52) * (i % 3 === 2 ? 0.96 : 1));
  const sortino = sortinoRatio(dipping);
  assert.ok(sortino !== null && sortino > 0, `sortino ${sortino}`);
});

test("cut-off: before 15:00 IST on a trading day takes that day; at 15:00 it moves on; a weekend or holiday is its own status", () => {
  assert.deepEqual(navCutoffStatus(new Date("2026-12-09T14:59:00+05:30")), { applicableDate: "2026-12-09", status: "BEFORE_CUTOFF" });
  assert.deepEqual(navCutoffStatus(new Date("2026-12-09T15:00:00+05:30")), { applicableDate: "2026-12-10", status: "AT_OR_AFTER_CUTOFF" });
  assert.deepEqual(navCutoffStatus(new Date("2026-12-12T10:00:00+05:30")), { applicableDate: "2026-12-14", status: "NON_TRADING_DAY" });
  assert.deepEqual(navCutoffStatus(new Date("2026-12-25T10:00:00+05:30")), { applicableDate: "2026-12-28", status: "NON_TRADING_DAY" });
});

test("cut-off wording: the sentence names the NAV date and why", () => {
  assert.equal(describeCutoff({ applicableDate: "2026-12-10", status: "AT_OR_AFTER_CUTOFF" }), "A purchase placed now (after the 15:00 IST cut-off) takes the NAV dated 2026-12-10");
  assert.match(describeCutoff({ applicableDate: "2026-12-14", status: "NON_TRADING_DAY" }), /market closed\) takes the NAV dated 2026-12-14/);
});
