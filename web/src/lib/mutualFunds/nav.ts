// NAV history maths for one mutual fund. Pure: no I/O, and every date comes from the series itself.
// Rates are decimals (0.12 = 12%); the UI formats them as percentages. applicableNavDate maps a purchase time to its NAV date.
import { istMinutes, istToday, isTradingDay } from "../time.ts";

export interface NavPoint {
  date: string; // YYYY-MM-DD
  nav: number;
}

export interface RawNavRow {
  date: string; // as published by mfapi: DD-MM-YYYY
  nav: string;
}

const DAY_MS = 86_400_000;
const YEAR_DAYS = 365.25;

const dayMs = (date: string) => Date.parse(`${date}T00:00:00Z`);

export const yearsBetween = (from: string, to: string) => (dayMs(to) - dayMs(from)) / (YEAR_DAYS * DAY_MS);

// The calendar date `years` years away from `date`. 29 February in a non-leap year falls back to 28 February.
export function shiftYears(date: string, years: number): string {
  const d = new Date(dayMs(date));
  const month = d.getUTCMonth();
  d.setUTCFullYear(d.getUTCFullYear() + years);
  if (d.getUTCMonth() !== month) d.setUTCDate(0);
  return d.toISOString().slice(0, 10);
}

// Mutual fund purchases placed at or after 15:00 IST take the next NAV. Trading days come from time.ts: shortcut: AMFI
// business days can differ on special (Muhurat/Budget) sessions; align them when that calendar is available.
export const MF_CUTOFF_MIN = 15 * 60;
const nextDay = (ymd: string) => new Date(dayMs(ymd) + DAY_MS).toISOString().slice(0, 10);

// The date whose NAV a purchase at `now` receives: the same IST day before 15:00 on a trading day, else the next trading day.
export function applicableNavDate(now: Date): string {
  const today = istToday(now);
  let ymd = isTradingDay(today) && istMinutes(now).minutes < MF_CUTOFF_MIN ? today : nextDay(today);
  while (!isTradingDay(ymd)) ymd = nextDay(ymd);
  return ymd;
}

// Drops malformed or non-positive rows, sorts oldest first, and keeps one NAV per date.
export function parseNavRows(rows: readonly RawNavRow[]): NavPoint[] {
  const points: NavPoint[] = [];
  for (const row of rows) {
    const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(row.date);
    const nav = Number(row.nav);
    if (!m || !Number.isFinite(nav) || nav <= 0) continue;
    points.push({ date: `${m[3]}-${m[2]}-${m[1]}`, nav });
  }
  points.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return points.filter((p, i) => i === points.length - 1 || points[i + 1]!.date !== p.date);
}

// Last point dated on or before `date`, or -1 when the series starts after it.
export function indexOnOrBefore(series: readonly NavPoint[], date: string): number {
  let lo = 0;
  let hi = series.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (series[mid]!.date <= date) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found;
}

// First point dated on or after `date`, or -1 when the series ends before it.
export function indexOnOrAfter(series: readonly NavPoint[], date: string): number {
  let lo = 0;
  let hi = series.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (series[mid]!.date >= date) {
      found = mid;
      hi = mid - 1;
    } else lo = mid + 1;
  }
  return found;
}

export const cagrOf = (fromNav: number, toNav: number, years: number) => (toNav / fromNav) ** (1 / years) - 1;

// CAGR over the last `years` years. Null when the history does not reach back that far.
export function trailingCagr(series: readonly NavPoint[], years: number): number | null {
  if (series.length < 2) return null;
  const end = series[series.length - 1]!;
  const i = indexOnOrBefore(series, shiftYears(end.date, -years));
  if (i < 0) return null;
  const start = series[i]!;
  return cagrOf(start.nav, end.nav, yearsBetween(start.date, end.date));
}

export interface RollingStats {
  count: number;
  avg: number;
  min: number;
  max: number;
  median: number; // median CAGR across the windows
  positiveShare: number; // share of windows that ended with a positive CAGR
}

export interface RollingPoint {
  date: string; // end date of the window
  cagr: number;
}

// Every point that has a point `years` earlier gives one CAGR over that window, dated at its end.
export function rollingCagrPoints(series: readonly NavPoint[], years: number): RollingPoint[] {
  const out: RollingPoint[] = [];
  for (const p of series) {
    const i = indexOnOrBefore(series, shiftYears(p.date, -years));
    if (i < 0) continue;
    const s = series[i]!;
    out.push({ date: p.date, cagr: cagrOf(s.nav, p.nav, yearsBetween(s.date, p.date)) });
  }
  return out;
}

export function rollingWindowCagrs(series: readonly NavPoint[], years = 3): number[] {
  return rollingCagrPoints(series, years).map((p) => p.cagr);
}

// Share of 3-year windows whose CAGR beat `rate`. Null when no window exists yet.
export function rollingShareAbove(series: readonly NavPoint[], rate: number): number | null {
  const values = rollingWindowCagrs(series);
  return values.length ? values.filter((v) => v > rate).length / values.length : null;
}

const median = (sorted: readonly number[]) => (sorted.length % 2 ? sorted[sorted.length >> 1]! : (sorted[sorted.length / 2 - 1]! + sorted[sorted.length / 2]!) / 2);

// Share of this fund's `years`-rolling windows whose CAGR beat the median of the peers' CAGR over the same end date.
// Peers with no window on that date are skipped; a window with no peer on that date is not counted. Null when none is counted.
export function beatShareAgainst(own: readonly NavPoint[], peers: readonly (readonly NavPoint[])[], years: number): number | null {
  const peerMaps = peers.map((p) => new Map(rollingCagrPoints(p, years).map((r) => [r.date, r.cagr] as const)));
  let counted = 0;
  let beat = 0;
  for (const pt of rollingCagrPoints(own, years)) {
    const vals = peerMaps.flatMap((m) => (m.has(pt.date) ? [m.get(pt.date)!] : [])).sort((a, b) => a - b);
    if (vals.length === 0) continue;
    counted++;
    if (pt.cagr > median(vals)) beat++;
  }
  return counted ? beat / counted : null;
}

// Risk-free rate for Sortino. shortcut: fixed 6%, not the live G-sec yield; refresh when rates move.
export const RISK_FREE_RATE = 0.06;

// Annualised downside deviation of log returns: only the negative moves count, so a rising fund has none.
export function downsideDeviation(series: readonly NavPoint[]): number | null {
  if (series.length < 3) return null;
  const span = yearsBetween(series[0]!.date, series[series.length - 1]!.date);
  if (!(span > 0)) return null;
  const n = series.length - 1;
  let sumSq = 0;
  for (let i = 1; i < series.length; i++) {
    const r = Math.log(series[i]!.nav / series[i - 1]!.nav);
    if (r < 0) sumSq += r * r;
  }
  return Math.sqrt(sumSq / n) * Math.sqrt(n / span);
}

// Sortino over the trailing 3 years: (3-year CAGR - risk-free rate) / downside deviation. Null when there is no downside
// (the ratio is unbounded) or the history is shorter than three years.
export function sortinoRatio(series: readonly NavPoint[]): number | null {
  if (series.length < 2) return null;
  const end = series[series.length - 1]!;
  const i = indexOnOrBefore(series, shiftYears(end.date, -3));
  if (i < 0) return null;
  const dd = downsideDeviation(series.slice(i));
  const c = trailingCagr(series, 3);
  if (dd === null || dd === 0 || c === null) return null;
  return (c - RISK_FREE_RATE) / dd;
}

// What a purchase placed at `now` gets. `cutoffPassed` is true at or after 15:00 IST on a trading day; a non-trading day
// is its own status, because the NAV date then comes from the next trading day, not from today.
export interface NavCutoff {
  applicableDate: string;
  status: "BEFORE_CUTOFF" | "AT_OR_AFTER_CUTOFF" | "NON_TRADING_DAY";
}

export function navCutoffStatus(now: Date): NavCutoff {
  const today = istToday(now);
  const status = !isTradingDay(today)
    ? "NON_TRADING_DAY"
    : istMinutes(now).minutes < MF_CUTOFF_MIN
      ? "BEFORE_CUTOFF"
      : "AT_OR_AFTER_CUTOFF";
  return { applicableDate: applicableNavDate(now), status };
}

// One line for the user: which NAV a purchase placed now gets, and why. Used by the page and the Telegram text.
export function describeCutoff(c: NavCutoff): string {
  const when = c.status === "BEFORE_CUTOFF" ? "before the 15:00 IST cut-off" : c.status === "AT_OR_AFTER_CUTOFF" ? "after the 15:00 IST cut-off" : "market closed";
  return `A purchase placed now (${when}) takes the NAV dated ${c.applicableDate}`;
}

// Latest move against the previous NAV, in rupees and as a fraction. Null with fewer than two NAVs.
export function dayChange(series: readonly NavPoint[]): { abs: number; pct: number } | null {
  if (series.length < 2) return null;
  const prev = series[series.length - 2]!;
  const last = series[series.length - 1]!;
  return { abs: last.nav - prev.nav, pct: last.nav / prev.nav - 1 };
}

export interface YearReturn {
  year: number;
  ret: number | null; // calendar-year return as a fraction; null when the history does not cover the whole year
}

// The latest `count` calendar years, newest first. The newest is year-to-date: from the last NAV of the prior year.
export function calendarYearReturns(series: readonly NavPoint[], count: number): YearReturn[] {
  if (series.length === 0) return [];
  const latestYear = Number(series[series.length - 1]!.date.slice(0, 4));
  const out: YearReturn[] = [];
  for (let y = latestYear; y > latestYear - count; y--) {
    const endIdx = y === latestYear ? series.length - 1 : indexOnOrBefore(series, `${y}-12-31`);
    const startIdx = indexOnOrBefore(series, `${y - 1}-12-31`);
    const ok = startIdx >= 0 && endIdx > startIdx;
    out.push({ year: y, ret: ok ? series[endIdx]!.nav / series[startIdx]!.nav - 1 : null });
  }
  return out;
}

export function rollingThreeYear(series: readonly NavPoint[]): RollingStats | null {
  return rollingStats(series, 3);
}

// Distribution of the `years`-rolling CAGRs: average, median, min, max and the share of positive windows. Null with no window.
export function rollingStats(series: readonly NavPoint[], years: number): RollingStats | null {
  const values = rollingWindowCagrs(series, years);
  if (values.length === 0) return null;
  const sum = values.reduce((a, b) => a + b, 0);
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return {
    count: values.length,
    avg: sum / values.length,
    min: sorted[0]!,
    max: sorted[sorted.length - 1]!,
    median: sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2,
    positiveShare: values.filter((v) => v > 0).length / values.length,
  };
}

// Largest fall from a running peak, as a negative fraction (-0.25 = -25%). Null for an empty series.
export function maxDrawdown(series: readonly NavPoint[]): number | null {
  if (series.length === 0) return null;
  let peak = -Infinity;
  let worst = 0;
  for (const p of series) {
    peak = Math.max(peak, p.nav);
    worst = Math.min(worst, p.nav / peak - 1);
  }
  return worst;
}

// Annualised volatility of log returns. Annualised by observations per year, so gaps in the data do not inflate it.
export function annualisedVolatility(series: readonly NavPoint[]): number | null {
  if (series.length < 3) return null;
  const span = yearsBetween(series[0]!.date, series[series.length - 1]!.date);
  if (!(span > 0)) return null;
  const returns: number[] = [];
  for (let i = 1; i < series.length; i++) returns.push(Math.log(series[i]!.nav / series[i - 1]!.nav));
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const variance = returns.reduce((a, r) => a + (r - mean) ** 2, 0) / (returns.length - 1);
  return Math.sqrt(variance) * Math.sqrt(returns.length / span);
}
