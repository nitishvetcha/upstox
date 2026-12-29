export const dynamic = "force-dynamic";

import { requireOperator } from "@/lib/operatorSession";
import { listPaperOpportunities } from "@/lib/services/paperOpportunityStore";
import { currentPaperReadiness, PAPER_READINESS_REQUIREMENTS } from "@/lib/services/strategyReadiness";
import { mcxContractHealth } from "@/lib/services/mcxContractHealth";
import { boundedAwait } from "@/lib/boundedAwait";
import { warmMcxContractCache } from "@/lib/services/mcxContractResolver";
import { getAccessToken } from "@/lib/services/upstoxAuth";
import { getPaperTradingEngine } from "@/lib/services/paperStore";
import { COLLECTOR_FILTER_VERSION } from "@/lib/services/executionFilters";
import { execV1Records, labComparison, lossClusters } from "@/lib/lab/comparison";
import { runnerScorecard } from "@/lib/lab/runnerScorecard";
import { allNews } from "@/lib/services/newsApi";
import { execGateStatus } from "@/lib/services/execGate";
import { supabaseEnabled, supabasePersistenceIssue } from "@/lib/services/supabasePersistence";
import { paperPersistenceBlockedReason } from "@/lib/services/paperValidationPersistence";
import { circuitBreaker } from "@/lib/services/portfolioCircuitBreaker";
import { buildPaperLedgerReport } from "@/lib/paperReport";
import { execV1ScanOn } from "@/lib/lab/scanStatus";
import { istDay } from "@/lib/paperMath";
import { ivHistoryDir, ivpTelemetry } from "@/lib/options/ivHistory";
import { resolveExecutionMode } from "@/lib/execution/executionMode";
import { evaluateEntryGuard } from "@/lib/execution/executionGuard";
import { guardStateFrom } from "@/lib/execution/guardState";
import { executionTelemetryFile, telemetrySummary } from "@/lib/execution/paperExecutionAdapter";

// Read-only operator report. It cannot place orders or mark a strategy ready
// for real money; see `realMoneyEligible: false` on every returned strategy.
export async function GET(request: Request) {
  const refused = requireOperator(request);
  if (refused) return refused;
  const token = await getAccessToken().catch(() => null);
  if (token) {
    // Bounded: the contract lookup can download the full MCX list, and this page must not wait on it.
    await boundedAwait(warmMcxContractCache(token).catch(() => {}), 3_000, undefined);
  }
  // exec-v1 metrics see only exec-v1 records; lab profiles are reported in their own comparison table.
  const opportunities = listPaperOpportunities();
  const trades = getPaperTradingEngine().getTrades();
  const exec = execV1Records(opportunities, trades);
  const { cutoff, strategies, legacyPreExecV1 } = currentPaperReadiness(exec.opportunities, exec.trades);
  const news = await allNews().catch(() => null);
  return Response.json({
    generatedAt: new Date().toISOString(),
    requirements: PAPER_READINESS_REQUIREMENTS,
    gate: execGateStatus(new Date(), news),
    strategies,
    legacyPreExecV1: { effectiveFrom: cutoff, ...legacyPreExecV1 },
    // Exec-V1 money in ₹ after charges (readiness itself is in R). Gross is before modelled charges.
    ledger: pickLedgerMoney(buildPaperLedgerReport(exec.trades)),
    persistence: {
      cloudConfigured: supabaseEnabled(),
      issue: supabasePersistenceIssue(),
      restoreBlock: paperPersistenceBlockedReason(),
    },
    breaker: circuitBreaker.getState(),
    labComparison: labComparison(opportunities, trades),
    // Every closed paper option trade, all lanes: where money is made and lost after charges.
    lossClusters: lossClusters(trades),
    runnerScorecard: runnerScorecard(opportunities, trades),
    // Today's Exec-V1 option scan: candidates evaluated, passed, and why the rest were refused (null before the first cycle).
    execV1Scan: execV1ScanOn(istDay(new Date())),
    // IVP warm-up per index. Telemetry only: Exec-V1 grading keeps ivPercentile null (exec-v1.1 is unchanged).
    ivpTelemetry: ivpTelemetry(ivHistoryDir(), istDay(new Date())),
    // Execution: mode is fail closed (PAPER only); the guard is today's paper book; telemetry is today's simulated orders.
    execution: {
      mode: resolveExecutionMode(process.env.EXECUTION_MODE),
      guard: evaluateEntryGuard(guardStateFrom(trades, new Date())),
      telemetry: telemetrySummary(executionTelemetryFile(), istDay(new Date())),
    },
    mcxContractHealth: mcxContractHealth(),
    collectorFilterVersion: COLLECTOR_FILTER_VERSION,
    disclaimer: "Readiness counts only closed, costed UPSTOX_LIVE ledger trades. Live-paper evidence is research only and does not authorize real-money trading.",
  });
}

function pickLedgerMoney(r: ReturnType<typeof buildPaperLedgerReport>) {
  return { closedTrades: r.counts.closed, grossPnL: r.grossPnL, totalCosts: r.totalCosts, netPnL: r.netPnL };
}
