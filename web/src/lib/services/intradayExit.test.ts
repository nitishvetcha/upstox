import { liveDepthAt } from "../testFixtures/liveDepth.ts";
// Intraday option exits: 45-minute theta time-exit, hard session square-off (NSE 15:15 IST, MCX 23:15 IST), costed sync.
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { mockSnapshotTradeInputs } from "../testFixtures/mockSnapshotTradeInputs.ts";
import type { Snapshot } from "../types.ts";
import { intradayTimeExit } from "../paperEngine.ts";

const MIDDAY = new Date("2099-01-05T06:30:00.000Z"); // 12:00 IST
const ist = (hhmm: string, day = "2099-01-05") => new Date(`${day}T${hhmm}:00+05:30`);

describe("intradayTimeExit (pure)", () => {
  const nse = { index: "NIFTY", entryTimestamp: ist("10:00").toISOString() };
  it("holds a trade until 45 minutes after entry", () => {
    assert.equal(intradayTimeExit(nse, ist("10:44")), null);
    assert.equal(intradayTimeExit(nse, ist("10:45")), "TIME_EXIT_45M");
  });
  it("square-offs NSE index options at 15:15 IST", () => {
    assert.equal(intradayTimeExit(nse, ist("15:14")), "TIME_EXIT_45M");
    assert.equal(intradayTimeExit(nse, ist("15:15")), "EOD_SQUARE_OFF");
  });
  it("square-offs MCX options at 23:15 IST, not 15:15", () => {
    const mcx = { index: "GOLDM", entryTimestamp: ist("14:30").toISOString() };
    assert.equal(intradayTimeExit(mcx, ist("15:20")), "TIME_EXIT_45M");
    assert.equal(intradayTimeExit(mcx, ist("23:14")), "TIME_EXIT_45M");
    assert.equal(intradayTimeExit(mcx, ist("23:15")), "EOD_SQUARE_OFF");
  });
  it("never carries a trade into the next IST day", () => {
    assert.equal(intradayTimeExit(nse, ist("09:30", "2099-01-06")), "EOD_SQUARE_OFF");
  });
  it("does nothing without an entry timestamp", () => {
    assert.equal(intradayTimeExit({ index: "NIFTY", entryTimestamp: null }, ist("15:30")), null);
  });
});

describe("intraday exits through the engine and /readiness", () => {
  let dir: string;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "intraday-exit-"));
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

  async function openLiveNiftyTrade(openedAt: Date) {
    const store = await import("./paperOpportunityStore.ts");
    const { createPaperOpportunity } = await import("./paperOpportunityMonitor.ts");
    const { setOpenSnapshotProviderForTests } = await import("./paperOpenDeps.ts");
    const { runOpenFlow } = await import("./paperOpportunityOpenFlow.ts");
    const { getPaperTradingEngine } = await import("./paperStore.ts");
    const { PaperTradingEngine } = await import("../paperEngine.ts");
    const g = globalThis as unknown as { __upstoxPaperEngine?: unknown };
    g.__upstoxPaperEngine = new PaperTradingEngine({ accountCapital: 10_000_000 }, { allowMock: false, depthSource: liveDepthAt(MIDDAY.getTime()) });
    const snapshot = liveSnapshot(openedAt);
    const opp = createPaperOpportunity({
      instrumentType: "OPTION", underlying: "NIFTY", symbol: null, instrumentKey: "NSE_FO|12345", optionType: "CE",
      strike: snapshot.spot ?? 22100, expiry: "2099-12-31T15:30:00.000Z", strategyType: "LONG_CALL", direction: "BULLISH",
      entry: 100, stop: 60, target1: 160, target2: 200, spotAtEntry: snapshot.spot ?? 22050, iv: 15, delta: 0.45,
      oi: 50000, volume: 10000, spread: 2, score: 70, confidence: 70, grade: "A", signalAgreement: 5, regime: "NORMAL",
      eventRisk: null, reasons: ["intraday"], strategyVersion: "20.1", source: "LIVE", provenance: "LIVE_COLLECTOR",
    } as never);
    store.savePaperOpportunity(opp);
    setOpenSnapshotProviderForTests(async () => snapshot, () => openedAt);
    try {
      const res = await runOpenFlow(opp.id);
      const body = (await res.json()) as { code: string; tradeId?: string };
      assert.equal(body.code, "OPENED");
      // Keep stop and target out of reach, so only the time rules can close the trade.
      const trade = getPaperTradingEngine().getTrades().find((t) => t.id === body.tradeId)!;
      trade.target1 = 1e9;
      trade.stopLoss = -1e9;
      return { opp, trade, engine: getPaperTradingEngine(), store, cleanup: () => { setOpenSnapshotProviderForTests(null); delete g.__upstoxPaperEngine; } };
    } catch (e) {
      setOpenSnapshotProviderForTests(null);
      delete g.__upstoxPaperEngine;
      throw e;
    }
  }

  it("closes at 45 minutes with TIME_EXIT_45M, full costs, and syncs to a costed /readiness record", async () => {
    const { opp, trade, engine, store, cleanup } = await openLiveNiftyTrade(MIDDAY);
    try {
      const { buildStrategyReadiness } = await import("./strategyReadiness.ts");
      const { syncLinkedOpportunities } = await import("./paperOpportunitySync.ts");
      const before44 = new Date(MIDDAY.getTime() + 30 * 60_000);
      engine.evaluateOpenTrades(liveSnapshot(before44), before44);
      assert.equal(engine.getTrades().find((t) => t.id === trade.id)?.status, "OPEN", "still open before 45 minutes");

      const at46 = new Date(MIDDAY.getTime() + 46 * 60_000);
      engine.evaluateOpenTrades(liveSnapshot(at46), at46);
      const closed = engine.getTrades().find((t) => t.id === trade.id)!;
      assert.equal(closed.status, "CLOSED");
      assert.equal(closed.exitReason, "TIME_EXIT_45M");
      assert.ok(closed.transactionCosts && closed.transactionCosts.totalCosts > 0, "full costs applied");

      assert.equal(syncLinkedOpportunities(), 1);
      assert.equal(store.getPaperOpportunity(opp.id)?.status, "TIME_EXIT_45M", "a 45-minute exit keeps its own status, not EOD_EXIT");
      const report = buildStrategyReadiness([store.getPaperOpportunity(opp.id)!], { costedTrades: [closed] }).find((r) => r.strategy === "NIFTY_OPTIONS")!;
      assert.equal(report.costedLedgerRecords, 1);
      assert.equal(report.exclusionReasons.still_open, 0);
    } finally {
      cleanup();
    }
  });

  it("square-offs at 15:15 IST with EOD_SQUARE_OFF, even inside the 45-minute window", async () => {
    const { trade, engine, cleanup } = await openLiveNiftyTrade(MIDDAY);
    try {
      const at1516 = ist("15:16");
      engine.evaluateOpenTrades(liveSnapshot(at1516), at1516);
      const closed = engine.getTrades().find((t) => t.id === trade.id)!;
      assert.equal(closed.status, "CLOSED");
      assert.equal(closed.exitReason, "EOD_SQUARE_OFF");
    } finally {
      cleanup();
    }
  });

  it("leaves swing-v1 equity trades untouched by the intraday rules", async () => {
    const { trade, engine, cleanup } = await openLiveNiftyTrade(MIDDAY);
    try {
      trade.instrumentType = "STOCK";
      trade.strategy = "Swing-V1 Mode B";
      const at46 = new Date(MIDDAY.getTime() + 46 * 60_000);
      engine.evaluateOpenTrades(liveSnapshot(at46), at46);
      assert.equal(engine.getTrades().find((t) => t.id === trade.id)?.status, "OPEN");
    } finally {
      cleanup();
    }
  });
});
