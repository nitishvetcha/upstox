// SIP, lumpsum and top-up simulations on real NAVs. Money is in rupees. Rates are decimals. Pre-tax.
// Custom plans and forward estimates live in scenario.ts.
import { indexOnOrAfter, shiftYears, yearsBetween, type NavPoint } from "./nav.ts";
import { xirr, type CashFlow } from "./xirr.ts";

export const LTCG_RATE = 0.125;
export const LTCG_EXEMPT = 125_000; // per financial year; applied once at the horizon exit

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

// The window of the last `years` years of NAVs: its first date and index. Null when the history does not cover it.
export function windowStart(series: readonly NavPoint[], years: number): { startDate: string; startIdx: number } | null {
  if (series.length < 2) return null;
  const startDate = shiftYears(series[series.length - 1]!.date, -years);
  const startIdx = indexOnOrAfter(series, startDate);
  if (startIdx < 0 || startIdx >= series.length - 1) return null;
  // History must begin within a week of the window start; otherwise the window is not covered and the answer would be invented.
  if (yearsBetween(startDate, series[startIdx]!.date) * 365.25 > 7) return null;
  return { startDate, startIdx };
}

// Replays the plan over the last `years` years of real NAVs. Null when the history does not cover the window.
export function simulatePlan(series: readonly NavPoint[], o: PlanOptions): PlanResult | null {
  if (checkPlan(o) !== null) return null;
  const win = windowStart(series, o.years);
  if (!win) return null;
  const { startDate, startIdx } = win;
  const end = series[series.length - 1]!;
  const start = series[startIdx]!;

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
