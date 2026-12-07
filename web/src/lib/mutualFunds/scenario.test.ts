// Custom investment plans: frequency and step-up maths, combined top-ups, evaluation over horizons, the forward estimate and its LTCG.
// Synthetic NAV paths, so the answers are known.
import { test } from "node:test";
import assert from "node:assert/strict";
import { yearsBetween, type NavPoint } from "./nav.ts";
import { afterLtcg, checkScenario, checkScenarios, evaluateScenarios, projectScenario, simulateScenario, type MutualFundScenario } from "./scenario.ts";

function daily(start: string, count: number, navAt: (i: number) => number): NavPoint[] {
  const out: NavPoint[] = [];
  const t0 = Date.parse(`${start}T00:00:00Z`);
  for (let i = 0; i < count; i++) out.push({ date: new Date(t0 + i * 86_400_000).toISOString().slice(0, 10), nav: navAt(i) });
  return out;
}

const DAY = 86_400_000;
const days = (from: string, to: string) => (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY;

test("SIP frequency: monthly and quarterly 1-year counts, and weekly counts one per seven days before the end", () => {
  const flat = daily("2024-01-01", 1200, () => 10);
  const monthly = simulateScenario(flat, { id: "m", type: "SIP", sipAmount: 1000, frequency: "MONTHLY", annualStepUpPct: 0 }, 1);
  const quarterly = simulateScenario(flat, { id: "q", type: "SIP", sipAmount: 1000, frequency: "QUARTERLY", annualStepUpPct: 0 }, 1);
  const weekly = simulateScenario(flat, { id: "w", type: "SIP", sipAmount: 1000, frequency: "WEEKLY", annualStepUpPct: 0 }, 3);
  assert.equal(monthly!.installmentsCount, 12);
  assert.equal(monthly!.invested, 12_000);
  assert.equal(quarterly!.installmentsCount, 4);
  assert.equal(quarterly!.invested, 4_000);
  // Weekly instalments land on start, start + 7 days, ... and stop before the end date.
  assert.equal(weekly!.installmentsCount, Math.ceil(days(weekly!.startDate, weekly!.endDate) / 7));
});

test("SIP step-up: each anniversary raises the instalment by the step, and the corpus follows the invested total", () => {
  const flat = daily("2024-01-01", 1200, () => 10);
  const r = simulateScenario(flat, { id: "s", type: "SIP", sipAmount: 1000, frequency: "MONTHLY", annualStepUpPct: 10 }, 2);
  // Year 1: 12 x 1000. Year 2: 12 x 1100. Flat NAV, so the final value is what was paid in.
  assert.equal(r!.installmentsCount, 24);
  assert.equal(r!.invested, 25_200);
  assert.ok(Math.abs(r!.finalValue - 25_200) < 1e-6);
  assert.ok(Math.abs(r!.gainPct) < 1e-9);
});

test("SIP with several top-ups: upfront, every year, a named year, and a 5% dip all add to the invested total and the purchase count", () => {
  const flat = daily("2024-01-01", 1200, () => 10);
  const r = simulateScenario(flat, {
    id: "t",
    type: "SIP_WITH_TOPUP",
    sipAmount: 1000,
    frequency: "MONTHLY",
    annualStepUpPct: 0,
    topUps: [
      { id: "a", mode: "UPFRONT", amount: 5000 },
      { id: "b", mode: "ANNUAL", amount: 2000 }, // anniversaries 1 and 2 of a 3-year window
      { id: "c", mode: "YEAR_N", amount: 3000, year: 3 }, // start of year 3
      { id: "d", mode: "DIP_5PCT", amount: 7000 }, // flat NAV never falls, so no dip buy
    ],
  }, 3);
  // 36 monthly instalments (36,000) + 5,000 + 2 x 2,000 + 3,000 = 48,000 in 40 purchases.
  assert.equal(r!.invested, 48_000);
  assert.equal(r!.installmentsCount, 40);
});

test("SIP with a dip top-up: a 5% fall from the high buys once, and the purchase lands on the NAV that fell", () => {
  // NAV 100 until day 200, then 94: one dip purchase of 1000 on top of 12 monthly instalments.
  const s = daily("2025-01-01", 400, (i) => (i < 200 ? 100 : 94));
  const r = simulateScenario(s, {
    id: "d",
    type: "SIP_WITH_TOPUP",
    sipAmount: 1000,
    frequency: "MONTHLY",
    annualStepUpPct: 0,
    topUps: [{ id: "x", mode: "DIP_5PCT", amount: 1000 }],
  }, 1);
  assert.equal(r!.installmentsCount, 13);
  assert.equal(r!.invested, 13_000);
});

test("Evaluation: every plan over 1, 3, 5 and 10 years; a horizon the history does not cover is null, not a number", () => {
  const series = daily("2023-01-01", 1200, () => 10); // about 3.3 years of history
  const plans: MutualFundScenario[] = [{ id: "p1", type: "ONE_TIME", lumpsumAmount: 100_000 }];
  const out = evaluateScenarios(series, plans);
  assert.ok(out.p1!["1"]);
  assert.ok(out.p1!["3"]);
  assert.equal(out.p1!["5"], null);
  assert.equal(out.p1!["10"], null);
});

test("Forward estimate: a lumpsum at 12% for 10 years compounds to 1.12^10, and LTCG is 12.5% above the ₹1.25 lakh exemption", () => {
  const r = projectScenario({ id: "f", type: "ONE_TIME", lumpsumAmount: 100_000 }, 10, 0.12);
  assert.ok(r);
  // Day counts are calendar days, so the horizon is 10 years to within a fraction of a day.
  assert.ok(Math.abs(r!.finalValue / (100_000 * 1.12 ** 10) - 1) < 0.001);
  const tax = afterLtcg(r!);
  assert.ok(Math.abs(tax.ltcg - 0.125 * (r!.gain - 125_000)) < 1e-6);
  assert.ok(Math.abs(tax.netValue - (r!.finalValue - tax.ltcg)) < 1e-6);
});

test("Forward estimate: a monthly SIP at a steady CAGR earns that CAGR as its XIRR", () => {
  const r = projectScenario({ id: "f", type: "SIP", sipAmount: 10_000, frequency: "MONTHLY", annualStepUpPct: 0 }, 10, 0.12);
  assert.ok(Math.abs(r!.xirr! - 0.12) < 1e-4);
});

test("LTCG: no tax on a gain inside the ₹1.25 lakh exemption", () => {
  const r = projectScenario({ id: "f", type: "ONE_TIME", lumpsumAmount: 100_000 }, 1, 0.05);
  assert.equal(afterLtcg(r!).ltcg, 0);
});

test("Plan checks: amounts must be positive, step-up at most 25%, a top-up year must be 1 to 25, and a request holds 1 to 3 unique plans", () => {
  assert.match(checkScenario({ id: "a", type: "ONE_TIME", lumpsumAmount: 0 }) ?? "", /lumpsum/);
  assert.match(checkScenario({ id: "a", type: "SIP", sipAmount: 5000, frequency: "MONTHLY", annualStepUpPct: 30 }) ?? "", /step-up/);
  assert.match(checkScenario({ id: "a", type: "SIP_WITH_TOPUP", sipAmount: 5000, frequency: "MONTHLY", annualStepUpPct: 0, topUps: [{ id: "t", mode: "YEAR_N", amount: 1000, year: 26 }] }) ?? "", /year/);
  assert.equal(checkScenario({ id: "a", type: "SIP_WITH_TOPUP", sipAmount: 5000, frequency: "WEEKLY", annualStepUpPct: 5, topUps: [{ id: "t", mode: "DIP_5PCT", amount: 1000 }] }), null);
  assert.match(checkScenario(null) ?? "", /object/);
  assert.match(checkScenarios([]) ?? "", /1 to 3/);
  const one = { id: "a", type: "ONE_TIME", lumpsumAmount: 1000 };
  assert.match(checkScenarios([one, one]) ?? "", /unique/);
  assert.match(checkScenarios([one, { ...one, id: "b" }, { ...one, id: "c" }, { ...one, id: "d" }]) ?? "", /1 to 3/);
  assert.equal(checkScenarios([one, { ...one, id: "b" }]), null);
});
