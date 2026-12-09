// SIP, lumpsum and top-up math on real-NAV replays. Synthetic NAV paths, so the answers are known.
import { test } from "node:test";
import assert from "node:assert/strict";
import { yearsBetween, type NavPoint } from "./nav.ts";
import { checkPlan, simulatePlan, type PlanOptions } from "./simulate.ts";

function daily(start: string, count: number, navAt: (i: number) => number): NavPoint[] {
  const out: NavPoint[] = [];
  const t0 = Date.parse(`${start}T00:00:00Z`);
  for (let i = 0; i < count; i++) out.push({ date: new Date(t0 + i * 86_400_000).toISOString().slice(0, 10), nav: navAt(i) });
  return out;
}

const plan = (over: Partial<PlanOptions>): PlanOptions => ({
  years: 1,
  monthlyAmount: 0,
  sipDay: 1,
  topUp: { mode: "NONE", amount: 0, dipPercent: 5 },
  ...over,
});

test("SIP: a 1-year window at a flat NAV has 12 instalments of 1000, 1200 units, and no gain", () => {
  const r = simulatePlan(daily("2025-06-01", 400, () => 10), plan({ monthlyAmount: 1000 }));
  assert.ok(r);
  assert.equal(r!.purchases, 12);
  assert.equal(r!.invested, 12_000);
  assert.ok(Math.abs(r!.units - 1200) < 1e-9);
  assert.ok(Math.abs(r!.finalValue - 12_000) < 1e-6);
  assert.ok(Math.abs(r!.xirr ?? NaN) < 1e-9);
});

test("SIP: a 3-year window has 36 monthly instalments", () => {
  const r = simulatePlan(daily("2024-01-01", 1200, () => 10), plan({ years: 3, monthlyAmount: 1000 }));
  assert.equal(r!.purchases, 36);
  assert.equal(r!.invested, 36_000);
});

test("Lumpsum: a NAV that doubles every five years gives a 5Y CAGR of 2^(1/5) - 1, which is the XIRR of one buy and one sell", () => {
  const s = daily("2019-06-01", 2200, (i) => 100 * 2 ** ((i) / 365.25 / 5));
  const r = simulatePlan(s, plan({ years: 5, topUp: { mode: "UPFRONT", amount: 100_000, dipPercent: 5 } }));
  assert.ok(r);
  assert.equal(r!.invested, 100_000);
  assert.ok(Math.abs((r!.xirr ?? NaN) - (2 ** (1 / 5) - 1)) < 1e-3);
  assert.ok(Math.abs(r!.finalValue - 100_000 * (1 + r!.xirr!) ** yearsBetween(r!.startDate, r!.endDate)) < 1e-3);
});

test("SIP + annual top-up: 36 instalments plus one top-up on each anniversary after the first (2 for 3 years)", () => {
  const r = simulatePlan(daily("2024-01-01", 1200, () => 10), plan({ years: 3, monthlyAmount: 1000, topUp: { mode: "ANNUAL", amount: 5000, dipPercent: 5 } }));
  assert.equal(r!.purchases, 38);
  assert.equal(r!.invested, 46_000);
  assert.ok(Math.abs(r!.gain) < 1e-6);
});

test("SIP + dip top-up: a fall of 5% from the reference buys once, and the reference resets to the new NAV", () => {
  // Flat at 100 for 200 days, then 94: the first point at or below 95 (100 less 5%) triggers one top-up.
  const s = daily("2025-01-01", 400, (i) => (i < 200 ? 100 : 94));
  const r = simulatePlan(s, plan({ topUp: { mode: "DIP", amount: 1000, dipPercent: 5 } }));
  assert.equal(r!.purchases, 1);
  assert.equal(r!.invested, 1000);
});

test("Window not covered by the history: null, not a made-up number", () => {
  assert.equal(simulatePlan(daily("2025-06-01", 100, () => 10), plan({ years: 5, monthlyAmount: 1000 })), null);
});

test("Plan checks: years must be 1, 3, 5 or 10; a plan needs a SIP or a top-up that the mode actually buys", () => {
  assert.match(checkPlan(plan({ years: 2, monthlyAmount: 1000 })) ?? "", /years/);
  assert.match(checkPlan(plan({ monthlyAmount: 0 })) ?? "", /enter a SIP or a top-up/);
  assert.equal(checkPlan(plan({ monthlyAmount: 0, topUp: { mode: "UPFRONT", amount: 5000, dipPercent: 5 } })), null);
  assert.equal(checkPlan(plan({ monthlyAmount: 1000 })), null);
});

// A NAV that is 1000 on one day and 10 otherwise: buying that day or not is then visible in the units.
const spike = (spikeDate: string, start: string, count: number) => daily(start, count, (i) => (new Date(Date.parse(`${start}T00:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10) === spikeDate ? 1000 : 10));

test("SIP placed at 15:30 IST takes the next trading day's NAV, not the same day's", () => {
  // 2026-12-09 is a Wednesday and not a holiday. Window 2026-06-01 to 2027-06-01 covers the December instalment.
  const series = spike("2026-12-09", "2025-12-01", 548);
  const at10 = simulatePlan(series, plan({ years: 1, monthlyAmount: 1000, sipDay: 9 }));
  const at1530 = simulatePlan(series, plan({ years: 1, monthlyAmount: 1000, sipDay: 9, purchaseMinuteIst: 15 * 60 + 30 }));
  assert.ok(at10 && at1530);
  // 10:00 buys the 1000 NAV (1 unit); 15:30 buys the next day's 10 NAV (100 units).
  assert.ok(Math.abs(at1530!.units - at10!.units - 99) < 1e-9, `${at1530!.units} vs ${at10!.units}`);
});

test("SIP on an exchange holiday takes the next trading day's NAV, not the holiday's row", () => {
  // 2026-11-10 is a listed NSE holiday: the instalment must not use that row's NAV.
  const flat = simulatePlan(daily("2025-12-01", 548, () => 10), plan({ years: 1, monthlyAmount: 1000, sipDay: 10 }));
  const holiday = simulatePlan(spike("2026-11-10", "2025-12-01", 548), plan({ years: 1, monthlyAmount: 1000, sipDay: 10 }));
  assert.ok(flat && holiday);
  assert.ok(Math.abs(holiday!.units - flat!.units) < 1e-9, `${holiday!.units} vs ${flat!.units}`);
});

test("a purchase time outside the day is rejected", () => {
  assert.match(checkPlan(plan({ monthlyAmount: 1000, purchaseMinuteIst: 1440 })) ?? "", /purchase time/);
});
