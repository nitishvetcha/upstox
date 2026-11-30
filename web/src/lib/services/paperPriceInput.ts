// Builds the price input for monitoring an OPEN option paper opportunity from a market snapshot.
// An option premium may only be treated as LIVE when BOTH the underlying market data and the option chain
// were LIVE in that snapshot, AND the individual contract quote has verified freshness and executable pricing.
// Upstox's chain endpoint carries no generation timestamp, so a chain classified STALE/UNAVAILABLE/END_OF_DAY/MOCK
// must not move stops, targets or MFE/MAE. Returns null (skipped as "price_unavailable", the position stays
// untouched) otherwise, or when the contract has no verified fresh quote or executable bid.
import type { Quote, Snapshot, UnderlyingId } from "../types.ts";
import type { EvalInput } from "./paperOpportunityMonitor.ts";
import type { PaperOpportunityLeg } from "./paperOpportunityStore.ts";
import { tradeFreshnessOf, commodityMarketStatus, marketStatus } from "../time.ts";
import { isCommodityId, isUnderlyingId } from "./instrumentRegistry.ts";

// Paper records store display symbols (NIFTY, CRUDEOIL, etc.), while market
// APIs use normalized ids. Resolve only known instruments: unknown labels must
// fail closed instead of silently being monitored against NIFTY.
export function optionUnderlyingId(underlying: string): UnderlyingId | null {
  const id = underlying.trim().toLowerCase();
  return isUnderlyingId(id) ? id : null;
}

function findQuoteForLeg(snap: Pick<Snapshot, "chain">, leg: PaperOpportunityLeg): Quote | null {
  for (const row of snap.chain ?? []) {
    const q = leg.type === "CE" ? row.call : row.put;
    if (leg.instrumentKey && q.instrumentKey === leg.instrumentKey) return q;
    if (!leg.instrumentKey && row.strike === leg.strike) return q;
  }
  return null;
}

function quoteExitSide(
  q: Quote,
  side: "BUY" | "SELL",
  isComm: boolean,
  now: Date,
): number | null {
  if (!Number.isFinite(q.ltp) || q.ltp <= 0) return null;
  if (q.lastTradeTime !== undefined) {
    if (!q.lastTradeTime) return null;
    const session = isComm ? commodityMarketStatus(now) : marketStatus(now);
    if (tradeFreshnessOf(q.lastTradeTime, now, 1, session).freshness !== "LIVE") return null;
  }
  if (side === "BUY") {
    return q.bid != null && q.bid > 0 ? q.bid : null;
  }
  return q.ask != null && q.ask > 0 ? q.ask : null;
}

export function optionMonitorInput(
  snap: Pick<Snapshot, "index" | "spot" | "chain" | "sources">,
  target: string | null | { instrumentKey: string | null; isMultiLeg?: boolean; legs?: PaperOpportunityLeg[] },
  now = new Date(),
): EvalInput | null {
  if (snap.sources.market.source !== "LIVE" || snap.sources.optionChain.source !== "LIVE") return null;
  const isComm = isCommodityId(snap.index);

  if (target && typeof target === "object" && target.isMultiLeg && target.legs && target.legs.length >= 2) {
    let combinedNet = 0;
    for (const leg of target.legs) {
      const q = findQuoteForLeg(snap, leg);
      if (!q) return null;
      const px = quoteExitSide(q, leg.side, isComm, now);
      if (px === null) return null;
      combinedNet += leg.side === "BUY" ? px : -px;
    }
    return {
      currentPrice: Math.round(combinedNet * 100) / 100,
      currentUnderlying: snap.spot,
      source: "LIVE",
    };
  }

  const instrumentKey = typeof target === "string" || target === null ? target : target.instrumentKey;
  if (!instrumentKey) return null;
  for (const row of snap.chain ?? []) {
    for (const q of [row.call, row.put]) {
      if (q.instrumentKey === instrumentKey) {
        const px = quoteExitSide(q, "BUY", isComm, now);
        if (px === null) return null;
        return { currentPrice: px, currentUnderlying: snap.spot, source: "LIVE" };
      }
    }
  }
  return null;
}
