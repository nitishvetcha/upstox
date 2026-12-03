export const dynamic = "force-dynamic";

import { requireOperator } from "@/lib/operatorSession";
import { listPaperOpportunities } from "@/lib/services/paperOpportunityStore";
import { buildStrategyReadiness, PAPER_READINESS_REQUIREMENTS } from "@/lib/services/strategyReadiness";
import { mcxContractHealth } from "@/lib/services/mcxContractHealth";
import { warmMcxContractCache } from "@/lib/services/mcxContractResolver";
import { getAccessToken } from "@/lib/services/upstoxAuth";
import { getPaperTradingEngine } from "@/lib/services/paperStore";
import { COLLECTOR_FILTER_VERSION, EXEC_V1_EFFECTIVE_FROM } from "@/lib/services/executionFilters";

// Read-only operator report. It cannot place orders or mark a strategy ready
// for real money; see `realMoneyEligible: false` on every returned strategy.
export async function GET(request: Request) {
  const refused = requireOperator(request);
  if (refused) return refused;
  const token = await getAccessToken().catch(() => null);
  if (token) {
    await warmMcxContractCache(token).catch(() => {});
  }
  // Evidence for the current collector filters starts at exec-v1. Earlier rows are counted separately, not mixed in.
  const cutoff = EXEC_V1_EFFECTIVE_FROM;
  const inWindow = (ts: string | null | undefined) => typeof ts === "string" && ts >= cutoff;
  const allTrades = getPaperTradingEngine().getTrades();
  const allOpportunities = listPaperOpportunities();
  return Response.json({
    generatedAt: new Date().toISOString(),
    requirements: PAPER_READINESS_REQUIREMENTS,
    strategies: buildStrategyReadiness(allOpportunities.filter((o) => inWindow(o.createdAt)), {
      // Every trade stays linkable: a window-filtered trade list would make an in-window opportunity read as unlinked.
      costedTrades: allTrades,
      requireCostedLedger: true,
    }),
    legacyPreExecV1: {
      effectiveFrom: cutoff,
      trades: allTrades.filter((t) => !inWindow(t.entryTimestamp)).length,
      opportunities: allOpportunities.filter((o) => !inWindow(o.createdAt)).length,
    },
    mcxContractHealth: mcxContractHealth(),
    collectorFilterVersion: COLLECTOR_FILTER_VERSION,
    disclaimer: "Readiness counts only closed, costed UPSTOX_LIVE ledger trades. Live-paper evidence is research only and does not authorize real-money trading.",
  });
}
