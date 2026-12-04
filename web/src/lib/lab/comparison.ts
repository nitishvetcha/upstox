// Strategy Lab comparison: one row per lab profile, built with the same costed-ledger rules as exec-v1 readiness.
// Lab rows never feed exec-v1 metrics; the readiness route passes exec-v1 records to currentPaperReadiness and lab
// records only here.
import type { PaperOpportunity } from "../services/paperOpportunityStore.ts";
import type { PaperTrade } from "../paperTypes.ts";
import { classifyPopulation } from "../services/readinessPopulation.ts";
import { LAB_PROFILES, profileOf, type LabProfile, type StrategyProfile } from "./profiles.ts";

// The exec-v1 population: every record without a lab profile. Every exec-v1 readiness caller uses this filter.
export function execV1Records(opportunities: PaperOpportunity[], trades: PaperTrade[]): { opportunities: PaperOpportunity[]; trades: PaperTrade[] } {
  const isExec = (record: { strategyProfile?: StrategyProfile | null }) => profileOf(record) === "exec-v1";
  return { opportunities: opportunities.filter(isExec), trades: trades.filter(isExec) };
}

export interface LabComparisonRow {
  profile: LabProfile;
  costedTrades: number;
  netR: number;
  winRate: number | null;
  profitFactor: number | null;
  excluded: Record<string, number>;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

export function labComparison(opportunities: PaperOpportunity[], trades: PaperTrade[]): LabComparisonRow[] {
  return LAB_PROFILES.map((profile) => {
    const records = classifyPopulation({
      opportunities: opportunities.filter((o) => profileOf(o) === profile),
      trades: trades.filter((t) => profileOf(t) === profile),
    });
    const realized = records.flatMap((r) => (r.outcome.kind === "COSTED" ? [r.outcome.realizedR] : []));
    const excluded: Record<string, number> = {};
    for (const r of records) if (r.outcome.kind === "EXCLUDED") excluded[r.outcome.reason] = (excluded[r.outcome.reason] ?? 0) + 1;
    const grossWin = realized.filter((r) => r > 0).reduce((sum, r) => sum + r, 0);
    const grossLoss = Math.abs(realized.filter((r) => r < 0).reduce((sum, r) => sum + r, 0));
    return {
      profile,
      costedTrades: realized.length,
      netR: round2(realized.reduce((sum, r) => sum + r, 0)),
      winRate: realized.length ? round2(realized.filter((r) => r > 0).length / realized.length) : null,
      profitFactor: grossLoss > 0 ? round2(grossWin / grossLoss) : null,
      excluded,
    };
  });
}
