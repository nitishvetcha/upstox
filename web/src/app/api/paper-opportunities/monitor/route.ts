export const dynamic = "force-dynamic";

// POST /api/paper-opportunities/monitor
// Runs one evaluation cycle over all OPEN paper trades.
// Fetches current live prices for each instrument and checks targets/stop/expiry.
// Idempotent. No real orders.
import { requireOperator } from "../../../../lib/operatorSession.ts";
import { runOnce, listMonitorRuns } from "@/lib/services/paperTradeMonitorRunner";
import type { PriceFetcher } from "@/lib/services/paperTradeMonitorRunner";
import { getSnapshot } from "@/lib/services/market";
import { optionMonitorInput, optionUnderlyingId } from "@/lib/services/paperPriceInput";
import { isCommodityId } from "@/lib/services/instrumentRegistry";
import { commodityMarketStatus, marketStatus } from "@/lib/time";

// Build a price fetcher that uses live Upstox data for each open opportunity.
function buildPriceFetcher(): PriceFetcher {
  // Cache the snapshot (not just prices) within the run so the source metadata used to price a contract is the
  // metadata of the data actually returned, and redundant API calls are avoided.
  const snapshotCache = new Map<string, { spot: number; premiums: Map<string | null, number> }>();
  const optionSnapshots = new Map<string, Awaited<ReturnType<typeof getSnapshot>> | null>();
  // NSE and stock quotes are requested only while NSE is open; MCX quotes only while MCX is open. Outside its window an
  // instrument gets no request and no price, so its position is left for the sweep.
  const now = new Date();
  const nseOpen = marketStatus(now) === "OPEN";
  const mcxOpen = commodityMarketStatus(now) === "OPEN";

  return async (opp) => {
    if (opp.instrumentType === "OPTION") {
      const key = optionUnderlyingId(opp.underlying);
      if (!key) return null;
      if (isCommodityId(key) ? !mcxOpen : !nseOpen) return null;
      if (!optionSnapshots.has(key)) {
        try {
          optionSnapshots.set(key, await getSnapshot(key));
        } catch {
          optionSnapshots.set(key, null);
        }
      }
      const snap = optionSnapshots.get(key);
      if (!snap) return null;
      // Priced from the full chain (so any open contract or multi-leg spread can be priced) and only when the snapshot says LIVE.
      return optionMonitorInput(snap, opp);
    }

    if (opp.instrumentType === "STOCK") {
      if (!nseOpen) return null;
      // First check cache of scanned top opportunities
      const cached = snapshotCache.get("stocks");
      let price = opp.instrumentKey ? (cached?.premiums.get(opp.instrumentKey) ?? null) : null;
      let source: "LIVE" | "END_OF_DAY" | "STALE" = "LIVE";

      if (!price && !cached) {
        try {
          const { scanStocks } = await import("@/lib/engine/stockOpportunityEngine");
          const result = await scanStocks("intraday");
          const premiums = new Map<string | null, number>();
          for (const s of result.topOpportunities) {
            // Only exchange-verified LIVE quotes may price a position. After 15:30 IST the scanner
            // still returns END_OF_DAY quotes; caching them as LIVE let post-close prices move MFE/MAE.
            if (s.freshness === "LIVE") premiums.set(s.instrumentKey, s.ltp);
          }
          snapshotCache.set("stocks", { spot: 0, premiums });
          price = opp.instrumentKey ? (premiums.get(opp.instrumentKey) ?? null) : null;
        } catch {
          // Fall through to direct stockQuote fetch
        }
      }

      // If not present in top opportunities or scanner failed, fetch directly for this specific stock
      if (!price && opp.instrumentKey && opp.symbol) {
        try {
          const { stockQuote } = await import("@/lib/services/stockService");
          const quote = await stockQuote({
            symbol: opp.symbol,
            name: opp.symbol,
            exchange: "NSE",
            instrumentKey: opp.instrumentKey,
            kind: "EQUITY",
          });
          if (quote.ltp !== null && quote.freshness === "LIVE") {
            price = quote.ltp;
            source = quote.freshness;
          }
        } catch {
          return null;
        }
      }

      if (!price) return null;
      return { currentPrice: price, source };
    }

    return null;
  };
}

export async function POST(req: Request) {
  const refused = requireOperator(req);
  if (refused) return refused;
  try {
    const result = await runOnce(buildPriceFetcher());
    return Response.json(result);
  } catch (e) {
    return Response.json({ error: (e as Error).message }, { status: 500 });
  }
}

export async function GET(req: Request) {
  const refused = requireOperator(req);
  if (refused) return refused;
  const runs = listMonitorRuns().slice(0, 10);
  return Response.json({ runs });
}
