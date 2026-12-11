// Paper engine spread gate: a leg is refused when (ask - bid) / mid > 2.5%, or when the book is crossed (bid > ask).
// Same rule as the collector (executionBlockFor). Deterministic simulation on a mock chain with LIVE sources.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PaperTradingEngine } from "./paperEngine.ts";
import { liveDepthFor } from "./testFixtures/liveDepth.ts";
import { mockSnapshotTradeInputs as mockSnapshot } from "./testFixtures/mockSnapshotTradeInputs.ts";
import { analyze } from "./engine/strategy.ts";
import type { Analysis } from "./types.ts";

const M = new Date("2026-10-05T07:00:00Z"); // Mon 12:30 IST
const CAP = 500_000;

// A TRADE analysis on LIVE sources, so the engine reaches the leg quote checks.
function liveTradeAnalysis(): Analysis {
  const analysis = analyze(mockSnapshot("nifty", M), M, { accountCapital: CAP });
  analysis.snapshot.sources.market = { ...analysis.snapshot.sources.market, source: "LIVE" };
  analysis.snapshot.sources.optionChain = { ...analysis.snapshot.sources.optionChain, source: "LIVE" };
  analysis.status = "TRADE";
  assert.ok(analysis.plan, "the mock chain yields a plan");
  return analysis;
}

// Set the bid and ask of the first planned leg, which is checked before any other.
function setFirstLegBook(analysis: Analysis, bid: number, ask: number): void {
  const leg = analysis.plan!.legs[0];
  const row = analysis.snapshot.chain.find((r) => r.strike === leg.strike);
  assert.ok(row, "the planned strike is on the chain");
  const quote = leg.type === "CE" ? row.call : row.put;
  quote.bid = bid;
  quote.ask = ask;
}

describe("paper engine spread gate (2.5% of mid, crossed books refused)", () => {
  it("refuses a leg whose spread is above 2.5% of mid: 100/104 is 3.92% of mid 102", () => {
    const analysis = liveTradeAnalysis();
    setFirstLegBook(analysis, 100, 104);
    const r = new PaperTradingEngine({ accountCapital: CAP }, { allowMock: false, depthSource: liveDepthFor(analysis, M.getTime()) }).processRecommendation(analysis, M);
    assert.equal(r.created, false);
    assert.match(r.reason, /^EXECUTION_QUALITY_REJECTED: .* spread 3\.92% of mid exceeds 2\.50%/);
  });

  it("refuses a crossed book (bid above ask), whose spread cannot be verified", () => {
    const analysis = liveTradeAnalysis();
    setFirstLegBook(analysis, 102, 100);
    const r = new PaperTradingEngine({ accountCapital: CAP }, { allowMock: false, depthSource: liveDepthFor(analysis, M.getTime()) }).processRecommendation(analysis, M);
    assert.equal(r.created, false);
    assert.match(r.reason, /^EXECUTION_QUALITY_REJECTED: .* spread unverified of mid exceeds 2\.50%/);
  });

  it("does not refuse on spread a leg inside the limit: 100/102 is 1.98% of mid", () => {
    const analysis = liveTradeAnalysis();
    setFirstLegBook(analysis, 100, 102);
    const r = new PaperTradingEngine({ accountCapital: CAP }, { allowMock: false, depthSource: liveDepthFor(analysis, M.getTime()) }).processRecommendation(analysis, M);
    assert.doesNotMatch(r.reason, /spread/);
  });
});
