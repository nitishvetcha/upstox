// SIP, lumpsum and top-up math on real-NAV replays, plus the forward projection and its LTCG estimate. Synthetic NAV paths, so the answers are known.
import { test } from "node:test";
import assert from "node:assert/strict";
import { yearsBetween, type NavPoint } from "./nav.ts";
import { checkPlan, checkProjection, projectOptions, simulatePlan, type PlanOptions } from "./simulate.ts";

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

test("Projection: a lumpsum at 12% for 10 years compounds exactly, and the LTCG estimate deducts 12.5% above the ₹1.25 lakh exemption", () => {
  const [, lump] = projectOptions({ years: 10, expectedCagr: 0.12, monthlySip: 0, lumpsum: 100_000, annualTopUp: 0 });
  const fv = 100_000 * 1.12 ** 10;
  assert.ok(Math.abs(lump!.finalValue - fv) < 1e-6);
  assert.ok(Math.abs(lump!.ltcg - 0.125 * (fv - 100_000 - 125_000)) < 1e-6);
  assert.ok(Math.abs(lump!.netValue - (fv - lump!.ltcg)) < 1e-6);
});

test("Projection: a SIP at a 12% CAGR for one year matches the closed-form future value of monthly instalments", () => {
  const [sip] = projectOptions({ years: 1, expectedCagr: 0.12, monthlySip: 10_000, lumpsum: 0, annualTopUp: 0 });
  const r = 1.12 ** (1 / 12) - 1;
  const fv = 10_000 * (1 + r) * ((1 + r) ** 12 - 1) / r;
  assert.equal(sip!.invested, 120_000);
  assert.ok(Math.abs(sip!.finalValue - fv) < 0.5);
});

test("Projection: no LTCG is charged when the gain stays inside the ₹1.25 lakh exemption", () => {
  const [, lump] = projectOptions({ years: 1, expectedCagr: 0.08, monthlySip: 0, lumpsum: 100_000, annualTopUp: 0 });
  assert.equal(lump!.ltcg, 0);
});

test("Projection inputs are bounded: years 1 to 25 and expected CAGR 8% to 18%", () => {
  assert.match(checkProjection({ years: 26, expectedCagr: 0.12, monthlySip: 1000, lumpsum: 0, annualTopUp: 0 }) ?? "", /years/);
  assert.match(checkProjection({ years: 10, expectedCagr: 0.25, monthlySip: 1000, lumpsum: 0, annualTopUp: 0 }) ?? "", /CAGR/);
  assert.equal(checkProjection({ years: 10, expectedCagr: 0.12, monthlySip: 1000, lumpsum: 0, annualTopUp: 0 }), null);
});
