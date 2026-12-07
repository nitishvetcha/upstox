// Per-fund research figures and the Consistency Score (0-100). Pure.
import { annualisedVolatility, maxDrawdown, rollingThreeYear, trailingCagr, yearsBetween, type NavPoint, type RollingStats } from "./nav.ts";
import { classifyPlan, type MfPlan } from "./schemes.ts";

export const RISK_FREE_RATE = 0.06; // assumed, for the risk-adjusted part of the score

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

export interface FundAnalytics {
  schemeCode: number;
  schemeName: string;
  category: string | null;
  plan: MfPlan;
  latestNav: number | null;
  latestNavDate: string | null;
  historyYears: number;
  cagr1y: number | null;
  cagr3y: number | null;
  cagr5y: number | null;
  cagr10y: number | null;
  rolling3y: RollingStats | null;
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
    historyYears: series.length > 1 ? yearsBetween(series[0]!.date, last!.date) : 0,
    cagr1y: trailingCagr(series, 1),
    cagr3y,
    cagr5y: trailingCagr(series, 5),
    cagr10y: trailingCagr(series, 10),
    rolling3y: rolling,
    maxDrawdown: mdd,
    volatility: vol,
    consistencyScore: score,
    consistencyParts: parts,
  };
}

// The fund with the highest Consistency Score. Null unless at least two funds have a score to compare.
export function bestRiskAdjusted(funds: readonly FundAnalytics[]): number | null {
  const scored = funds.filter((f) => f.consistencyScore !== null);
  if (scored.length < 2) return null;
  let best = scored[0]!;
  for (const f of scored) if (f.consistencyScore! > best.consistencyScore!) best = f;
  return best.schemeCode;
}
