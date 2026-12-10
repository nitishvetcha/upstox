// Loads NAV history through the bounded in-memory cache and turns it into the figures the page and the monthly picks use.
// The raw series stays here; only derived figures leave this module.
import { analyseFund, explainFund, holdingsOverlap, relativeResilience, withCategoryScores, withDrawdownResilience, type CategoryBeat, type FundAnalytics, type Holdable, type PeerOverlap } from "./analytics.ts";
import { findBetterAlternative, type BetterAlternative, type Candidate } from "./alternatives.ts";
import { beatShareAgainst, type NavPoint } from "./nav.ts";
import { selectMonthlyTopMutualFund } from "./monthlyPick.ts";
import { mfClient } from "./mfapi.ts";
import type { Holding } from "./holdings.ts";
import type { ExpenseRatio } from "./expenseDrag.ts";
import { loadDisclosures, type SchemeDisclosure } from "./holdingsFeed.ts";
import { MF_WATCHLIST } from "./schemes.ts";

export interface FundReport extends FundAnalytics {
  reasons: string[];
  betterAlternative: BetterAlternative | null;
  // From the disclosure cache. Null shows "unavailable", never 0%.
  holdings: Holding[] | null;
  expenseRatio: ExpenseRatio | null;
  // Overlap with each watchlist fund that has holdings. Empty when this fund has none.
  overlap: PeerOverlap[];
}

// How often each window beats the median of the other watchlist funds in the same category, on the same end dates.
function categoryBeatOf(code: number, category: string | null, series: readonly NavPoint[], pool: readonly Candidate[]): CategoryBeat {
  const peers = pool.filter((c) => c.fund.schemeCode !== code && c.fund.category === category).map((c) => c.series);
  return { threeYear: beatShareAgainst(series, peers, 3), fiveYear: beatShareAgainst(series, peers, 5) };
}

// The curated watchlist, scored against each fund's own category. A fund that fails to load is left out rather than
// failing the whole page.
export async function loadWatchlist(): Promise<Candidate[]> {
  const settled = await Promise.allSettled(
    MF_WATCHLIST.map(async (w) => {
      const h = await mfClient.history(w.code);
      return { fund: analyseFund(h.meta, h.series), series: h.series };
    }),
  );
  const loaded = settled.flatMap((s) => (s.status === "fulfilled" ? [s.value] : []));
  const scored = withCategoryScores(loaded.map((c) => c.fund));
  return loaded.map((c, i) => ({
    fund: { ...scored[i]!, categoryBeat: categoryBeatOf(c.fund.schemeCode, c.fund.category, c.series, loaded) },
    series: c.series,
  }));
}

// Disclosure-backed fields for one fund, plus its overlap with the pool. Pool funds without a disclosure stay unavailable.
function disclosureFields(f: FundAnalytics, pool: readonly FundAnalytics[], disclosures: Map<number, SchemeDisclosure>) {
  // A TER-only scheme has an empty holdings list, which must read as unavailable, not as a portfolio with no stocks.
  const held = (code: number): Holding[] | null => {
    const h = disclosures.get(code)?.holdings;
    return h && h.length > 0 ? h : null;
  };
  const own = held(f.schemeCode);
  const target: Holdable = { schemeCode: f.schemeCode, schemeName: f.schemeName, holdings: own };
  const peers: Holdable[] = pool.map((p) => ({ schemeCode: p.schemeCode, schemeName: p.schemeName, holdings: held(p.schemeCode) }));
  return { holdings: own, expenseRatio: disclosures.get(f.schemeCode)?.expenseRatio ?? null, overlap: holdingsOverlap(target, peers) };
}

// Full figures for each requested scheme code, scored against the watchlist peers in its category, with its reasons and,
// where one exists, a better Direct-Growth alternative.
export async function fundReports(codes: readonly number[]): Promise<FundReport[]> {
  const pool = await loadWatchlist();
  const peers = pool.map((c) => c.fund);
  const disclosures = loadDisclosures();
  const targets = await Promise.all(
    codes.map(async (code) => {
      const h = await mfClient.history(code);
      return { fund: analyseFund(h.meta, h.series), series: h.series };
    }),
  );
  return targets.map((t) => {
    const scored = withDrawdownResilience(t.fund, relativeResilience(t.fund, peers));
    const fund = { ...scored, categoryBeat: categoryBeatOf(scored.schemeCode, scored.category, t.series, pool) };
    return {
      ...fund,
      reasons: explainFund(fund, peers),
      betterAlternative: findBetterAlternative(fund, t.series, pool),
      ...disclosureFields(fund, peers, disclosures),
    };
  });
}

export interface MonthlySpotlight {
  equity: FundReport | null; // #1 Equity Wealth Pick
  conservative: FundReport | null; // #1 Conservative / Lumpsum Parking Pick
}

// The two monthly picks, as the page shows them. No alternative: the spotlight is about the pick itself.
export async function monthlySpotlight(): Promise<MonthlySpotlight> {
  const funds = (await loadWatchlist()).map((c) => c.fund);
  const picks = selectMonthlyTopMutualFund(funds);
  const disclosures = loadDisclosures();
  const report = (f: FundAnalytics | null): FundReport | null =>
    f ? { ...f, reasons: explainFund(f, funds), betterAlternative: null, ...disclosureFields(f, funds, disclosures) } : null;
  return { equity: report(picks.equity), conservative: report(picks.conservative) };
}
