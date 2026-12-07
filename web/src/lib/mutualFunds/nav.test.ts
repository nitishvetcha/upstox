// NAV maths: parsing, CAGR, rolling 3-year returns, maximum drawdown and volatility. Synthetic series, so every answer is known.
import { test } from "node:test";
import assert from "node:assert/strict";
import { annualisedVolatility, maxDrawdown, parseNavRows, rollingThreeYear, shiftYears, trailingCagr, type NavPoint } from "./nav.ts";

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

test("shiftYears moves a calendar date by whole years", () => {
  assert.equal(shiftYears("2026-12-04", -3), "2023-12-04");
});
