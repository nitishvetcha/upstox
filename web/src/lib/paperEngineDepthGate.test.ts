// Paper engine depth gate (production path): each leg's live WebSocket book must carry its feed timestamp.
// No REST fallback. The entry records the worst leg's quote age and spread.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PaperTradingEngine, type DepthSource } from "./paperEngine.ts";
import { mockSnapshotTradeInputs as mockSnapshot } from "./testFixtures/mockSnapshotTradeInputs.ts";
import { liveDepthFor } from "./testFixtures/liveDepth.ts";
import { analyze } from "./engine/strategy.ts";
import type { Analysis } from "./types.ts";

const M = new Date("2026-10-05T07:00:00Z"); // Mon 12:30 IST
const CAP = 500_000;

function liveTradeAnalysis(): Analysis {
  const analysis = analyze(mockSnapshot("nifty", M), M, { accountCapital: CAP });
  analysis.snapshot.sources.market = { ...analysis.snapshot.sources.market, source: "LIVE" };
  analysis.snapshot.sources.optionChain = { ...analysis.snapshot.sources.optionChain, source: "LIVE" };
  analysis.status = "TRADE";
  assert.ok(analysis.plan, "the mock chain yields a plan");
  return analysis;
}

const engine = (depthSource?: DepthSource) => new PaperTradingEngine({ accountCapital: CAP }, { allowMock: false, depthSource });

describe("paper engine depth gate (production path)", () => {
  it("refuses an entry when no depth source is configured: production never opens without the WebSocket book", () => {
    const r = engine().processRecommendation(liveTradeAnalysis(), M);
    assert.equal(r.created, false);
    assert.match(r.reason, /^DEPTH_QUOTE_REJECTED: depth source not configured for 25150 CE$/);
  });

  it("refuses an entry whose book has no feed timestamp (MISSING_QUOTE_TS)", () => {
    const analysis = liveTradeAnalysis();
    const r = engine(liveDepthFor(analysis, null)).processRecommendation(analysis, M);
    assert.equal(r.created, false);
    assert.match(r.reason, /^DEPTH_QUOTE_REJECTED: .* MISSING_QUOTE_TS$/);
  });

  it("refuses an entry whose leg has no live book yet (NO_DEPTH_QUOTE): the next cycle retries after subscription", () => {
    const analysis = liveTradeAnalysis();
    const none: DepthSource = { subscribe: () => {}, get: () => null };
    const r = engine(none).processRecommendation(analysis, M);
    assert.equal(r.created, false);
    assert.match(r.reason, /^DEPTH_QUOTE_REJECTED: .* NO_DEPTH_QUOTE$/);
  });

  it("subscribes the plan's option keys before it checks them", () => {
    const analysis = liveTradeAnalysis();
    const depth = liveDepthFor(analysis, M.getTime());
    engine(depth).processRecommendation(analysis, M);
    assert.deepEqual(depth.subscribed, [["MOCK_FO|MOCK25150CE"]]);
  });

  it("opens the trade and records the worst leg's quote age and spread", () => {
    const analysis = liveTradeAnalysis();
    const stampedAt = M.getTime() - 3_000; // the book was 3 s old on the feed clock
    const r = engine(liveDepthFor(analysis, stampedAt)).processRecommendation(analysis, M);
    assert.equal(r.created, true, r.reason);
    assert.equal(r.trade!.entryQuoteAgeMs, 3_000);
    assert.equal(typeof r.trade!.entrySpreadPct, "number");
    assert.ok(r.trade!.entrySpreadPct! >= 0);
  });

  it("refuses an entry whose book is older than 30 seconds (STALE_QUOTE)", () => {
    const analysis = liveTradeAnalysis();
    const r = engine(liveDepthFor(analysis, M.getTime() - 31_000)).processRecommendation(analysis, M);
    assert.equal(r.created, false);
    assert.match(r.reason, /^DEPTH_QUOTE_REJECTED: .* STALE_QUOTE$/);
  });

  it("accepts a book aged 5 to 30 seconds and records LOW_FRESHNESS on the trade", () => {
    const analysis = liveTradeAnalysis();
    const r = engine(liveDepthFor(analysis, M.getTime() - 10_000)).processRecommendation(analysis, M);
    assert.equal(r.created, true, r.reason);
    assert.equal(r.trade!.entryFreshnessFlag, "LOW_FRESHNESS");
  });

  it("the telemetry survives a JSON round trip, which is how the ledger writes trades", () => {
    const analysis = liveTradeAnalysis();
    const r = engine(liveDepthFor(analysis, M.getTime() - 1_200)).processRecommendation(analysis, M);
    assert.equal(r.created, true, r.reason);
    const back = JSON.parse(JSON.stringify(r.trade)) as { entryQuoteAgeMs: number; entrySpreadPct: number };
    assert.equal(back.entryQuoteAgeMs, 1_200);
  });
});
