import { seedLiveBooks } from "../testFixtures/liveDepth.ts";
// End-to-end: runOpenFlow -> deadline sweep -> sync -> reconcile -> reload from disk -> /readiness evaluation.
// Opportunities use the flat-file store (PAPER_OPPORTUNITY_DIR is set, so the production SQLite index is not used).
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { mockSnapshotTradeInputs } from "../testFixtures/mockSnapshotTradeInputs.ts";
import type { Snapshot } from "../types.ts";
import type { PaperTrade } from "../paperTypes.ts";

const g = globalThis as unknown as { __upstoxPaperEngine?: unknown };
const OPEN_AT = new Date("2099-01-05T06:30:00.000Z"); // 12:00 IST
const SWEEP_AT = new Date("2099-01-05T07:50:00.000Z"); // 13:20 IST: 80 minutes after entry
const SQUARE_OFF_AT = new Date("2099-01-05T09:50:00.000Z"); // 15:20 IST: past the NSE 15:15 square-off
const EXPIRY_AT = new Date("2099-01-05T09:00:00.000Z"); // 14:30 IST on the expiry day used below
const MCX_SQUARE_OFF_AT = new Date("2099-01-05T17:50:00.000Z"); // 23:20 IST: past the MCX 23:15 square-off

function liveSnapshot(now: Date): Snapshot {
  const s = mockSnapshotTradeInputs("nifty", now);
  const sources = Object.fromEntries(Object.keys(s.sources).map((k) => [k, { source: "LIVE", provider: "UPSTOX" }]));
  return { ...s, sources, breadth: s.breadth ? { ...s.breadth, status: "LIVE" } : s.breadth } as Snapshot;
}

// An option signal as the collector stores it, stamped at `at`.
async function signal(underlying: "NIFTY" | "CRUDEOIL", at: Date, overrides: Record<string, unknown> = {}) {
  const { createPaperOpportunity } = await import("./paperOpportunityMonitor.ts");
  const store = await import("./paperOpportunityStore.ts");
  const opp = createPaperOpportunity({
    instrumentType: "OPTION", underlying, symbol: null,
    instrumentKey: underlying === "NIFTY" ? "NSE_FO|12345" : "MCX_FO|99",
    optionType: "CE", strike: underlying === "NIFTY" ? 22100 : 6000, expiry: "2099-12-31T15:30:00.000Z",
    strategyType: "LONG_CALL", direction: "BULLISH", entry: 100, stop: 60, target1: 160, target2: 200,
    spotAtEntry: 22050, iv: 15, delta: 0.45, oi: 50000, volume: 10000, spread: 2, score: 70, confidence: 70, grade: "A",
    signalAgreement: 5, regime: "NORMAL", eventRisk: null, reasons: ["test"], strategyVersion: "20.1",
    source: "LIVE", provenance: "LIVE_COLLECTOR",
  } as never);
  const stamped = { ...opp, createdAt: at.toISOString(), openedAt: at.toISOString(), ...overrides };
  store.savePaperOpportunity(stamped as typeof opp);
  return stamped as typeof opp;
}

async function readinessOf(costedTrades: PaperTrade[]) {
  const { buildStrategyReadiness } = await import("./strategyReadiness.ts");
  const store = await import("./paperOpportunityStore.ts");
  // Mirrors the /readiness route: every trade stays linkable, opportunities are the evaluated records.
  return buildStrategyReadiness(store.listPaperOpportunities(), { costedTrades, requireCostedLedger: true });
}

describe("open -> sweep -> sync -> reconcile -> reload -> readiness", () => {
  let dir: string;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "intraday-reconcile-"));
    process.env.PAPER_OPPORTUNITY_DIR = path.join(dir, "opps");
    process.env.PAPER_TRADES_DIR = path.join(dir, "trades");
    process.env.COLLECTION_LOG_DIR = path.join(dir, "logs");
    process.env.ACCOUNT_CAPITAL = "10000000"; // large enough that the 1% risk limit allows one whole lot
    delete g.__upstoxPaperEngine; // the next getPaperTradingEngine() loads from, and saves to, PAPER_TRADES_DIR
  });
  after(() => {
    delete process.env.PAPER_OPPORTUNITY_DIR;
    delete process.env.PAPER_TRADES_DIR;
    delete process.env.COLLECTION_LOG_DIR;
    delete process.env.ACCOUNT_CAPITAL;
    delete g.__upstoxPaperEngine;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("costs each opened trade once, closes stuck option rows unpriced, and keeps both after a reload", async () => {
    const { runOpenFlow } = await import("./paperOpportunityOpenFlow.ts");
    const { setOpenSnapshotProviderForTests } = await import("./paperOpenDeps.ts");
    const { getPaperTradingEngine } = await import("./paperStore.ts");
    const { reconcileOptionOpportunities, syncLinkedOpportunities } = await import("./paperOpportunitySync.ts");
    const store = await import("./paperOpportunityStore.ts");
    const engine = getPaperTradingEngine();

    // A: opened through runOpenFlow at 12:00 IST.
    const a = await signal("NIFTY", OPEN_AT);
    const snapshot = liveSnapshot(OPEN_AT);
    setOpenSnapshotProviderForTests(async () => snapshot, () => OPEN_AT);
    let tradeId = "";
    try {
      seedLiveBooks(snapshot, OPEN_AT.getTime());
      const res = await runOpenFlow(a.id);
      const body = (await res.json()) as { code: string; tradeId?: string };
      assert.equal(body.code, "OPENED", JSON.stringify(body));
      tradeId = body.tradeId!;
    } finally {
      setOpenSnapshotProviderForTests(null);
    }
    // B: an unopened NIFTY signal. C: linked to a trade the ledger does not hold. D: an unopened MCX signal.
    const b = await signal("NIFTY", OPEN_AT);
    const c = await signal("NIFTY", OPEN_AT, { openedPaperTradeId: "pt_missing_from_ledger" });
    const d = await signal("CRUDEOIL", OPEN_AT);

    // The reported symptom before any deadline: nothing costed, every open row counted as still_open.
    const before = await readinessOf(engine.getTrades());
    const nBefore = before.find((r) => r.strategy === "NIFTY_OPTIONS")!;
    const mBefore = before.find((r) => r.strategy === "MCX_CRUDEOIL")!;
    assert.equal(nBefore.costedLedgerRecords, 0);
    assert.equal(nBefore.exclusionReasons.still_open, 3);
    assert.equal(mBefore.exclusionReasons.still_open, 1);

    // 13:20 IST: the sweep closes A at the 45-minute deadline; sync mirrors it; reconcile closes C (its trade is missing).
    // B and D have no position and are not yet at their square-off.
    assert.equal(engine.closeDeadlineTrades(SWEEP_AT).closed, 1);
    assert.equal(syncLinkedOpportunities(), 1);
    assert.equal(reconcileOptionOpportunities(SWEEP_AT), 1);
    const status = (id: string) => store.getPaperOpportunity(id)!.status;
    assert.deepEqual([status(a.id), status(b.id), status(c.id), status(d.id)], ["TIME_EXIT_45M", "OPEN", "EOD_UNPRICED", "OPEN"]);

    // 15:20 IST: B reaches the NSE square-off. D (MCX) stays open until 23:15.
    assert.equal(reconcileOptionOpportunities(SQUARE_OFF_AT), 1);
    assert.equal(status(b.id), "EOD_UNPRICED");
    assert.equal(status(d.id), "OPEN");
    // 23:20 IST: D reaches the MCX square-off.
    assert.equal(reconcileOptionOpportunities(MCX_SQUARE_OFF_AT), 1);
    assert.equal(status(d.id), "EOD_UNPRICED");

    // Restart: reload the ledger and opportunities from disk.
    delete g.__upstoxPaperEngine;
    const reloaded = getPaperTradingEngine();
    const closed = reloaded.getTrades().find((t) => t.id === tradeId)!;
    assert.deepEqual([closed.status, closed.exitReason], ["CLOSED", "TIME_EXIT_45M"]);
    assert.ok(closed.transactionCosts && closed.transactionCosts.totalCosts > 0, "the closed trade carries its costs");
    assert.equal(store.getPaperOpportunity(a.id)!.openedPaperTradeId, tradeId, "the link survives the reload");

    // Readiness after the reload. The sweep exited A at the last mark, which is not a verified quote, so A is stale_exit_mark.
    // B closed unpriced. C links to a trade the ledger does not hold: a linkage defect that blocks the verdict.
    const after = await readinessOf(reloaded.getTrades());
    const nifty = after.find((r) => r.strategy === "NIFTY_OPTIONS")!;
    const crude = after.find((r) => r.strategy === "MCX_CRUDEOIL")!;
    assert.equal(nifty.costedLedgerRecords, 0);
    assert.equal(nifty.exclusionReasons.stale_exit_mark, 1, "A exited at the 45-minute mark on the last known price");
    assert.equal(nifty.exclusionReasons.still_open, 0);
    assert.equal(nifty.exclusionReasons.unpriced, 1, "B is closed unpriced");
    assert.equal(nifty.exclusionReasons.trade_missing, 1, "C links to a trade the ledger does not hold");
    assert.equal(nifty.linkageErrors, 1);
    assert.equal(crude.costedLedgerRecords, 0);
    assert.equal(crude.exclusionReasons.still_open, 0);
    assert.equal(crude.linkageErrors, 0);
    assert.equal(crude.exclusionReasons.unpriced, 1, "D is closed unpriced");
  });
});

describe("reconcile never closes a linked row when the ledger is not authoritative", () => {
  let dir: string;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "intraday-reconcile-guard-"));
    process.env.PAPER_OPPORTUNITY_DIR = path.join(dir, "opps");
    process.env.PAPER_TRADES_DIR = path.join(dir, "trades");
    process.env.COLLECTION_LOG_DIR = path.join(dir, "logs");
    process.env.ACCOUNT_CAPITAL = "10000000"; // large enough that the 1% risk limit allows one whole lot
  });
  after(() => {
    delete process.env.PAPER_OPPORTUNITY_DIR;
    delete process.env.PAPER_TRADES_DIR;
    delete process.env.COLLECTION_LOG_DIR;
    delete process.env.ACCOUNT_CAPITAL;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("closes the unopened signal and leaves the linked one open when the trade list is unknown", async () => {
    const { closeStalePaperOptionOpportunities } = await import("./paperOpportunitySync.ts");
    const store = await import("./paperOpportunityStore.ts");
    const linked = await signal("NIFTY", OPEN_AT, { openedPaperTradeId: "pt_elsewhere" });
    const free = await signal("NIFTY", OPEN_AT);
    assert.equal(closeStalePaperOptionOpportunities(SQUARE_OFF_AT, null), 1);
    assert.equal(store.getPaperOpportunity(linked.id)!.status, "OPEN");
    assert.equal(store.getPaperOpportunity(free.id)!.status, "EOD_UNPRICED");
  });

  it("closes an exec-v1.2 signal that expires today once it is past 14:30 IST, and leaves an exec-v1.1 signal open", async () => {
    const { closeStalePaperOptionOpportunities } = await import("./paperOpportunitySync.ts");
    const store = await import("./paperOpportunityStore.ts");
    const v12 = await signal("NIFTY", OPEN_AT, { expiry: "2099-01-05", filterVersion: "exec-v1.2 (2026-12-12)" });
    const v11 = await signal("NIFTY", OPEN_AT, { expiry: "2099-01-05", filterVersion: "exec-v1.1 (2026-12-10)" });
    closeStalePaperOptionOpportunities(EXPIRY_AT, null);
    assert.equal(store.getPaperOpportunity(v12.id)!.status, "EOD_UNPRICED");
    assert.equal(store.getPaperOpportunity(v11.id)!.status, "OPEN");
  });
});
