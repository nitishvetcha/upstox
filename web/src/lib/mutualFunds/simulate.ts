// SIP, lumpsum and top-up simulations. Mode A replays a fund's real NAVs; Mode B projects at an assumed CAGR.
// Money is in rupees. Rates are decimals. Pre-tax, except the Mode B LTCG estimate.
import { indexOnOrAfter, shiftYears, yearsBetween, type NavPoint } from "./nav.ts";
import { xirr, type CashFlow } from "./xirr.ts";

export type TopUpMode = "NONE" | "UPFRONT" | "ANNUAL" | "DIP";

export interface PlanOptions {
  years: number; // 1, 3, 5 or 10 for the backtest window
  monthlyAmount: number; // SIP instalment; 0 for a pure lumpsum
  sipDay: number; // 1-28: the SIP buys on the first NAV on or after this day of the month
  topUp: { mode: TopUpMode; amount: number; dipPercent: number };
}

export interface PlanResult {
  startDate: string;
  endDate: string;
  invested: number;
  finalValue: number;
  gain: number;
  units: number;
  xirr: number | null;
  purchases: number;
}

// Returns a message when the options are unusable, otherwise null.
export function checkPlan(o: PlanOptions): string | null {
  if (![1, 3, 5, 10].includes(o.years)) return "years must be 1, 3, 5 or 10";
  if (!Number.isFinite(o.monthlyAmount) || o.monthlyAmount < 0) return "monthly amount must be zero or more";
  if (!Number.isInteger(o.sipDay) || o.sipDay < 1 || o.sipDay > 28) return "SIP day must be 1 to 28";
  if (!Number.isFinite(o.topUp.amount) || o.topUp.amount < 0) return "top-up amount must be zero or more";
  if (!(o.topUp.dipPercent > 0 && o.topUp.dipPercent <= 50)) return "dip must be above 0% and at most 50%";
  const hasTopUp = o.topUp.mode !== "NONE" && o.topUp.amount > 0;
  if (o.monthlyAmount === 0 && !hasTopUp) return "enter a SIP or a top-up amount";
  return null;
}

// Replays the plan over the last `years` years of real NAVs. Null when the history does not cover the window.
export function simulatePlan(series: readonly NavPoint[], o: PlanOptions): PlanResult | null {
  if (series.length < 2 || checkPlan(o) !== null) return null;
  const end = series[series.length - 1]!;
  const startDate = shiftYears(end.date, -o.years);
  const startIdx = indexOnOrAfter(series, startDate);
  if (startIdx < 0 || startIdx >= series.length - 1) return null;
  const start = series[startIdx]!;
  // History must begin within a week of the window start; otherwise the window is not covered and the answer would be invented.
  if (yearsBetween(startDate, start.date) * 365.25 > 7) return null;

  const flows: CashFlow[] = [];
  let units = 0;
  let invested = 0;
  const buy = (p: NavPoint, amount: number) => {
    units += amount / p.nav;
    invested += amount;
    flows.push({ date: p.date, amount: -amount });
  };

  if (o.topUp.mode === "UPFRONT" && o.topUp.amount > 0) buy(start, o.topUp.amount);
  let lastSipMonth = "";
  let anniversary = 1; // the top-up falls on each anniversary of the window start
  let reference = start.nav; // DIP: highest NAV since the last purchase

  for (let i = startIdx; i < series.length; i++) {
    const p = series[i]!;
    // An instalment counts only when its SIP date falls inside the window, so a 1-year plan has 12 instalments.
    const month = p.date.slice(0, 7);
    const sipDate = `${month}-${String(o.sipDay).padStart(2, "0")}`;
    if (o.monthlyAmount > 0 && month !== lastSipMonth && p.date >= sipDate && sipDate >= startDate) {
      buy(p, o.monthlyAmount);
      lastSipMonth = month;
    }
    if (o.topUp.mode === "ANNUAL" && o.topUp.amount > 0) {
      while (anniversary < o.years && p.date >= shiftYears(startDate, anniversary)) {
        buy(p, o.topUp.amount);
        anniversary++;
      }
    }
    if (o.topUp.mode === "DIP" && o.topUp.amount > 0) {
      if (p.nav > reference) reference = p.nav;
      else if (p.nav <= reference * (1 - o.topUp.dipPercent / 100)) {
        buy(p, o.topUp.amount);
        reference = p.nav;
      }
    }
  }

  const finalValue = units * end.nav;
  flows.push({ date: end.date, amount: finalValue });
  return {
    startDate: start.date,
    endDate: end.date,
    invested,
    finalValue,
    gain: finalValue - invested,
    units,
    xirr: xirr(flows),
    purchases: flows.length - 1,
  };
}

// ---- Mode B: forward projection at an assumed CAGR ----

export const LTCG_RATE = 0.125;
export const LTCG_EXEMPT = 125_000; // per financial year; applied once here, at the horizon exit

export interface ProjectionInput {
  years: number; // 1 to 25
  expectedCagr: number; // 0.08 to 0.18
  monthlySip: number;
  lumpsum: number;
  annualTopUp: number; // paid at each anniversary after the first year
}

export interface ProjectionRow {
  label: "SIP" | "LUMPSUM" | "SIP_TOPUP";
  invested: number;
  finalValue: number;
  gain: number;
  ltcg: number;
  netValue: number;
  netGain: number;
}

export function checkProjection(i: ProjectionInput): string | null {
  if (!Number.isInteger(i.years) || i.years < 1 || i.years > 25) return "years must be a whole number from 1 to 25";
  if (!(i.expectedCagr >= 0.08 && i.expectedCagr <= 0.18)) return "expected CAGR must be between 8% and 18%";
  for (const v of [i.monthlySip, i.lumpsum, i.annualTopUp]) {
    if (!Number.isFinite(v) || v < 0) return "amounts must be zero or more";
  }
  if (i.monthlySip === 0 && i.lumpsum === 0 && i.annualTopUp === 0) return "enter an amount";
  return null;
}

// SIP instalments land at the start of each month and compound monthly at the rate that gives the expected CAGR.
function sipFuture(i: ProjectionInput, topUp: number): { invested: number; value: number } {
  const months = i.years * 12;
  const r = (1 + i.expectedCagr) ** (1 / 12) - 1;
  let value = 0;
  let invested = 0;
  for (let m = 0; m < months; m++) {
    if (m > 0 && m % 12 === 0) {
      value += topUp;
      invested += topUp;
    }
    value = (value + i.monthlySip) * (1 + r);
    invested += i.monthlySip;
  }
  return { invested, value };
}

export function projectOptions(i: ProjectionInput): ProjectionRow[] {
  const row = (label: ProjectionRow["label"], invested: number, finalValue: number): ProjectionRow => {
    const gain = finalValue - invested;
    const ltcg = LTCG_RATE * Math.max(0, gain - LTCG_EXEMPT);
    return { label, invested, finalValue, gain, ltcg, netValue: finalValue - ltcg, netGain: gain - ltcg };
  };
  const sip = sipFuture(i, 0);
  const sipTop = sipFuture(i, i.annualTopUp);
  const lump = i.lumpsum * (1 + i.expectedCagr) ** i.years;
  return [
    row("SIP", sip.invested, sip.value),
    row("LUMPSUM", i.lumpsum, lump),
    row("SIP_TOPUP", sipTop.invested, sipTop.value),
  ];
}
