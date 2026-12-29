import {
  claimOpportunityOpening,
  getPaperOpportunity,
  releaseOpportunityOpening,
  updatePaperOpportunity,
  type PaperOpportunity,
} from "./paperOpportunityStore.ts";
import { openDeps } from "./paperOpenDeps.ts";
import { dispatchPendingTradeAlerts, execAlertChannel, EXEC_V12_LANE } from "./execTradeAlerts.ts";
import { isIndexId } from "./instrumentRegistry.ts";
import { serverProvenance } from "./paperOpportunityProvenance.ts";
import { decideOpen, publicEngineReason, type OpenDecision, type OpenFacts } from "./paperOpportunityOpen.ts";
import { circuitBreaker, labCircuitBreakers, profileHeatStop } from "./portfolioCircuitBreaker.ts";
import { buildLabAnalysis } from "../lab/premium.ts";
import { runnerEntryRisk } from "../lab/runner.ts";
import { CONFLUENCE_MIN_PREMIUM, isLabProfile, labSignalMaxAgeMs, type LabProfile } from "../lab/profiles.ts";
import { confluenceLevels } from "../lab/niftyConfluence.ts";
import { rebaseFocusedOrb } from "../lab/focusedNiftyOrb.ts";
import { getPaperTradingEngine } from "./paperStore.ts";
import { checkpointPaperValidationStateSerialized, paperPersistenceBlockedReason } from "./paperValidationPersistence.ts";
import { paperPortfolioRiskContext } from "./paperPortfolioRiskContext.ts";
import { analyze } from "../engine/strategy.ts";
import { logEvent } from "../ops/structuredLog.ts";
import { evaluateVerifiedOptions } from "./optionLegGuard.ts";
import { commodityFor, matchCandidate, toPaperAnalysis } from "./paperCommodityAdapter.ts";
import type { CommodityId } from "./instrumentRegistry.ts";

// Shared by the operator route and the automatic paper cycle. Every gate runs on the server, against a FRESH snapshot.
export async function runOpenFlow(id: string): Promise<Response> {
  const opp = getPaperOpportunity(id);

  // Cheap refusals first: no market data is fetched for an opportunity that cannot be opened.
  const earlyFacts: OpenFacts = {
    opp, provenance: null, hasPlan: false, planRejected: null, engine: null,
    persistenceBlocked: paperPersistenceBlockedReason(),
  };
  const early = decideOpen(earlyFacts);
  const pre = early.code === "NOT_FOUND" || early.code === "ALREADY_OPENED" || early.code === "NOT_OPEN" || early.code === "UNSUPPORTED" || early.code === "PERSISTENCE_UNAVAILABLE";
  if (pre) return finish(id, early);

  // Claim before the first await: a concurrent request is refused here, not run in parallel. Always released below.
  const claim = claimOpportunityOpening(id, openDeps.now());
  if (!claim) return finish(id, ALREADY_OPEN);
  try {
    return await attemptOpen(id, opp!, earlyFacts);
  } finally {
    releaseOpportunityOpening(id, claim);
  }
}

async function attemptOpen(id: string, opp: PaperOpportunity, earlyFacts: OpenFacts) {
  if (isLabProfile(opp.strategyProfile)) return attemptLabOpen(id, opp, earlyFacts, opp.strategyProfile);
  const commodity = commodityFor(opp.underlying ?? "");
  if (commodity) return attemptCommodityOpen(id, opp, earlyFacts, commodity);
  const index = (opp.underlying ?? "").toLowerCase();
  if (!isIndexId(index)) return finish(id, decideOpen({ ...earlyFacts, opp: { ...opp, instrumentType: "UNSUPPORTED" } }));

  let now = openDeps.now();

  // Portfolio Circuit Breaker Gate
  const ledger = getPaperTradingEngine();
  const portfolio = paperPortfolioRiskContext(ledger.getTrades());
  const cb = circuitBreaker.canOpenTrade(
    portfolio.openPositionsCount, now, portfolio.unrealizedMtmLoss, index, portfolio.openUnderlyingSymbols,
  );
  if (!cb.allowed) {
    return finish(id, decideOpen({ ...earlyFacts, circuitBreakerRejected: cb.reason }));
  }

  const snapshot = await openDeps.getSnapshot(index);
  now = openDeps.now(); // loading takes seconds: an older clock reads newer quotes as "from the future"
  // Breadth status lives on the snapshot, not in its sources map.
  const provenance = serverProvenance({ ...snapshot.sources, breadth: { status: snapshot.breadth?.status ?? null, source: snapshot.sources.breadth } } as never);
  if (!provenance.ok) return finish(id, decideOpen({ ...earlyFacts, provenance }));

  const analysis = analyze(snapshot, now);
  const plan = analysis.plan ?? null;
  const planRejected = plan?.rejected ?? null;
  const detail = [...analysis.blockers, ...analysis.candidates.map((c) => c.rejected).filter((x): x is string => !!x)];
  if (!plan || planRejected) return finish(id, decideOpen({ ...earlyFacts, provenance, hasPlan: !!plan, planRejected, detail }));

  // The paper engine re-checks freshness, position limits, sizing, the 1% risk assessment and fills.
  // Last check, in the same synchronous step as the engine call: a link written while the snapshot loaded wins.
  if (getPaperOpportunity(id)?.openedPaperTradeId) return finish(id, ALREADY_OPEN);
  // No new exec-v1.2 entry while Telegram is down: an unannounced trade is worse than a missed one.
  if (execAlertChannel.isLanePaused(EXEC_V12_LANE)) {
    return finish(id, decideOpen({ ...earlyFacts, provenance, hasPlan: true, planRejected: null, engine: { created: false, reason: "ALERT_CHANNEL_DOWN: Telegram alerts are down, no new entries", tradeId: null } }));
  }
  const result = ledger.processRecommendation(analysis, now, undefined, { opportunityId: id });
  await dispatchPendingTradeAlerts(ledger, now);
  const facts: OpenFacts = {
    opp,
    provenance,
    hasPlan: true,
    planRejected: null,
    engine: { created: result.created, reason: publicEngineReason(result.reason), tradeId: result.trade?.id ?? null },
  };
  return finish(id, decideOpen(facts), result.trade?.id ?? null);
}

// MCX options are sized by the options engine, not the frozen Strategy 11.4 analysis. Same gates otherwise.
async function attemptCommodityOpen(id: string, opp: PaperOpportunity, earlyFacts: OpenFacts, commodity: CommodityId) {
  let now = openDeps.now();
  const ledger = getPaperTradingEngine();
  const portfolio = paperPortfolioRiskContext(ledger.getTrades());
  const cb = circuitBreaker.canOpenTrade(
    portfolio.openPositionsCount, now, portfolio.unrealizedMtmLoss, commodity, portfolio.openUnderlyingSymbols,
  );
  if (!cb.allowed) return finish(id, decideOpen({ ...earlyFacts, circuitBreakerRejected: cb.reason }));

  const snapshot = await openDeps.getSnapshot(commodity);
  now = openDeps.now(); // loading takes seconds: an older clock reads newer quotes as "from the future"
  const provenance = serverProvenance(
    { ...snapshot.sources, breadth: { status: snapshot.breadth?.status ?? null, source: snapshot.sources.breadth } } as never,
    { requireBreadth: false },
  );
  if (!provenance.ok) return finish(id, decideOpen({ ...earlyFacts, provenance }));

  const candidate = matchCandidate(evaluateVerifiedOptions(snapshot, opp.underlying, now).topOpportunities, opp);
  if (!candidate) return finish(id, decideOpen({ ...earlyFacts, provenance, hasPlan: false, detail: ["candidate is no longer produced by the options engine"] }));
  if (candidate.grade === "C" || candidate.grade === "REJECT") {
    return finish(id, decideOpen({ ...earlyFacts, provenance, hasPlan: true, planRejected: `grade ${candidate.grade} is watch-only` }));
  }
  const analysis = toPaperAnalysis(snapshot, candidate, commodity);
  if (!analysis) return finish(id, decideOpen({ ...earlyFacts, opp: { ...opp, instrumentType: "UNSUPPORTED" } }));

  if (getPaperOpportunity(id)?.openedPaperTradeId) return finish(id, ALREADY_OPEN);
  const result = ledger.processRecommendation(analysis, now, undefined, { opportunityId: id });
  const facts: OpenFacts = {
    opp,
    provenance,
    hasPlan: true,
    planRejected: null,
    engine: { created: result.created, reason: publicEngineReason(result.reason), tradeId: result.trade?.id ?? null },
  };
  return finish(id, decideOpen(facts), result.trade?.id ?? null);
}

// Lab profiles (paper-only research): their own breaker and risk lane, and a plan rebuilt from a fresh quote for the
// contract the signal was recorded on. The exec-v1 analysis is never consulted.
async function attemptLabOpen(id: string, opp: PaperOpportunity, earlyFacts: OpenFacts, profile: LabProfile) {
  let now = openDeps.now();
  if (now.getTime() - Date.parse(opp.createdAt) > labSignalMaxAgeMs(profile)) {
    return finish(id, decideOpen({ ...earlyFacts, hasPlan: false, detail: ["lab signal is older than the freshness window"] }));
  }
  const index = (opp.underlying ?? "").toLowerCase();
  if (!isIndexId(index) || opp.strike == null || !opp.optionType) {
    return finish(id, decideOpen({ ...earlyFacts, opp: { ...opp, instrumentType: "UNSUPPORTED" } }));
  }

  const ledger = getPaperTradingEngine();
  const portfolio = paperPortfolioRiskContext(ledger.getTrades(), profile);
  // No correlated-index guard for lab profiles: NIFTY and BANKNIFTY lab trades are separate research books.
  const cb = labCircuitBreakers[profile].canOpenTrade(portfolio.openPositionsCount, now, portfolio.unrealizedMtmLoss);
  // Heat stop from this profile's own ledger trades: another lab's losses never pause it.
  const heat = profileHeatStop(ledger.getTrades(), profile, now);
  const halt = !cb.allowed ? cb.reason ?? "circuit breaker active" : heat.active ? heat.reason ?? "heat stop active" : null;
  // Owner decision 2026-12-29: lab lanes are paper only, so a halt tags the trade instead of refusing it. NIFTY Confluence
  // keeps its pre-registered 20-trade protocol, halts included.
  if (halt && profile === "lab-nifty-confluence") return finish(id, decideOpen({ ...earlyFacts, circuitBreakerRejected: halt }));

  // The signal's own expiry: after an expiry-day roll that is not the nearest one.
  const snapshot = await openDeps.getSnapshot(index, opp.expiry);
  now = openDeps.now(); // loading takes seconds: an older clock reads newer quotes as "from the future"
  const provenance = serverProvenance({ ...snapshot.sources, breadth: { status: snapshot.breadth?.status ?? null, source: snapshot.sources.breadth } } as never);
  if (!provenance.ok) return finish(id, decideOpen({ ...earlyFacts, provenance }));

  if (opp.expiry && snapshot.expiry !== opp.expiry) {
    return finish(id, decideOpen({ ...earlyFacts, provenance, hasPlan: false, detail: [`no live chain for expiry ${opp.expiry}`] }));
  }

  const analysis = buildLabAnalysis(snapshot, { profile, direction: opp.direction === "BULLISH" ? "LONG" : "SHORT", strike: opp.strike, optionType: opp.optionType }, now);
  if (!analysis.plan) return finish(id, decideOpen({ ...earlyFacts, provenance, hasPlan: false, detail: analysis.blockers }));
  // Focused NIFTY ORB keeps the collector's breakout-candle stop distance and 2R target, measured from the fresh entry.
  if (profile === "lab-focused-nifty-orb") {
    const { stop, target } = rebaseFocusedOrb(opp.entry, opp.stop, analysis.plan.entry);
    analysis.plan = { ...analysis.plan, stop, target1: target, target2: target };
  }
  // NIFTY Confluence: the −20 / +30 point levels are re-set from the fresh entry. The ₹30 premium floor applies again here.
  if (profile === "lab-nifty-confluence") {
    if (analysis.plan.entry <= CONFLUENCE_MIN_PREMIUM) {
      return finish(id, decideOpen({ ...earlyFacts, provenance, hasPlan: true, planRejected: `fresh premium ${analysis.plan.entry} is at or below ₹${CONFLUENCE_MIN_PREMIUM}` }));
    }
    const { stop, target } = confluenceLevels(analysis.plan.entry);
    analysis.plan = { ...analysis.plan, stop, target1: target, target2: target };
  }

  if (getPaperOpportunity(id)?.openedPaperTradeId) return finish(id, ALREADY_OPEN);
  const labRunner = profile === "lab-options-runner" && opp.labMeta ? runnerEntryRisk(opp.direction, opp.labMeta.bars) : null;
  const result = ledger.processRecommendation(analysis, now, undefined, { opportunityId: id, strategyProfile: profile, labRunner, afterHalt: halt });
  const facts: OpenFacts = {
    opp,
    provenance,
    hasPlan: true,
    planRejected: null,
    engine: { created: result.created, reason: publicEngineReason(result.reason), tradeId: result.trade?.id ?? null },
  };
  return finish(id, decideOpen(facts), result.trade?.id ?? null);
}

// Same answer whether the opportunity is already linked or another request holds its claim.
const ALREADY_OPEN: OpenDecision = { code: "ALREADY_OPENED", ok: false, status: 409, reasons: ["already opened, or being opened by another request"] };

// Records the attempt on the opportunity (audit) and links the trade only when opening succeeded.
function finish(id: string, d: ReturnType<typeof decideOpen>, tradeId: string | null = null): Response {
  const at = new Date().toISOString();
  logEvent(d.ok ? "info" : "warn", d.ok ? "paper_open_accepted" : "paper_open_rejected", { opportunityId: id, code: d.code, reasons: d.reasons, tradeId });
  if (d.ok && tradeId) {
    updatePaperOpportunity(id, { openedPaperTradeId: tradeId, lastOpenAttempt: { at, code: d.code, reasons: [] } });
    // The trade is already on disk (the engine saves each change) and the link is written. Mirror both to Supabase now.
    void checkpointPaperValidationStateSerialized();
    return Response.json({ status: "success", code: d.code, tradeId }, { status: 201 });
  }
  if (d.code !== "NOT_FOUND" && d.code !== "ALREADY_OPENED") {
    updatePaperOpportunity(id, { lastOpenAttempt: { at, code: d.code, reasons: d.reasons } });
  }
  // reference: the audit handle. The matching server log line carries the redacted diagnostics.
  return Response.json({ status: "rejected", code: d.code, reasons: d.reasons, reference: id }, { status: d.status });
}
