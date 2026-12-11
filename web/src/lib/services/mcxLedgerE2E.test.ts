import { liveDepthAt } from "../testFixtures/liveDepth.ts";
// End-to-end MCX ledger path on a mock live GOLDM snapshot: open -> mark -> close -> syncLinkedOpportunities -> readiness.
// Scope: the candidate is supplied directly (the mock chain does not reliably yield an options-engine GOLDM candidate),
// so collect/auto-open selection is covered separately by paperCommodityLedger.test.ts.
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { mockSnapshotTradeInputs } from "../testFixtures/mockSnapshotTradeInputs.ts";
import type { Analysis, Snapshot } from "../types.ts";
import type { ContractOpportunity } from "../engine/opportunityEngine.ts";
import { toPaperAnalysis } from "./paperCommodityAdapter.ts";
import { MCX_FO_PROFILE, configForAsset } from "./transactionCosts.ts";

const MIDDAY = new Date("2099-01-05T06:30:00.000Z");
let dir: string;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcx-e2e-"));
  process.env.PAPER_OPPORTUNITY_DIR = path.join(dir, "opps");
  process.env.PAPER_TRADES_DIR = path.join(dir, "trades");
  process.env.COLLECTION_LOG_DIR = path.join(dir, "logs");
});

after(() => {
  delete process.env.PAPER_OPPORTUNITY_DIR;
  delete process.env.PAPER_TRADES_DIR;
  delete process.env.COLLECTION_LOG_DIR;
  fs.rmSync(dir, { recursive: true, force: true });
});

function liveGoldSnapshot(): Snapshot {
  const s = mockSnapshotTradeInputs("nifty", MIDDAY);
  const sources = Object.fromEntries(Object.keys(s.sources).map((k) => [k, { source: "LIVE", provider: "UPSTOX" }]));
  return { ...s, index: "goldm", sources, breadth: s.breadth ? { ...s.breadth, status: "LIVE" } : s.breadth } as unknown as Snapshot;
}

describe("MCX GOLDM ledger end-to-end", () => {
  it("collects, opens, marks, closes with MCX costs, syncs the opportunity and counts it in readiness", async () => {
    const store = await import("./paperOpportunityStore.ts");
    const { createPaperOpportunity } = await import("./paperOpportunityMonitor.ts");
    const { syncLinkedOpportunities } = await import("./paperOpportunitySync.ts");
    const { buildStrategyReadiness } = await import("./strategyReadiness.ts");
    const { PaperTradingEngine } = await import("../paperEngine.ts");
    const g = globalThis as unknown as { __upstoxPaperEngine?: unknown };
    const engine = new PaperTradingEngine({ accountCapital: 10_000_000 }, { allowMock: false, depthSource: liveDepthAt(MIDDAY.getTime()) });
    g.__upstoxPaperEngine = engine;

    try {
      // 1. collect: an OPTION opportunity for GOLDM is stored.
      const snap = liveGoldSnapshot();
      const row = snap.chain[Math.floor(snap.chain.length / 2)];
      const entry = row.call.ask ?? row.call.ltp ?? 100;
      const opp = createPaperOpportunity({
        instrumentType: "OPTION", underlying: "GOLDM", symbol: null, instrumentKey: "MCX_FO|GOLDM|CE",
        optionType: "CE", strike: row.strike, expiry: "2099-12-31T15:30:00.000Z", strategyType: "LONG_CALL",
        direction: "BULLISH", entry, stop: entry * 0.6, target1: entry * 1.6, target2: entry * 2, spotAtEntry: snap.spot,
        iv: 15, delta: 0.45, oi: 50000, volume: 10000, spread: 2, score: 70, confidence: 70, grade: "A",
        signalAgreement: 5, regime: "NORMAL", eventRisk: null, reasons: ["e2e"], strategyVersion: "20.1",
        source: "LIVE", provenance: "LIVE_COLLECTOR",
      } as never);
      store.savePaperOpportunity(opp);

      // 2. open: quoted-unit sizing on the GOLDM multiplier, then link the trade to the opportunity.
      const candidate = {
        underlying: "GOLDM", strike: row.strike, optionType: "CE", strategyType: "LONG_CALL", expiry: "2099-12-31",
        entry, entryLow: entry * 0.98, entryHigh: entry * 1.02, stop: entry * 0.6, target1: entry * 1.6, target2: entry * 2,
        rr: 1.6, maxLoss: entry * 0.4, maxProfit: null, breakeven: entry, opportunityScore: 70, grade: "A",
      } as unknown as ContractOpportunity;
      const analysis = toPaperAnalysis(snap, candidate, "goldm") as Analysis;
      assert.ok(analysis, "adapter builds a paper analysis for a LONG_CALL");
      const result = engine.processRecommendation(analysis, MIDDAY);
      assert.equal(result.created, true, result.reason);
      const trade = result.trade!;
      assert.equal(trade.quantity % 10, 0, "sized in whole GOLDM quoted units");
      store.updatePaperOpportunity(opp.id, { openedPaperTradeId: trade.id });

      // 3. mark: the open trade is re-evaluated against the same snapshot and stays open (no exit yet).
      engine.evaluateOpenTrades(snap, new Date(MIDDAY.getTime() + 30 * 60_000));
      assert.equal(engine.getTrades().find((t) => t.id === trade.id)?.status, "OPEN");

      // 4. close: MCX statutory costs are applied on exit.
      const cfg = configForAsset("goldm");
      assert.equal(cfg.sttRate, MCX_FO_PROFILE.taxRate);
      const closed = engine.closeTrade(trade, "TARGET_HIT", snap, new Date(MIDDAY.getTime() + 60 * 60_000));
      assert.equal(closed.status, "TARGET_HIT");
      assert.ok(closed.transactionCosts && closed.transactionCosts.totalCosts > 0, "costs recorded on the closed trade");
      assert.ok(closed.realizedPnL !== null && closed.realizedPnL !== undefined);

      // 5. sync: the linked opportunity follows the trade outcome, once.
      assert.equal(syncLinkedOpportunities(), 1);
      assert.equal(store.getPaperOpportunity(opp.id)?.status, "TARGET1_HIT");
      assert.equal(syncLinkedOpportunities(), 0, "a synced opportunity is not synced twice");

      // 6. readiness: the GOLDM bucket counts the costed record; one trade stays quarantined under the 30-trade guard.
      const linked = store.getPaperOpportunity(opp.id)!;
      const report = buildStrategyReadiness([linked], { costedTrades: [closed] }).find((r) => r.strategy === "MCX_GOLDM");
      assert.ok(report, "MCX_GOLDM bucket exists");
      assert.equal(report.costedLedgerRecords, 1);
      assert.equal(report.quarantinedTrades, 1);
      assert.equal(report.completedTrades, 0);
    } finally {
      delete g.__upstoxPaperEngine;
    }
  });
});
