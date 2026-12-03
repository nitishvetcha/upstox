export const dynamic = "force-dynamic";

// Aggregates best opportunity from all engines.
// Sections: OPTIONS (Equity Indices + MCX Commodities) | STOCK_INTRADAY | STOCK_SWING
// Best is selected by score within priority tier; never by simple numeric + bonus.
import { getSnapshot } from "@/lib/services/market";
import { evaluateOptionsOpportunity } from "@/lib/engine/opportunityEngine";
import { scanStocks } from "@/lib/engine/stockOpportunityEngine";
import { selectBestRecommendation } from "@/lib/bestRecommendation";
import { commodityMarketStatus } from "@/lib/time";
import { settleSnapshot } from "@/lib/services/settleSnapshot";

export async function GET() {
  try {
    const now = new Date();
    const commActive = commodityMarketStatus(now) === "OPEN";

    // One failed quote degrades that section to null instead of failing the whole endpoint.
    const [niftySnap, bnSnap, crudeSnap, ngSnap, intradayResult, swingResult] = await Promise.all([
      settleSnapshot(() => getSnapshot("nifty"), "nifty"),
      settleSnapshot(() => getSnapshot("banknifty"), "banknifty"),
      // Closed MCX quotes are end-of-day context, not candidates for a "top now"
      // ranking. Avoid presenting or ranking them alongside an open NSE session.
      commActive ? settleSnapshot(() => getSnapshot("crudeoil"), "crudeoil") : Promise.resolve(null),
      commActive ? settleSnapshot(() => getSnapshot("naturalgas"), "naturalgas") : Promise.resolve(null),
      scanStocks("intraday", now),
      scanStocks("swing", now),
    ]);

    const niftyOptions = niftySnap ? evaluateOptionsOpportunity(niftySnap, "NIFTY", now) : null;
    const bnOptions = bnSnap ? evaluateOptionsOpportunity(bnSnap, "BANKNIFTY", now) : null;
    const crudeOptions = crudeSnap ? evaluateOptionsOpportunity(crudeSnap, "CRUDEOIL", now) : null;
    const ngOptions = ngSnap ? evaluateOptionsOpportunity(ngSnap, "NATURALGAS", now) : null;

    const intradayBest = intradayResult.topOpportunities[0] ?? null;
    const swingBest = swingResult.topOpportunities[0] ?? null; // retired strategy: reported, never ranked as best

    const activeOptionResults = [
      ...(niftyOptions ? [niftyOptions] : []),
      ...(bnOptions ? [bnOptions] : []),
      ...(crudeOptions ? [crudeOptions] : []),
      ...(ngOptions ? [ngOptions] : []),
    ];

    // Same grade-first policy as the dashboard. C and REJECT are watch-only, never "best".
    const candidates = [
      ...activeOptionResults.flatMap((result) => result.topOpportunities.map((item) => ({
        engine: "OPTIONS" as const,
        grade: item.grade,
        score: item.opportunityScore,
        netRewardToRisk: item.estimatedValues?.netRewardToRisk ?? null,
        item,
      }))),
      ...intradayResult.topOpportunities.map((item) => ({
        engine: "STOCK_INTRADAY" as const,
        grade: item.grade,
        score: item.opportunityScore,
        netRewardToRisk: null,
        item,
      })),
    ];
    const overall = selectBestRecommendation<unknown>(candidates);

    return Response.json({
      timestamp: now.toISOString(),
      recommendationStatus: overall.status,
      bestOpportunity: overall.status === "RECOMMENDATION"
        ? { engine: overall.candidate.engine, grade: overall.candidate.grade, score: overall.candidate.score, opportunity: overall.candidate.item }
        : null,
      noOpportunityReason: overall.status === "NO_TRADE" ? overall.reason : null,
      watchOnlyCount: overall.watchOnlyCount,
      sections: {
        options: {
          nifty: niftyOptions ? {
            topScore: niftyOptions.topOpportunities[0]?.opportunityScore ?? null,
            regime: niftyOptions.marketRegime,
            direction: niftyOptions.marketDirection,
            eventRiskPenalty: niftyOptions.eventRiskPenalty,
            top: niftyOptions.topOpportunities[0] ?? null,
          } : null,
          banknifty: bnOptions ? {
            topScore: bnOptions.topOpportunities[0]?.opportunityScore ?? null,
            regime: bnOptions.marketRegime,
            direction: bnOptions.marketDirection,
            eventRiskPenalty: bnOptions.eventRiskPenalty,
            top: bnOptions.topOpportunities[0] ?? null,
          } : null,
          crudeoil: crudeOptions ? {
            topScore: crudeOptions.topOpportunities[0]?.opportunityScore ?? null,
            regime: crudeOptions.marketRegime,
            direction: crudeOptions.marketDirection,
            eventRiskPenalty: crudeOptions.eventRiskPenalty,
            top: crudeOptions.topOpportunities[0] ?? null,
          } : null,
          naturalgas: ngOptions ? {
            topScore: ngOptions.topOpportunities[0]?.opportunityScore ?? null,
            regime: ngOptions.marketRegime,
            direction: ngOptions.marketDirection,
            eventRiskPenalty: ngOptions.eventRiskPenalty,
            top: ngOptions.topOpportunities[0] ?? null,
          } : null,
        },
        stockIntraday: {
          topScore: intradayBest?.opportunityScore ?? null,
          stocksScanned: intradayResult.stocksScanned,
          top: intradayBest,
          freshness: intradayResult.freshness,
        },
        stockSwing: {
          topScore: swingBest?.opportunityScore ?? null,
          top: swingBest,
          freshness: swingResult.freshness,
          retired: true,
        },
      },
    });
  } catch (e) {
    return Response.json({ error: (e as Error).message }, { status: 500 });
  }
}
