import { liveDepthAt } from "../testFixtures/liveDepth.ts";
// Mandatory intraday deadlines close an option trade even when its live quote is missing, so no trade stays
// OPEN past its 45-minute or square-off time. Also: a second open of the same contract is refused.
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { mockSnapshotTradeInputs } from "../testFixtures/mockSnapshotTradeInputs.ts";
import type { Snapshot } from "../types.ts";

const MIDDAY = new Date("2099-01-05T06:30:00.000Z"); // 12:00 IST
const ist = (hhmm: string) => new Date(`2099-01-05T${hhmm}:00+05:30`);

describe("intraday deadline closes without a live quote", () => {
  let dir: string;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "deadline-close-"));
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

  async function openTrade(openedAt: Date) {
    const store = await import("./paperOpportunityStore.ts");
    const { createPaperOpportunity } = await import("./paperOpportunityMonitor.ts");
    const { setOpenSnapshotProviderForTests } = await import("./paperOpenDeps.ts");
    const { runOpenFlow } = await import("./paperOpportunityOpenFlow.ts");
    const { getPaperTradingEngine } = await import("./paperStore.ts");
    const { PaperTradingEngine } = await import("../paperEngine.ts");
    const g = globalThis as unknown as { __upstoxPaperEngine?: unknown };
    g.__upstoxPaperEngine = new PaperTradingEngine({ accountCapital: 10_000_000 }, { allowMock: false, depthSource: liveDepthAt(Date.parse("2099-01-05T03:30:00Z")) });
    const snapshot = liveSnapshot(openedAt);
    const newOpp = () => createPaperOpportunity({
      instrumentType: "OPTION", underlying: "NIFTY", symbol: null, instrumentKey: "NSE_FO|12345", optionType: "CE",
      strike: snapshot.spot ?? 22100, expiry: "2099-12-31T15:30:00.000Z", strategyType: "LONG_CALL", direction: "BULLISH",
      entry: 100, stop: 60, target1: 160, target2: 200, spotAtEntry: snapshot.spot ?? 22050, iv: 15, delta: 0.45,
      oi: 50000, volume: 10000, spread: 2, score: 70, confidence: 70, grade: "A", signalAgreement: 5, regime: "NORMAL",
      eventRisk: null, reasons: ["intraday"], strategyVersion: "20.1", source: "LIVE", provenance: "LIVE_COLLECTOR",
    } as never);
    const opp = newOpp();
    store.savePaperOpportunity(opp);
    setOpenSnapshotProviderForTests(async () => snapshot, () => openedAt);
    const res = await runOpenFlow(opp.id);
    const body = (await res.json()) as { code: string; tradeId?: string };
    assert.equal(body.code, "OPENED");
    const trade = getPaperTradingEngine().getTrades().find((t) => t.id === body.tradeId)!;
    trade.target1 = 1e9;
    trade.stopLoss = -1e9;
    return {
      opp, trade, snapshot, engine: getPaperTradingEngine(), store, newOpp, runOpenFlow,
      cleanup: () => { setOpenSnapshotProviderForTests(null); delete g.__upstoxPaperEngine; },
    };
  }

  it("closes at 45 minutes when the strike has rotated out of the chain (no live quote)", async () => {
    const { trade, snapshot, engine, cleanup } = await openTrade(MIDDAY);
    try {
      const strike = trade.legs[0]!.strike;
      const missing: Snapshot = { ...snapshot, chain: snapshot.chain.filter((r) => r.strike !== strike) };
      const at1230 = ist("12:30");
      engine.evaluateOpenTrades(missing, at1230);
      assert.equal(engine.getTrades().find((t) => t.id === trade.id)?.status, "OPEN", "still open before the deadline");

      const at1246 = ist("12:46");
      engine.evaluateOpenTrades(missing, at1246);
      const closed = engine.getTrades().find((t) => t.id === trade.id)!;
      assert.equal(closed.status, "CLOSED");
      assert.equal(closed.exitReason, "TIME_EXIT_45M");
      assert.equal(typeof closed.exitPrice, "number", "closed at the last known mark");
      assert.ok(closed.transactionCosts && closed.transactionCosts.totalCosts > 0, "standard costs applied");
    } finally {
      cleanup();
    }
  });

  it("closes at the square-off when the chain expiry no longer matches the trade", async () => {
    const { trade, snapshot, engine, cleanup } = await openTrade(ist("11:00"));
    try {
      const otherExpiry: Snapshot = { ...snapshot, expiry: "2100-01-07T15:30:00.000Z" };
      engine.evaluateOpenTrades(otherExpiry, ist("15:16"));
      const closed = engine.getTrades().find((t) => t.id === trade.id)!;
      assert.equal(closed.status, "CLOSED");
      assert.equal(closed.exitReason, "EOD_SQUARE_OFF");
    } finally {
      cleanup();
    }
  });

  it("closes an open trade that received no snapshot at all, through the reconciliation pass", async () => {
    const { trade, engine, cleanup } = await openTrade(MIDDAY);
    try {
      assert.equal(engine.closeDeadlineTrades(ist("12:30")).closed, 0, "nothing is due before 45 minutes");
      assert.equal(engine.closeDeadlineTrades(ist("12:46")).closed, 1);
      const closed = engine.getTrades().find((t) => t.id === trade.id)!;
      assert.equal(closed.status, "CLOSED");
      assert.equal(closed.exitReason, "TIME_EXIT_45M");
    } finally {
      cleanup();
    }
  });

  it("does not close early: a missing quote before the deadline still holds the trade", async () => {
    const { trade, snapshot, engine, cleanup } = await openTrade(MIDDAY);
    try {
      const strike = trade.legs[0]!.strike;
      const missing: Snapshot = { ...snapshot, chain: snapshot.chain.filter((r) => r.strike !== strike) };
      engine.evaluateOpenTrades(missing, ist("12:30"));
      const held = engine.getTrades().find((t) => t.id === trade.id)!;
      assert.equal(held.status, "OPEN");
      assert.equal(held.monitoring?.status, "STALE_QUOTES");
    } finally {
      cleanup();
    }
  });

  it("refuses a second open of the same contract, even under a different strategy label", async () => {
    const { trade, snapshot, engine, newOpp, runOpenFlow, store, cleanup } = await openTrade(MIDDAY);
    try {
      // Relabel the open position so the same-strategy check cannot be the one that blocks the second open.
      trade.strategy = "RELABELLED_LONG_CALL" as typeof trade.strategy;
      const second = newOpp();
      store.savePaperOpportunity(second);
      const { setOpenSnapshotProviderForTests } = await import("./paperOpenDeps.ts");
      setOpenSnapshotProviderForTests(async () => snapshot, () => MIDDAY);
      const res = await runOpenFlow(second.id);
      const body = (await res.json()) as { code: string };
      assert.notEqual(body.code, "OPENED");
      const openSameContract = engine.getTrades().filter((t) => t.status === "OPEN" && t.legs[0]!.strike === trade.legs[0]!.strike);
      assert.equal(openSameContract.length, 1, "exactly one open position for the contract");
    } finally {
      cleanup();
    }
  });

  it("a deadline-closed trade is excluded from /readiness as stale_exit_mark: the sweep exits at the last mark, not a verified quote", async () => {
    const { trade, opp, engine, cleanup } = await openTrade(MIDDAY);
    try {
      assert.equal(engine.closeDeadlineTrades(ist("12:46")).closed, 1);
      // The paper cycle syncs linked opportunities after closing trades. Readiness reads the synced status.
      const { syncLinkedOpportunities } = await import("./paperOpportunitySync.ts");
      assert.equal(syncLinkedOpportunities(), 1);
      const { buildStrategyReadiness } = await import("./strategyReadiness.ts");
      const closed = engine.getTrades().find((t) => t.id === trade.id)!;
      const fresh = (await import("./paperOpportunityStore.ts")).getPaperOpportunity(opp.id)!;
      const report = buildStrategyReadiness([fresh], { costedTrades: [closed], requireCostedLedger: true })
        .find((r) => r.strategy === "NIFTY_OPTIONS")!;
      assert.equal(report.costedLedgerRecords, 0);
      assert.equal(report.exclusionReasons.stale_exit_mark, 1);
      assert.equal(report.exclusionReasons.still_open, 0);
    } finally {
      cleanup();
    }
  });
});
