// Reads the existing paper stores (read-only), the same calls the readiness route makes, then builds the overview summary.
import { listPaperOpportunities } from "../services/paperOpportunityStore.ts";
import { currentPaperReadiness, PAPER_READINESS_REQUIREMENTS } from "../services/strategyReadiness.ts";
import { getPaperTradingEngine } from "../services/paperStore.ts";
import { execV1Records } from "../lab/comparison.ts";
import { buildOverviewSummary, readinessMetrics, type OverviewSummary } from "./summary.ts";

export function loadOverviewSummary(now = new Date()): OverviewSummary {
  const exec = execV1Records(listPaperOpportunities(), getPaperTradingEngine().getTrades());
  const { strategies } = currentPaperReadiness(exec.opportunities, exec.trades);
  // The 250-trade bar applies to the strategy with the most completed trades.
  const primary = [...strategies].sort((a, b) => b.completedTrades - a.completedTrades)[0];
  const readiness = primary
    ? {
        completedTrades: primary.completedTrades,
        metrics: readinessMetrics(
          { completedTrades: primary.completedTrades, profitFactor: primary.profitFactor, maxDrawdownR: primary.maxDrawdownR, netR: primary.netR, distinctRegimes: primary.distinctRegimes.length },
          PAPER_READINESS_REQUIREMENTS,
        ),
      }
    : null;
  const openPositions = getPaperTradingEngine().getTrades().filter((t) => t.status === "OPEN").length;
  return buildOverviewSummary({ now, openPositions, readiness });
}
