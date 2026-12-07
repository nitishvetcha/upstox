// Custom investment plans: a one-time lumpsum, a SIP (with optional yearly step-up), or a SIP with extra top-ups.
// Pure. History replays real NAVs; a forward estimate replays a synthetic NAV path that grows at an assumed CAGR.
// Money is in rupees. Rates are decimals (0.12 = 12%).
import { indexOnOrAfter, shiftYears, yearsBetween, type NavPoint } from "./nav.ts";
import { LTCG_EXEMPT, LTCG_RATE, windowStart } from "./simulate.ts";
import { xirr, type CashFlow } from "./xirr.ts";

export type SipFrequency = "MONTHLY" | "WEEKLY" | "QUARTERLY";
// YEAR_N buys at the start of year N (year 1 is the window start). DIP_5PCT buys after a 5% fall from the last high.
export type ScenarioTopUpMode = "UPFRONT" | "ANNUAL" | "YEAR_N" | "DIP_5PCT";
export interface TopUp {
  id: string;
  mode: ScenarioTopUpMode;
  amount: number;
  year?: number;
}

export type MutualFundScenario =
  | { id: string; type: "ONE_TIME"; lumpsumAmount: number }
  | { id: string; type: "SIP"; sipAmount: number; frequency: SipFrequency; annualStepUpPct: number }
  | { id: string; type: "SIP_WITH_TOPUP"; sipAmount: number; frequency: SipFrequency; annualStepUpPct: number; topUps: TopUp[] };

export interface ScenarioResult {
  startDate: string;
  endDate: string;
  invested: number;
  finalValue: number;
  gain: number;
  gainPct: number; // gain over invested
  xirr: number | null;
  installmentsCount: number; // every purchase: instalments and top-ups
}

export const HISTORY_YEARS = [1, 3, 5, 10] as const;
export const MAX_SCENARIOS = 3;
export const MAX_FUTURE_YEARS = 25;
const MAX_TOPUPS = 10;
const DIP_PERCENT = 5;
const MAX_AMOUNT = 100_000_000; // ₹10 crore per entry
const FREQUENCIES: readonly unknown[] = ["MONTHLY", "WEEKLY", "QUARTERLY"];
const TOPUP_MODES: readonly unknown[] = ["UPFRONT", "ANNUAL", "YEAR_N", "DIP_5PCT"];
const DAY_MS = 86_400_000;
const FUTURE_END = "2050-01-01"; // any fixed date: the synthetic path is relative to it

const amountOk = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v > 0 && v <= MAX_AMOUNT;

// Returns a message when a plan is unusable, otherwise null. Takes unknown input: it also checks request bodies.
export function checkScenario(raw: unknown): string | null {
  if (typeof raw !== "object" || raw === null) return "each plan must be an object";
  const s = raw as Record<string, unknown>;
  if (typeof s.id !== "string" || s.id === "") return "each plan needs an id";
  if (s.type === "ONE_TIME") return amountOk(s.lumpsumAmount) ? null : "lumpsum must be above zero, up to ₹10 crore";
  if (s.type !== "SIP" && s.type !== "SIP_WITH_TOPUP") return "unknown plan type";
  if (!amountOk(s.sipAmount)) return "SIP amount must be above zero, up to ₹10 crore";
  if (!FREQUENCIES.includes(s.frequency)) return "frequency must be monthly, weekly or quarterly";
  if (typeof s.annualStepUpPct !== "number" || !(s.annualStepUpPct >= 0 && s.annualStepUpPct <= 25)) return "step-up must be from 0% to 25%";
  if (s.type === "SIP") return null;
  if (!Array.isArray(s.topUps) || s.topUps.length > MAX_TOPUPS) return `up to ${MAX_TOPUPS} top-ups per plan`;
  for (const t of s.topUps as unknown[]) {
    if (typeof t !== "object" || t === null) return "each top-up must be an object";
    const u = t as Record<string, unknown>;
    if (typeof u.id !== "string" || u.id === "") return "each top-up needs an id";
    if (!amountOk(u.amount)) return "top-up amount must be above zero, up to ₹10 crore";
    if (!TOPUP_MODES.includes(u.mode)) return "unknown top-up timing";
    if (u.mode === "YEAR_N" && !(Number.isInteger(u.year) && (u.year as number) >= 1 && (u.year as number) <= MAX_FUTURE_YEARS)) {
      return `top-up year must be 1 to ${MAX_FUTURE_YEARS}`;
    }
  }
  return null;
}

// Checks a whole request: one to three plans with unique ids.
export function checkScenarios(list: unknown): string | null {
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_SCENARIOS) return `give 1 to ${MAX_SCENARIOS} plans`;
  const ids = new Set<string>();
  for (const s of list) {
    const problem = checkScenario(s);
    if (problem) return problem;
    const id = (s as { id: string }).id;
    if (ids.has(id)) return "plan ids must be unique";
    ids.add(id);
  }
  return null;
}

const addDays = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

// Same day-of-month, clamped to the month's length (31 Jan + 1 month = 28/29 Feb).
function shiftMonths(date: string, months: number): string {
  const total = Number(date.slice(5, 7)) - 1 + months;
  const year = Number(date.slice(0, 4)) + Math.floor(total / 12);
  const month = total % 12;
  const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const day = Math.min(Number(date.slice(8, 10)), last);
  return `${year}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

// Instalment dates from the window start, strictly before its end: a 1-year monthly plan has 12 instalments.
function instalmentDates(startDate: string, endDate: string, frequency: SipFrequency): string[] {
  const dates: string[] = [];
  for (let k = 0; ; k++) {
    const d = frequency === "WEEKLY" ? addDays(startDate, 7 * k) : shiftMonths(startDate, (frequency === "QUARTERLY" ? 3 : 1) * k);
    if (d >= endDate) return dates;
    dates.push(d);
  }
}

// Whole years elapsed since the window start: a step-up applies at each anniversary.
function completedYears(startDate: string, date: string): number {
  let n = 0;
  while (shiftYears(startDate, n + 1) <= date) n++;
  return n;
}

// Replays one plan over the last `years` years of real NAVs. Null when the history does not cover the window.
export function simulateScenario(series: readonly NavPoint[], s: MutualFundScenario, years: number): ScenarioResult | null {
  const win = windowStart(series, years);
  if (!win) return null;
  const { startDate, startIdx } = win;
  const end = series[series.length - 1]!;
  const start = series[startIdx]!;

  // Dated purchases: each buys at the first NAV on or after its date.
  const dated: { date: string; amount: number }[] = [];
  if (s.type === "ONE_TIME") {
    dated.push({ date: startDate, amount: s.lumpsumAmount });
  } else {
    for (const date of instalmentDates(startDate, end.date, s.frequency)) {
      dated.push({ date, amount: s.sipAmount * (1 + s.annualStepUpPct / 100) ** completedYears(startDate, date) });
    }
    if (s.type === "SIP_WITH_TOPUP") {
      for (const t of s.topUps) {
        if (t.mode === "UPFRONT") dated.push({ date: startDate, amount: t.amount });
        if (t.mode === "ANNUAL") {
          for (let n = 1; shiftYears(startDate, n) < end.date; n++) dated.push({ date: shiftYears(startDate, n), amount: t.amount });
        }
        if (t.mode === "YEAR_N" && t.year !== undefined) {
          const date = shiftYears(startDate, t.year - 1);
          if (date < end.date) dated.push({ date, amount: t.amount });
        }
      }
    }
  }

  let units = 0;
  let invested = 0;
  const flows: CashFlow[] = [];
  const buy = (p: NavPoint, amount: number) => {
    units += amount / p.nav;
    invested += amount;
    flows.push({ date: p.date, amount: -amount });
  };
  for (const d of dated) buy(series[indexOnOrAfter(series, d.date)]!, d.amount);

  // Dip top-ups depend on the path: each buys when the NAV falls 5% from its highest since its last purchase.
  if (s.type === "SIP_WITH_TOPUP") {
    const dips = s.topUps.filter((t) => t.mode === "DIP_5PCT");
    const highs = dips.map(() => start.nav);
    for (let i = startIdx; i < series.length; i++) {
      const p = series[i]!;
      dips.forEach((t, k) => {
        if (p.nav > highs[k]!) highs[k] = p.nav;
        else if (p.nav <= highs[k]! * (1 - DIP_PERCENT / 100)) {
          buy(p, t.amount);
          highs[k] = p.nav;
        }
      });
    }
  }

  const finalValue = units * end.nav;
  const gain = finalValue - invested;
  flows.push({ date: end.date, amount: finalValue });
  return {
    startDate: start.date,
    endDate: end.date,
    invested,
    finalValue,
    gain,
    gainPct: gain / invested,
    xirr: xirr(flows),
    installmentsCount: flows.length - 1,
  };
}

// Every plan over every history horizon, from one NAV series: results[planId][years], null where history is short.
export function evaluateScenarios(
  series: readonly NavPoint[],
  plans: readonly MutualFundScenario[],
): Record<string, Record<string, ScenarioResult | null>> {
  return Object.fromEntries(plans.map((s) => [s.id, Object.fromEntries(HISTORY_YEARS.map((y) => [y, simulateScenario(series, s, y)]))]));
}

// Forward estimate: the plan replayed on a path that compounds at `cagr` for `years` years, ending on FUTURE_END.
export function projectScenario(s: MutualFundScenario, years: number, cagr: number): ScenarioResult | null {
  const start = shiftYears(FUTURE_END, -years);
  const path: NavPoint[] = [];
  for (let d = start; d <= FUTURE_END; d = addDays(d, 1)) path.push({ date: d, nav: (1 + cagr) ** yearsBetween(start, d) });
  return simulateScenario(path, s, years);
}

// Indian equity LTCG estimate for one exit at the horizon: 12.5% of the gain above the ₹1.25 lakh exemption.
export function afterLtcg(r: ScenarioResult): { ltcg: number; netValue: number; netGain: number } {
  const ltcg = LTCG_RATE * Math.max(0, r.gain - LTCG_EXEMPT);
  return { ltcg, netValue: r.finalValue - ltcg, netGain: r.gain - ltcg };
}
