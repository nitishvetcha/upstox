// Search ranking and "Better Alternative" suggestions. Pure: the caller supplies the candidate funds and their NAVs.
import type { NavPoint } from "./nav.ts";
import { SIP_AMOUNT, type FundAnalytics } from "./analytics.ts";
import { classifyPlan, type MfPlan } from "./schemes.ts";
import { simulatePlan } from "./simulate.ts";

export type OptionKind = "GROWTH" | "IDCW";

// IDCW (income distribution and capital withdrawal) plans pay out; Growth plans reinvest. Read from the scheme name.
export function optionOf(schemeName: string): OptionKind {
  return /\bIDCW\b|\bdividend\b/i.test(schemeName) ? "IDCW" : "GROWTH";
}

// The Direct twin of a Regular scheme's name, for the switch check: same fund, lower expense ratio. Null when not a Regular plan.
export function directSwitchName(schemeName: string): string | null {
  if (classifyPlan(schemeName) !== "REGULAR") return null;
  return schemeName.replace(/\bRegular\b/i, "Direct");
}

export interface SearchResult {
  schemeCode: number;
  schemeName: string;
  plan: MfPlan;
  option: OptionKind;
}

// Direct-Growth first, then Direct-IDCW, then Growth plans of other kinds, then the rest. Stable within a rank.
export function rankSearchHits(hits: readonly { schemeCode: number; schemeName: string }[]): SearchResult[] {
  const rank = (r: SearchResult) => (r.plan === "DIRECT" ? 0 : 2) + (r.option === "GROWTH" ? 0 : 1);
  return hits
    .map((h) => ({ schemeCode: h.schemeCode, schemeName: h.schemeName, plan: classifyPlan(h.schemeName), option: optionOf(h.schemeName) }))
    .sort((a, b) => rank(a) - rank(b));
}

export interface BetterAlternative {
  schemeCode: number;
  schemeName: string;
  scoreDelta: number; // points above this fund's Consistency Score
  extraSipValue5y: number | null; // extra gross value of ₹10,000/month over 5 years, in rupees; null if the window is not covered
}

export interface Candidate {
  fund: FundAnalytics;
  series: readonly NavPoint[];
}

// The highest-scoring Direct-Growth fund in the same category, when it beats this fund's score. Null otherwise.
export function findBetterAlternative(
  fund: FundAnalytics,
  fundSeries: readonly NavPoint[],
  candidates: readonly Candidate[],
): BetterAlternative | null {
  if (fund.consistencyScore === null) return null;
  const pool = candidates.filter(
    (c) =>
      c.fund.schemeCode !== fund.schemeCode &&
      c.fund.plan === "DIRECT" &&
      optionOf(c.fund.schemeName) === "GROWTH" &&
      c.fund.category === fund.category &&
      c.fund.consistencyScore !== null,
  );
  let best: Candidate | null = null;
  for (const c of pool) if (!best || c.fund.consistencyScore! > best.fund.consistencyScore!) best = c;
  if (!best || best.fund.consistencyScore! <= fund.consistencyScore) return null;

  const sipOptions = { years: 5, monthlyAmount: SIP_AMOUNT, sipDay: 1, topUp: { mode: "NONE" as const, amount: 0, dipPercent: 5 } };
  const mine = simulatePlan(fundSeries, sipOptions);
  const theirs = simulatePlan(best.series, sipOptions);
  return {
    schemeCode: best.fund.schemeCode,
    schemeName: best.fund.schemeName,
    scoreDelta: best.fund.consistencyScore! - fund.consistencyScore,
    extraSipValue5y: mine && theirs ? Math.round(theirs.finalValue - mine.finalValue) : null,
  };
}
