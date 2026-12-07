// Per-fund research figures, gross growth and the Consistency Score (0-100). Pure.
import { calendarYearReturns, dayChange, annualisedVolatility, maxDrawdown, rollingShareAbove, rollingThreeYear, trailingCagr, yearsBetween, type NavPoint, type RollingStats, type YearReturn } from "./nav.ts";
import { classifyPlan, type MfPlan } from "./schemes.ts";
import { simulatePlan } from "./simulate.ts";

export const RISK_FREE_RATE = 0.06; // assumed, for the risk-adjusted part of the score
export const LUMPSUM_AMOUNT = 100_000; // gross growth is shown for ₹1,00,000 one-time ...
export const SIP_AMOUNT = 10_000; // ... and for ₹10,000 a month
export const GROSS_YEARS = [1, 3, 5, 10] as const;

export interface SchemeMeta {
  scheme_code: number;
  scheme_name: string;
  scheme_category: string | null;
}

export interface ConsistencyParts {
  rollingPositiveShare: number; // share of 3-year windows with a positive CAGR
  riskAdjusted: number; // (3Y CAGR - risk-free) / volatility, clamped to 0-1
  drawdownResilience: number; // 1 at no drawdown, 0 at a 50% fall or worse
}

export interface GrossHorizon {
  years: (typeof GROSS_YEARS)[number];
  lumpsum: { invested: number; value: number; gainPct: number } | null;
  sip: { invested: number; value: number; xirr: number | null } | null;
}

export interface FundAnalytics {
  schemeCode: number;
  schemeName: string;
  category: string | null;
  plan: MfPlan;
  latestNav: number | null;
  latestNavDate: string | null;
  navChange: { abs: number; pct: number } | null;
  historyYears: number;
  cagr1y: number | null;
  cagr3y: number | null;
  cagr5y: number | null;
  cagr10y: number | null;
  annualReturns: YearReturn[];
  gross: GrossHorizon[];
  rolling3y: RollingStats | null;
  rollingAboveRiskFreeShare: number | null;
  maxDrawdown: number | null;
  volatility: number | null;
  consistencyScore: number | null;
  consistencyParts: ConsistencyParts | null;
}

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));

// Equal thirds: how often 3-year returns were positive, risk-adjusted return, and how little the fund fell.
export function consistency(
  rolling: RollingStats | null,
  cagr3y: number | null,
  vol: number | null,
  mdd: number | null,
): { score: number | null; parts: ConsistencyParts | null } {
  if (!rolling || cagr3y === null || vol === null || !(vol > 0) || mdd === null) return { score: null, parts: null };
  const parts: ConsistencyParts = {
    rollingPositiveShare: rolling.positiveShare,
    riskAdjusted: clamp01((cagr3y - RISK_FREE_RATE) / vol),
    drawdownResilience: clamp01(1 - Math.abs(mdd) / 0.5),
  };
  const mean = (parts.rollingPositiveShare + parts.riskAdjusted + parts.drawdownResilience) / 3;
  return { score: Math.round(mean * 100), parts };
}

// Gross growth: what ₹1,00,000 one-time and ₹10,000 a month grew to over each horizon, before tax. Null where history is short.
function grossHorizons(series: readonly NavPoint[]): GrossHorizon[] {
  const topUp = { mode: "NONE" as const, amount: 0, dipPercent: 5 };
  return GROSS_YEARS.map((years) => {
    const lump = simulatePlan(series, { years, monthlyAmount: 0, sipDay: 1, topUp: { mode: "UPFRONT", amount: LUMPSUM_AMOUNT, dipPercent: 5 } });
    const sip = simulatePlan(series, { years, monthlyAmount: SIP_AMOUNT, sipDay: 1, topUp });
    return {
      years,
      lumpsum: lump && { invested: lump.invested, value: lump.finalValue, gainPct: lump.finalValue / lump.invested - 1 },
      sip: sip && { invested: sip.invested, value: sip.finalValue, xirr: sip.xirr },
    };
  });
}

export function analyseFund(meta: SchemeMeta, series: readonly NavPoint[]): FundAnalytics {
  const last = series[series.length - 1];
  const rolling = rollingThreeYear(series);
  const cagr3y = trailingCagr(series, 3);
  const vol = annualisedVolatility(series);
  const mdd = maxDrawdown(series);
  const { score, parts } = consistency(rolling, cagr3y, vol, mdd);
  return {
    schemeCode: meta.scheme_code,
    schemeName: meta.scheme_name,
    category: meta.scheme_category,
    plan: classifyPlan(meta.scheme_name),
    latestNav: last?.nav ?? null,
    latestNavDate: last?.date ?? null,
    navChange: dayChange(series),
    historyYears: series.length > 1 ? yearsBetween(series[0]!.date, last!.date) : 0,
    cagr1y: trailingCagr(series, 1),
    cagr3y,
    cagr5y: trailingCagr(series, 5),
    cagr10y: trailingCagr(series, 10),
    annualReturns: calendarYearReturns(series, 6),
    gross: grossHorizons(series),
    rolling3y: rolling,
    rollingAboveRiskFreeShare: rollingShareAbove(series, RISK_FREE_RATE),
    maxDrawdown: mdd,
    volatility: vol,
    consistencyScore: score,
    consistencyParts: parts,
  };
}

const p1 = (x: number) => `${(x * 100).toFixed(1)}%`;

// Up to three data-backed reasons. `peers` lets the drawdown reason say "shallowest in category" when it holds.
export function explainFund(f: FundAnalytics, peers: readonly FundAnalytics[] = []): string[] {
  const out: string[] = [];
  if (f.rollingAboveRiskFreeShare !== null) out.push(`Beat ${p1(RISK_FREE_RATE)} in ${Math.round(f.rollingAboveRiskFreeShare * 100)}% of 3-year rolling windows`);
  if (f.cagr3y !== null && f.volatility !== null) out.push(`3-year CAGR ${p1(f.cagr3y)} on ${p1(f.volatility)} annual volatility`);
  if (f.maxDrawdown !== null) {
    const sameCategory = peers.filter((p) => p.category === f.category && p.maxDrawdown !== null);
    const shallowest = sameCategory.length >= 2 && sameCategory.every((p) => p.schemeCode === f.schemeCode || Math.abs(p.maxDrawdown!) >= Math.abs(f.maxDrawdown!));
    out.push(shallowest ? `Shallowest drawdown in its category (${p1(f.maxDrawdown)})` : `Largest fall from a peak: ${p1(f.maxDrawdown)}`);
  }
  return out.slice(0, 3);
}

// The fund with the highest Consistency Score. Null unless at least two funds have a score to compare.
export function bestRiskAdjusted(funds: readonly FundAnalytics[]): number | null {
  const scored = funds.filter((f) => f.consistencyScore !== null);
  if (scored.length < 2) return null;
  let best = scored[0]!;
  for (const f of scored) if (f.consistencyScore! > best.consistencyScore!) best = f;
  return best.schemeCode;
}
