import { liveDepthAt } from "../testFixtures/liveDepth.ts";
// Regression: a live PAPER_CYCLE trade must move /readiness from excluded to costed, and the monitor must not close it first.
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { mockSnapshotTradeInputs } from "../testFixtures/mockSnapshotTradeInputs.ts";
import type { Snapshot } from "../types.ts";

const MIDDAY = new Date("2099-01-05T06:30:00.000Z");
let dir: string;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "readiness-live-"));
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

function liveSnapshot(now: Date): Snapshot {
  const s = mockSnapshotTradeInputs("nifty", now);
  const sources = Object.fromEntries(Object.keys(s.sources).map((k) => [k, { source: "LIVE", provider: "UPSTOX" }]));
  return { ...s, sources, breadth: s.breadth ? { ...s.breadth, status: "LIVE" } : s.breadth } as Snapshot;
}

describe("live PAPER_CYCLE trade reaches readiness as a costed record", () => {
  it("open -> monitor leaves it alone -> close -> sync moves costed 0 to 1, with no exclusion", async () => {
    const store = await import("./paperOpportunityStore.ts");
    const { createPaperOpportunity, evaluatePaperOpportunity } = await import("./paperOpportunityMonitor.ts");
    const { setOpenSnapshotProviderForTests } = await import("./paperOpenDeps.ts");
    const { runOpenFlow } = await import("./paperOpportunityOpenFlow.ts");
    const { getPaperTradingEngine } = await import("./paperStore.ts");
    const { buildStrategyReadiness } = await import("./strategyReadiness.ts");
    const { syncLinkedOpportunities } = await import("./paperOpportunitySync.ts");
    const { PaperTradingEngine } = await import("../paperEngine.ts");
    const g = globalThis as unknown as { __upstoxPaperEngine?: unknown };
    g.__upstoxPaperEngine = new PaperTradingEngine({ accountCapital: 10_000_000 }, { allowMock: false, depthSource: liveDepthAt(MIDDAY.getTime()) });

    const snapshot = liveSnapshot(MIDDAY);
    const opp = createPaperOpportunity({
      instrumentType: "OPTION", underlying: "NIFTY", symbol: null, instrumentKey: "NSE_FO|12345", optionType: "CE",
      strike: snapshot.spot ?? 22100, expiry: "2099-12-31T15:30:00.000Z", strategyType: "LONG_CALL", direction: "BULLISH",
      entry: 100, stop: 60, target1: 160, target2: 200, spotAtEntry: snapshot.spot ?? 22050, iv: 15, delta: 0.45,
      oi: 50000, volume: 10000, spread: 2, score: 70, confidence: 70, grade: "A", signalAgreement: 5, regime: "NORMAL",
      eventRisk: null, reasons: ["regression"], strategyVersion: "20.1", source: "LIVE", provenance: "LIVE_COLLECTOR",
    } as never);
    store.savePaperOpportunity(opp);

    const nifty = () => buildStrategyReadiness(store.listPaperOpportunities(), {
      costedTrades: getPaperTradingEngine().getTrades(), requireCostedLedger: true,
    }).find((r) => r.strategy === "NIFTY_OPTIONS")!;

    // Before the trade: the record is excluded as still open.
    assert.equal(nifty().costedLedgerRecords, 0);
    assert.equal(nifty().exclusionReasons.still_open, 1);

    setOpenSnapshotProviderForTests(async () => snapshot, () => MIDDAY);
    try {
      const res = await runOpenFlow(opp.id);
      const body = (await res.json()) as { code: string; tradeId?: string };
      assert.equal(body.code, "OPENED");
      const tradeId = body.tradeId!;

      // The monitor must not exit a linked opportunity on its own quote, even past Target 1.
      const linked = store.getPaperOpportunity(opp.id)!;
      const monitor = evaluatePaperOpportunity(linked, { currentPrice: 170, source: "LIVE", timestamp: MIDDAY.toISOString() });
      assert.equal(monitor.transitioned, false);
      assert.equal(store.getPaperOpportunity(opp.id)?.status, "OPEN");

      // The trade closes through the engine, with costs; sync mirrors it onto the opportunity.
      const engine = getPaperTradingEngine();
      const open = engine.getTrades().find((t) => t.id === tradeId)!;
      const closed = engine.closeTrade(open, "TARGET_HIT", snapshot, new Date(MIDDAY.getTime() + 60 * 60_000));
      assert.equal(closed.status, "TARGET_HIT");
      assert.equal(syncLinkedOpportunities(), 1);
      assert.equal(syncLinkedOpportunities(), 0, "idempotent");

      const after = nifty();
      assert.equal(after.costedLedgerRecords, 1, "costed ledger trades goes from 0 to 1");
      assert.equal(after.exclusionReasons.still_open, 0);
      assert.equal(after.linkageErrors, 0, "no record is unlinked");
    } finally {
      setOpenSnapshotProviderForTests(null);
      delete g.__upstoxPaperEngine;
    }
  });
});
