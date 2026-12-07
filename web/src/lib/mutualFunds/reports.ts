// Loads NAV history through the bounded in-memory cache and turns it into the figures the page and the monthly pick use.
// The raw series stays here; only derived figures leave this module.
import { analyseFund, explainFund, type FundAnalytics } from "./analytics.ts";
import { findBetterAlternative, type BetterAlternative, type Candidate } from "./alternatives.ts";
import { mfClient } from "./mfapi.ts";
import { MF_WATCHLIST } from "./schemes.ts";

export interface FundReport extends FundAnalytics {
  reasons: string[];
  betterAlternative: BetterAlternative | null;
}

// The curated watchlist. A fund that fails to load is left out rather than failing the whole page.
export async function loadWatchlist(): Promise<Candidate[]> {
  const settled = await Promise.allSettled(
    MF_WATCHLIST.map(async (w) => {
      const h = await mfClient.history(w.code);
      return { fund: analyseFund(h.meta, h.series), series: h.series };
    }),
  );
  return settled.flatMap((s) => (s.status === "fulfilled" ? [s.value] : []));
}

// Full figures for each requested scheme code, with its reasons and, where one exists, a better Direct-Growth alternative.
export async function fundReports(codes: readonly number[]): Promise<FundReport[]> {
  const pool = await loadWatchlist();
  const peers = pool.map((c) => c.fund);
  const targets = await Promise.all(
    codes.map(async (code) => {
      const h = await mfClient.history(code);
      return { fund: analyseFund(h.meta, h.series), series: h.series };
    }),
  );
  return targets.map((t) => ({
    ...t.fund,
    reasons: explainFund(t.fund, peers),
    betterAlternative: findBetterAlternative(t.fund, t.series, pool),
  }));
}
