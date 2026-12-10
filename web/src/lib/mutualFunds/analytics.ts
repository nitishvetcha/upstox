// Per-fund research figures, gross growth and the 0-100 Consistency Score. Pure.
import { calendarYearReturns, dayChange, annualisedVolatility, downsideDeviation, maxDrawdown, rollingShareAbove, rollingStats, rollingThreeYear, sortinoRatio, trailingCagr, yearsBetween, type NavPoint, type RollingStats, type YearReturn } from "./nav.ts";
import { classifyPlan, type MfPlan } from "./schemes.ts";
import { simulatePlan } from "./simulate.ts";
import { holdingsOverlapPct, OVERLAP_FLAG_PCT, type Holding } from "./holdings.ts";

// Score benchmarks. Equity compounding is judged against an equity hurdle, not a debt rate, so a hybrid fund is not
// rewarded for low volatility alone.
export const EQUITY_HURDLE = 0.12; // return benchmark for the return-and-alpha part
export const ROLLING_BEAT_HURDLE = 0.1; // a 3-year window counts as a beat when its CAGR is above this
export const ALPHA_BAND = 0.06; // return part scores 0 at hurdle minus 6 points, full at hurdle plus 6 points
export const SCORE_WEIGHTS = { returnAlpha: 50, rollingBeat: 30, drawdown: 20 } as const;
export const LUMPSUM_AMOUNT = 100_000; // gross growth is shown for ₹1,00,000 one-time ...
export const SIP_AMOUNT = 10_000; // ... and for ₹10,000 a month
export const GROSS_YEARS = [1, 3, 5, 10] as const;

export interface SchemeMeta {
  scheme_code: number;
  scheme_name: string;
  scheme_category: string | null;
}

// Each part is 0-1. The score is the weighted sum of the three parts.
export interface ConsistencyParts {
  returnAlpha: number; // 3Y and 5Y CAGR and the 3Y rolling median, each against the equity hurdle
  rollingBeatShare: number; // share of 3-year rolling windows whose CAGR beat ROLLING_BEAT_HURDLE
  drawdownResilience: number; // shallowest fall in the category scores 1, deepest scores 0
}

export interface GrossHorizon {
  years: (typeof GROSS_YEARS)[number];
  lumpsum: { invested: number; value: number; gainPct: number } | null;
  sip: { invested: number; value: number; xirr: number | null } | null;
}

// Share of a fund's rolling windows whose CAGR beat the median of its category peers over the same end dates.
// Null for a window length when no peer has a window there (a fund alone in its category has no comparison).
export interface CategoryBeat {
  threeYear: number | null;
  fiveYear: number | null;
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
  rolling5y: RollingStats | null;
  rollingBeatShare: number | null;
  categoryBeat: CategoryBeat | null; // filled in by the watchlist loader, which has the peers' NAVs
  maxDrawdown: number | null;
  volatility: number | null;
  downsideDeviation: number | null; // annualised, over the whole history: only falling moves count
  sortino: number | null; // trailing 3 years: (CAGR - risk-free rate) / downside deviation
  consistencyScore: number | null;
  consistencyParts: ConsistencyParts | null;
}

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));

// Return and alpha: each available CAGR scored against the hurdle, then averaged. Null with no CAGR at all.
export function returnAlphaPart(values: readonly (number | null)[]): number | null {
  const present = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  if (present.length === 0) return null;
  const parts = present.map((v) => clamp01((v - EQUITY_HURDLE + ALPHA_BAND) / (2 * ALPHA_BAND)));
  return parts.reduce((a, b) => a + b, 0) / parts.length;
}

// Drawdown with no category to compare against: 1 at no fall, 0 at a 50% fall or worse.
export const absoluteResilience = (mdd: number) => clamp01(1 - Math.abs(mdd) / 0.5);

// Drawdown against the category: 1 for the shallowest fall among the category's funds, 0 for the deepest.
// Null when the fund has fewer than two comparable funds in its category, so the caller falls back to the absolute scale.
export function relativeResilience(
  f: { schemeCode: number; category: string | null; maxDrawdown: number | null },
  peers: readonly { schemeCode: number; category: string | null; maxDrawdown: number | null }[],
): number | null {
  if (f.maxDrawdown === null) return null;
  const same = peers.filter((p) => p.category === f.category && p.maxDrawdown !== null);
  if (!same.some((p) => p.schemeCode === f.schemeCode)) same.push(f);
  if (same.length < 2) return null;
  const falls = same.map((p) => Math.abs(p.maxDrawdown!));
  const worst = Math.max(...falls);
  const best = Math.min(...falls);
  if (worst - best < 1e-9) return 1;
  return clamp01((worst - Math.abs(f.maxDrawdown)) / (worst - best));
}

export function consistency(c: {
  cagr3y: number | null;
  cagr5y: number | null;
  rollingMedian: number | null;
  rollingBeatShare: number | null;
  drawdownResilience: number | null;
}): { score: number | null; parts: ConsistencyParts | null } {
  if (c.cagr3y === null || c.rollingBeatShare === null || c.drawdownResilience === null) return { score: null, parts: null };
  const returnAlpha = returnAlphaPart([c.cagr3y, c.cagr5y, c.rollingMedian]);
  if (returnAlpha === null) return { score: null, parts: null };
  const parts: ConsistencyParts = { returnAlpha, rollingBeatShare: c.rollingBeatShare, drawdownResilience: c.drawdownResilience };
  const score = Math.round(
    SCORE_WEIGHTS.returnAlpha * parts.returnAlpha + SCORE_WEIGHTS.rollingBeat * parts.rollingBeatShare + SCORE_WEIGHTS.drawdown * parts.drawdownResilience,
  );
  return { score, parts };
}

// Recomputes the score with a given drawdown resilience; null means the absolute scale.
export function withDrawdownResilience(f: FundAnalytics, resilience: number | null): FundAnalytics {
  const drawdownResilience = resilience ?? (f.maxDrawdown === null ? null : absoluteResilience(f.maxDrawdown));
  const { score, parts } = consistency({
    cagr3y: f.cagr3y,
    cagr5y: f.cagr5y,
    rollingMedian: f.rolling3y?.median ?? null,
    rollingBeatShare: f.rollingBeatShare,
    drawdownResilience,
  });
  return { ...f, consistencyScore: score, consistencyParts: parts };
}

// Scores every fund against its own category's drawdowns. Use on a full peer set (the watchlist), not on one fund.
export function withCategoryScores(funds: readonly FundAnalytics[]): FundAnalytics[] {
  return funds.map((f) => withDrawdownResilience(f, relativeResilience(f, funds)));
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
  const base: FundAnalytics = {
    schemeCode: meta.scheme_code,
    schemeName: meta.scheme_name,
    category: meta.scheme_category,
    plan: classifyPlan(meta.scheme_name),
    latestNav: last?.nav ?? null,
    latestNavDate: last?.date ?? null,
    navChange: dayChange(series),
    historyYears: series.length > 1 ? yearsBetween(series[0]!.date, last!.date) : 0,
    cagr1y: trailingCagr(series, 1),
    cagr3y: trailingCagr(series, 3),
    cagr5y: trailingCagr(series, 5),
    cagr10y: trailingCagr(series, 10),
    annualReturns: calendarYearReturns(series, 6),
    gross: grossHorizons(series),
    rolling3y: rollingThreeYear(series),
    rolling5y: rollingStats(series, 5),
    rollingBeatShare: rollingShareAbove(series, ROLLING_BEAT_HURDLE),
    categoryBeat: null,
    maxDrawdown: maxDrawdown(series),
    volatility: annualisedVolatility(series),
    downsideDeviation: downsideDeviation(series),
    sortino: sortinoRatio(series),
    consistencyScore: null,
    consistencyParts: null,
  };
  return withDrawdownResilience(base, null);
}

const p1 = (x: number) => `${(x * 100).toFixed(1)}%`;

// Up to three reasons, each quoting the exact metric the score uses. `peers` lets the drawdown reason say "shallowest in category".
export function explainFund(f: FundAnalytics, peers: readonly FundAnalytics[] = []): string[] {
  const out: string[] = [];
  if (f.cagr3y !== null) {
    out.push(`3-year CAGR ${p1(f.cagr3y)} against the ${p1(EQUITY_HURDLE)} equity hurdle${f.cagr5y !== null ? `; 5-year ${p1(f.cagr5y)}` : ""}`);
  }
  if (f.rollingBeatShare !== null) out.push(`Beat ${p1(ROLLING_BEAT_HURDLE)} CAGR in ${Math.round(f.rollingBeatShare * 100)}% of 3-year rolling windows`);
  if (f.maxDrawdown !== null) {
    const shallowest = relativeResilience(f, peers) === 1;
    out.push(shallowest ? `Shallowest fall in its category: ${p1(f.maxDrawdown)}` : `Largest fall from a peak: ${p1(f.maxDrawdown)}`);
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

// ── Holdings overlap ──────────────────────────────────────────────────────────

export const HOLDINGS_UNAVAILABLE = "Holdings data unavailable" as const;

export interface Holdable {
  schemeCode: number;
  schemeName: string;
  holdings: readonly Holding[] | null;
}

export type OverlapResult =
  | { status: "AVAILABLE"; overlapPct: number; flagged: boolean }
  | { status: "UNAVAILABLE"; reason: typeof HOLDINGS_UNAVAILABLE };

export interface PeerOverlap {
  schemeCode: number;
  schemeName: string;
  result: OverlapResult;
}

// Stock overlap for two funds. Either side without holdings is unavailable, never 0%. Flagged when above OVERLAP_FLAG_PCT.
export function pairOverlap(a: Holdable, b: Holdable): OverlapResult {
  const pct = holdingsOverlapPct(a.holdings, b.holdings);
  if (pct === null) return { status: "UNAVAILABLE", reason: HOLDINGS_UNAVAILABLE };
  return { status: "AVAILABLE", overlapPct: pct, flagged: pct > OVERLAP_FLAG_PCT };
}

// The target's overlap with every other fund in the pool. The target itself is skipped. A target without holdings gives
// unavailable against every peer.
export function holdingsOverlap(target: Holdable, peers: readonly Holdable[]): PeerOverlap[] {
  return peers
    .filter((p) => p.schemeCode !== target.schemeCode)
    .map((p) => ({ schemeCode: p.schemeCode, schemeName: p.schemeName, result: pairOverlap(target, p) }));
}
