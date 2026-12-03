// Strategy-specific evidence gates for the free, live-paper validation program.
// This module deliberately cannot approve real-money trading. Its only positive
// verdict means that a strategy has earned a human review after enough verified
// paper observations; it is not a profitability claim or investment advice.
//
// Costed evidence is classified by readinessPopulation.ts: the ledger trade is the record, its signal supplies the
// setup and regime, and the realized R is the net, costed R of the ledger.
import type { PaperOpportunity } from "./paperOpportunityStore.ts";
import { TERMINAL_STATES } from "./paperStatus.ts";
import type { PaperTrade } from "../paperTypes.ts";
import {
  classifyPopulation,
  countBefore,
  EXCLUSION_REASONS,
  LINKAGE_ERRORS,
  READINESS_STRATEGIES,
  categoryOfOpportunity,
  type ExclusionReason,
  type PopulationWindow,
  type ReadinessStrategy,
} from "./readinessPopulation.ts";
import { EXEC_V1_EFFECTIVE_FROM } from "./executionFilters.ts";

export { EXCLUSION_REASONS, type ExclusionReason, type ReadinessStrategy };

export const PAPER_READINESS_REQUIREMENTS = {
  // Human-capital review requires a meaningful sample for each isolated market/setup.
  minimumCompletedTrades: 250,
  minimumProfitFactor: 1.15,
  maximumDrawdownR: 15,
  minimumNetR: 0,
  minimumDistinctRegimes: 3,
  // A setup is not allowed to influence its parent strategy's evidence until
  // it has produced this many verified outcomes on its own.
  setupQuarantineTrades: 30,
} as const;

export type PaperReadinessVerdict = "INSUFFICIENT_EVIDENCE" | "HOLD" | "PAPER_EVIDENCE_SUFFICIENT";

export interface StrategyReadinessReport {
  strategy: ReadinessStrategy;
  completedTrades: number;
  quarantinedTrades: number;
  excludedRecords: number;
  exclusionReasons: Record<ExclusionReason, number>;
  costedLedgerRecords: number;
  // Records the evidence cannot trace (trade_missing + orphan_trade). Any non-zero value blocks the verdict.
  linkageErrors: number;
  wins: number;
  losses: number;
  netR: number;
  averageR: number | null;
  profitFactor: number | null;
  maxDrawdownR: number;
  distinctRegimes: string[];
  setups: SetupEvidence[];
  verdict: PaperReadinessVerdict;
  blockers: string[];
  nextRequirement: string;
  realMoneyEligible: false;
}
export interface SetupEvidence {
  setup: string;
  completedTrades: number;
  netR: number;
  profitFactor: number | null;
  maxDrawdownR: number;
  status: "INSUFFICIENT_SAMPLE" | "OBSERVATION_ONLY" | "ELIGIBLE_FOR_STRATEGY_REVIEW";
}

const r2 = (n: number) => Math.round(n * 100) / 100;

// One verified outcome, whichever source it came from.
interface EvidenceRecord {
  id: string;
  setup: string;
  regime: string | null;
  realizedR: number;
  sortKey: string;
}

export interface ReadinessEvidenceOptions extends PopulationWindow {
  // The paper trade ledger. Every trade stays linkable: the window applies to each record, not to the ledger.
  costedTrades?: PaperTrade[];
  // The operator-facing API sets this true. Kept optional only so historic,
  // pure unit tests can continue to exercise the aggregation math directly.
  requireCostedLedger?: boolean;
}

// The one readiness entry point. /readiness and the daily heartbeat both call it, with the same window.
export function buildPaperReadinessReport(input: {
  opportunities: PaperOpportunity[];
  trades: PaperTrade[];
  from?: string | null;
  to?: string | null;
}): StrategyReadinessReport[] {
  return buildStrategyReadiness(input.opportunities, {
    costedTrades: input.trades,
    requireCostedLedger: true,
    from: input.from,
    to: input.to,
  });
}

// The live readiness view. /readiness, the daily heartbeat and the daily summary all read evidence through it, so the
// exec-v1 window (keyed on each trade's entry) applies identically everywhere. Rows before the window are counted, not mixed in.
export function currentPaperReadiness(opportunities: PaperOpportunity[], trades: PaperTrade[]) {
  const cutoff = EXEC_V1_EFFECTIVE_FROM;
  return {
    cutoff,
    strategies: buildPaperReadinessReport({ opportunities, trades, from: cutoff }),
    legacyPreExecV1: countBefore({ opportunities, trades, cutoff }),
  };
}

function maxDrawdownR(records: EvidenceRecord[]): number {
  let running = 0;
  let peak = 0;
  let maxDrawdown = 0;
  for (const record of [...records].sort((a, b) => a.sortKey.localeCompare(b.sortKey))) {
    running += record.realizedR;
    peak = Math.max(peak, running);
    maxDrawdown = Math.max(maxDrawdown, peak - running);
  }
  return r2(maxDrawdown);
}

function setupEvidence(records: EvidenceRecord[]): SetupEvidence[] {
  const groups = new Map<string, EvidenceRecord[]>();
  for (const record of records) groups.set(record.setup, [...(groups.get(record.setup) ?? []), record]);
  return Array.from(groups.entries()).map(([setup, items]) => {
    const values = items.map((item) => item.realizedR);
    const profit = values.filter((value) => value > 0).reduce((sum, value) => sum + value, 0);
    const loss = Math.abs(values.filter((value) => value < 0).reduce((sum, value) => sum + value, 0));
    return {
      setup,
      completedTrades: items.length,
      netR: r2(values.reduce((sum, value) => sum + value, 0)),
      profitFactor: loss > 0 ? r2(profit / loss) : null,
      maxDrawdownR: maxDrawdownR(items),
      // Passing the quarantine only allows these observations into the parent
      // strategy evidence. It is not a trade approval or a profitability claim.
      status: (items.length < PAPER_READINESS_REQUIREMENTS.setupQuarantineTrades
        ? "INSUFFICIENT_SAMPLE"
        : "ELIGIBLE_FOR_STRATEGY_REVIEW") as SetupEvidence["status"],
    };
  }).sort((a, b) => b.completedTrades - a.completedTrades || b.netR - a.netR);
}

// Opportunity-only verified records, used when no ledger is supplied (historic pure unit tests).
function isVerifiedCompletedLivePaper(opp: PaperOpportunity): boolean {
  // Manual, fixture, mock, stale, and legacy records must never build a case
  // for promotion. The collector stamps a provenance field specifically for
  // this purpose.
  return opp.provenance === "LIVE_COLLECTOR" &&
    opp.source === "LIVE" &&
    opp.status !== "EOD_UNPRICED" &&
    TERMINAL_STATES.includes(opp.status) &&
    typeof opp.realizedR === "number" &&
    Number.isFinite(opp.realizedR);
}

export function buildStrategyReadiness(opportunities: PaperOpportunity[], options: ReadinessEvidenceOptions = {}): StrategyReadinessReport[] {
  const population = classifyPopulation({
    opportunities,
    trades: options.costedTrades ?? [],
    from: options.from,
    to: options.to,
  });
  return READINESS_STRATEGIES.map((strategy) => {
    const records = population.filter((record) => record.strategy === strategy);
    const costed = records.filter((record) => record.outcome.kind === "COSTED");
    const exclusionReasons = Object.fromEntries(EXCLUSION_REASONS.map((reason) => [reason, 0])) as Record<ExclusionReason, number>;
    for (const record of records) {
      if (record.outcome.kind === "EXCLUDED") exclusionReasons[record.outcome.reason]++;
    }

    let evidence: EvidenceRecord[];
    if (options.requireCostedLedger) {
      evidence = costed.map((record) => {
        const outcome = record.outcome as { realizedR: number; closedAt: string };
        return { id: record.trade!.id, setup: record.setup, regime: record.regime, realizedR: outcome.realizedR, sortKey: outcome.closedAt };
      });
    } else {
      evidence = opportunities
        .filter((opp) => categoryOfOpportunity(opp) === strategy && isVerifiedCompletedLivePaper(opp))
        .map((opp) => ({ id: opp.id, setup: opp.strategyType, regime: opp.regime, realizedR: opp.realizedR!, sortKey: opp.closedAt ?? opp.updatedAt }));
    }

    // New or modified setups must earn a 30-trade observation sample before
    // their results can improve a wider strategy score. This prevents one good
    // early streak from being treated as evidence for the whole strategy.
    const setupCounts = new Map<string, number>();
    for (const record of evidence) setupCounts.set(record.setup, (setupCounts.get(record.setup) ?? 0) + 1);
    const verified = evidence.filter((record) => (setupCounts.get(record.setup) ?? 0) >= PAPER_READINESS_REQUIREMENTS.setupQuarantineTrades);
    const quarantinedTrades = evidence.length - verified.length;

    const rs = verified.map((record) => record.realizedR);
    const wins = rs.filter((r) => r > 0).length;
    const losses = rs.filter((r) => r < 0).length;
    const grossProfit = rs.filter((r) => r > 0).reduce((sum, r) => sum + r, 0);
    const grossLoss = Math.abs(rs.filter((r) => r < 0).reduce((sum, r) => sum + r, 0));
    const netR = r2(rs.reduce((sum, r) => sum + r, 0));
    const profitFactor = grossLoss > 0 ? r2(grossProfit / grossLoss) : null;
    const drawdown = maxDrawdownR(verified);
    const distinctRegimes = Array.from(new Set(verified.map((record) => record.regime).filter((regime): regime is string => !!regime && regime !== "UNCLASSIFIED"))).sort();
    const linkageErrors = LINKAGE_ERRORS.reduce((sum, reason) => sum + exclusionReasons[reason], 0);
    const blockers: string[] = [];

    if (quarantinedTrades > 0) {
      blockers.push(`${quarantinedTrades} verified outcome(s) remain in the ${PAPER_READINESS_REQUIREMENTS.setupQuarantineTrades}-trade setup quarantine`);
    }
    if (linkageErrors > 0) {
      blockers.push(`${linkageErrors} linkage error(s): trades or signals the evidence cannot trace (trade_missing, orphan_trade)`);
    }
    if (options.requireCostedLedger && costed.length === 0) {
      blockers.push("No closed, costed UPSTOX_LIVE ledger trades are linked to this strategy");
    }
    if (verified.length < PAPER_READINESS_REQUIREMENTS.minimumCompletedTrades) {
      blockers.push(`${verified.length}/${PAPER_READINESS_REQUIREMENTS.minimumCompletedTrades} verified completed live-paper trades`);
    }
    if (profitFactor === null || profitFactor < PAPER_READINESS_REQUIREMENTS.minimumProfitFactor) {
      blockers.push(`Profit factor ${profitFactor?.toFixed(2) ?? "N/A"} is below ${PAPER_READINESS_REQUIREMENTS.minimumProfitFactor.toFixed(2)}`);
    }
    if (netR <= PAPER_READINESS_REQUIREMENTS.minimumNetR) blockers.push(`Net performance ${netR.toFixed(2)}R is not positive`);
    if (drawdown > PAPER_READINESS_REQUIREMENTS.maximumDrawdownR) blockers.push(`Drawdown ${drawdown.toFixed(2)}R exceeds ${PAPER_READINESS_REQUIREMENTS.maximumDrawdownR}R`);
    if (distinctRegimes.length < PAPER_READINESS_REQUIREMENTS.minimumDistinctRegimes) {
      blockers.push(`${distinctRegimes.length}/${PAPER_READINESS_REQUIREMENTS.minimumDistinctRegimes} distinct verified market regimes`);
    }

    const verdict: PaperReadinessVerdict = verified.length < PAPER_READINESS_REQUIREMENTS.minimumCompletedTrades
      ? "INSUFFICIENT_EVIDENCE"
      : blockers.length > 0 ? "HOLD" : "PAPER_EVIDENCE_SUFFICIENT";
    const nextRequirement = verdict === "PAPER_EVIDENCE_SUFFICIENT"
      ? "Independent human review of raw live-paper records, costs, slippage, and market-regime coverage is required; this is never real-money approval."
      : "Continue collecting exchange-verified LIVE paper observations. Mock, manual, stale, and unpriced records are excluded.";

    return {
      strategy,
      completedTrades: verified.length,
      quarantinedTrades,
      excludedRecords: records.length - evidence.length,
      exclusionReasons,
      costedLedgerRecords: costed.length,
      linkageErrors,
      wins,
      losses,
      netR,
      averageR: verified.length ? r2(netR / verified.length) : null,
      profitFactor,
      maxDrawdownR: drawdown,
      distinctRegimes,
      setups: setupEvidence(evidence),
      verdict,
      blockers,
      nextRequirement,
      realMoneyEligible: false,
    };
  });
}
