// Test doubles for the live feed book. Production reads the depth source (quote manager); tests stand in for it.
// Every book is two-sided and stamped with a feed time; a null stamp is a book with no feed timestamp.
import type { DepthSource, PaperTradingEngine } from "../paperEngine.ts";
import type { DepthSnapshot } from "../execution/depthQuote.ts";
import type { Analysis, Snapshot } from "../types.ts";
import { quoteManager } from "../services/streamingQuoteManager.ts";

// Each option quote on the chain, at its own chain price. Keys the engine subscribes are recorded for assertions.
export function liveDepthFor(analysis: Analysis, feedTs: number | null): DepthSource & { subscribed: string[][] } {
  const books = new Map<string, DepthSnapshot>();
  for (const row of analysis.snapshot.chain) {
    for (const q of [row.call, row.put]) {
      if (q?.instrumentKey) books.set(q.instrumentKey, { bid: q.bid ?? null, ask: q.ask ?? null, depthFeedTs: feedTs });
    }
  }
  const subscribed: string[][] = [];
  return {
    subscribed,
    subscribe: (keys) => { subscribed.push(keys); },
    get: (key) => books.get(key) ?? null,
  };
}

// Any key gets a fresh two-sided book at feedTs (a number, or a clock read per call). For tests that do not assert on prices.
export function liveDepthAt(feedTs: number | (() => number)): DepthSource {
  const stamp = typeof feedTs === "number" ? () => feedTs : feedTs;
  return { subscribe: () => {}, get: () => ({ bid: 99.5, ask: 100.5, depthFeedTs: stamp() }) };
}

// Production path: writes each chain quote's real book into the quote manager, which the production depth source reads.
export function seedLiveBooks(snapshot: Snapshot, feedTs: number): void {
  for (const row of snapshot.chain) {
    for (const q of [row.call, row.put]) {
      if (q?.instrumentKey) quoteManager.ingestTick({ instrumentKey: q.instrumentKey, ltp: q.ltp, bid: q.bid ?? null, ask: q.ask ?? null, ltt: feedTs, feedTs });
    }
  }
}

// Production-path open: the feed has just ticked this analysis's chain at `now`, then the engine processes it.
type ProcessArgs = Parameters<PaperTradingEngine["processRecommendation"]>;
export function procRec(engine: PaperTradingEngine, analysis: Analysis, now: Date, overrideInputs?: ProcessArgs[2], link?: ProcessArgs[3]) {
  seedLiveBooks(analysis.snapshot, now.getTime());
  return engine.processRecommendation(analysis, now, overrideInputs, link);
}
