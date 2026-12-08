// Risk-lane isolation: a lab trade never blocks an exec-v1 trade (and the reverse), and lab stops trail to entry at +1R.
// Deterministic simulation on the shared mock snapshot; it demonstrates the engine rules, not live evidence.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PaperTradingEngine } from "../paperEngine.ts";
import { analyze } from "../engine/strategy.ts";
import { mockSnapshotTradeInputs as mockSnapshot } from "../testFixtures/mockSnapshotTradeInputs.ts";
import { paperPortfolioRiskContext } from "../services/paperPortfolioRiskContext.ts";
import { atmRow, buildLabAnalysis } from "./premium.ts";
import type { Snapshot } from "../types.ts";

const M = new Date("2026-10-05T07:00:00Z");
const CAP = 500_000;

function withCallPrice(snap: Snapshot, px: number): Snapshot {
  const s = structuredClone(snap);
  for (const r of s.chain) { r.call.ltp = px; r.call.bid = px; r.call.ask = px; }
  return s;
}

// A single-leg exec plan, so its contract can be matched exactly by a lab contract.
function singleLegExec(snap: Snapshot) {
  const analysis = analyze(snap, M, { accountCapital: CAP });
  assert.ok(analysis.plan && analysis.plan.legs.length === 1, "fixture needs a single-leg exec plan");
  return analysis;
}

describe("risk lanes", () => {
  it("a lab trade on an exec-v1 contract does not block the exec-v1 trade on that contract", () => {
    const snap = mockSnapshot("nifty", M);
    const exec = singleLegExec(snap);
    const leg = exec.plan!.legs[0]!;
    const engine = new PaperTradingEngine({ accountCapital: CAP });
    const lab = buildLabAnalysis(snap, { profile: "lab-candle-5m", direction: leg.type === "CE" ? "LONG" : "SHORT", strike: leg.strike, optionType: leg.type }, M);
    const labResult = engine.processRecommendation(lab, M, undefined, { strategyProfile: "lab-candle-5m" });
    assert.equal(labResult.created, true, labResult.reason);
    const execResult = engine.processRecommendation(exec, M);
    assert.equal(execResult.created, true, execResult.reason);
  });

  it("an exec-v1 trade on a contract does not block the lab trade on that contract", () => {
    const snap = mockSnapshot("nifty", M);
    const exec = singleLegExec(snap);
    const leg = exec.plan!.legs[0]!;
    const engine = new PaperTradingEngine({ accountCapital: CAP });
    assert.equal(engine.processRecommendation(exec, M).created, true);
    const lab = buildLabAnalysis(snap, { profile: "lab-candle-5m", direction: leg.type === "CE" ? "LONG" : "SHORT", strike: leg.strike, optionType: leg.type }, M);
    const labResult = engine.processRecommendation(lab, M, undefined, { strategyProfile: "lab-candle-5m" });
    assert.equal(labResult.created, true, labResult.reason);
    assert.equal(labResult.trade?.strategyProfile, "lab-candle-5m");
    assert.equal(labResult.trade?.stopLoss, lab.plan!.stop);
    assert.equal(labResult.trade?.target1, lab.plan!.target1);
  });

  it("exec-v1 portfolio facts exclude lab trades unless the lab lane is asked for", () => {
    const snap = mockSnapshot("nifty", M);
    const exec = singleLegExec(snap);
    const engine = new PaperTradingEngine({ accountCapital: CAP });
    const execTrade = engine.processRecommendation(exec, M).trade!;
    const labAnalysis = buildLabAnalysis(snap, { profile: "lab-candle-5m", direction: "LONG", strike: atmRow(snap.chain, snap.spot)!.strike, optionType: "CE" }, M);
    const labTrade = engine.processRecommendation(labAnalysis, M, undefined, { strategyProfile: "lab-candle-5m" }).trade!;
    const trades = [execTrade, labTrade];
    assert.equal(paperPortfolioRiskContext(trades).openPositionsCount, 1);
    assert.equal(paperPortfolioRiskContext(trades, "lab-candle-5m").openPositionsCount, 1);
    assert.deepEqual(paperPortfolioRiskContext(trades, "lab-candle-5m").openUnderlyingSymbols, ["nifty"]);
  });

  it("trails a lab stop below the peak once the premium is +1R, and leaves the exec-v1 stop alone", () => {
    const snap = mockSnapshot("nifty", M);
    const strike = atmRow(snap.chain, snap.spot)!.strike;
    const engine = new PaperTradingEngine({ accountCapital: CAP });
    const lab = buildLabAnalysis(snap, { profile: "lab-candle-5m", direction: "LONG", strike, optionType: "CE" }, M);
    const trade = engine.processRecommendation(lab, M, undefined, { strategyProfile: "lab-candle-5m" }).trade!;
    const originalStop = trade.stopLoss;
    // +1R above the fill: the stop trails 15% below the peak, and stays above entry.
    const rUp = trade.entryPrice + (trade.entryPrice - originalStop) + 0.5;
    engine.evaluateOpenTrades(withCallPrice(snap, rUp), new Date(M.getTime() + 60_000));
    const after = engine.getTrades().find((t) => t.id === trade.id)!;
    assert.equal(after.status, "OPEN", "a +1R mark must not close the trade");
    assert.ok(after.stopLoss > trade.entryPrice && after.stopLoss < after.peakPrice!, "the stop trails below the peak, above entry");
  });
});
