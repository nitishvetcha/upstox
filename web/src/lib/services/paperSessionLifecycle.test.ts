import { liveDepthAt } from "../testFixtures/liveDepth.ts";
// Full intraday paper session on the real ledger, with a restart in the middle:
//   09:15 IST gate -> open (fail-closed open flow) -> stop hit -> target hit -> open -> restart (cloud restore, empty local disk)
//   -> no duplicate of the open position -> 15:15 IST square-off -> restart again -> no duplicate, nothing left open.
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { mockSnapshotTradeInputs, withVerifiedChain } from "../testFixtures/mockSnapshotTradeInputs.ts";
import type { Snapshot } from "../types.ts";
import { closeSqliteDb } from "./sqliteLedger.ts";

const DAY = "2099-01-05"; // a Monday, no exchange holiday in the calendar
let depthMs = 0; // the feed's clock: set to each open's time, so every entry sees a book stamped at that moment
const at = (hhmm: string) => new Date(`${DAY}T${hhmm.length === 5 ? `${hhmm}:00` : hhmm}+05:30`);

let dir: string;
const g = globalThis as unknown as { __upstoxPaperEngine?: unknown };

// A cloud row that behaves like Postgres for the statements the paper checkpoint and restore issue.
type Row = { updated_at: Date; updated_at_raw: string; trades: unknown; events: unknown; opportunities: unknown };
function fakeCloud() {
  let row: Row | null = null;
  let seq = 0;
  const writes: number[] = [];
  const make = (p: unknown[]): Row => {
    seq++;
    const at = new Date(Date.parse(`${DAY}T04:00:00Z`) + seq * 1000);
    return {
      updated_at: at,
      updated_at_raw: `${at.toISOString()}#${seq}`,
      trades: JSON.parse(String(p[1])),
      events: JSON.parse(String(p[2])),
      opportunities: JSON.parse(String(p[3])),
    };
  };
  return {
    writes,
    get row() { return row; },
    async query(text: string, params: unknown[] = []): Promise<{ rows: any[] }> {
      if (/CREATE /.test(text)) return { rows: [] };
      if (/SELECT updated_at::text AS updated_at_raw FROM paper_validation_state/.test(text)) {
        return { rows: [{ updated_at_raw: row?.updated_at_raw ?? null }] };
      }
      if (/SELECT updated_at, updated_at::text AS updated_at_raw/.test(text)) {
        return { rows: row ? [{ ...row, updated_at_raw: row.updated_at_raw }] : [] };
      }
      if (/INSERT INTO paper_validation_state/.test(text)) {
        if (row) return { rows: [] }; // ON CONFLICT DO NOTHING
        row = make(params);
        writes.push(1);
        return { rows: [{ updated_at_raw: row.updated_at_raw }] };
      }
      if (/UPDATE paper_validation_state/.test(text)) {
        if (!row || row.updated_at_raw !== String(params[4])) return { rows: [] }; // compare-and-swap lost
        row = make(params);
        writes.push(1);
        return { rows: [{ updated_at_raw: row.updated_at_raw }] };
      }
      return { rows: [] };
    },
  };
}

// The chain row of the trade's own leg, priced at `price` with a live exchange trade at `now`.
function priceLeg(base: Snapshot, leg: { strike: number; type: string }, price: number, now: Date): Snapshot {
  const at = now.toISOString();
  const s = structuredClone(base);
  s.chain = s.chain.map((r) => {
    if (r.strike !== leg.strike) return r;
    const side = leg.type === "CE" ? "call" : "put";
    const q = r[side]!;
    return { ...r, [side]: { ...q, ltp: price, bid: price - 0.5, ask: price + 0.5, lastTradeTime: at } };
  });
  return s;
}

function liveSnapshot(now: Date): Snapshot {
  const s = withVerifiedChain(mockSnapshotTradeInputs("nifty", now), now);
  const sources = Object.fromEntries(Object.keys(s.sources).map((k) => [k, { source: "LIVE", provider: "UPSTOX" }]));
  return { ...s, sources, breadth: s.breadth ? { ...s.breadth, status: "LIVE" } : s.breadth } as Snapshot;
}

describe("a full intraday paper session survives a restart without duplicate positions", () => {
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "paper-session-"));
    process.env.DATABASE_URL = "postgres://paper-session.invalid/validation";
    process.env.COLLECTION_LOG_DIR = path.join(dir, "logs");
    useFreshDisk("disk-0");
  });
  after(() => {
    closeSqliteDb();
    delete process.env.DATABASE_URL;
    delete process.env.PAPER_TRADES_DIR;
    delete process.env.PAPER_OPPORTUNITY_DIR;
    delete process.env.PAPER_LEDGER_DB_PATH;
    delete process.env.COLLECTION_LOG_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // A redeploy: a new empty local disk. Only the cloud copy survives.
  let PaperTradingEngine: typeof import("../paperEngine.ts").PaperTradingEngine;
  function useFreshDisk(label: string) {
    closeSqliteDb();
    const root = path.join(dir, label);
    fs.mkdirSync(root, { recursive: true });
    process.env.PAPER_TRADES_DIR = path.join(root, "trades");
    process.env.PAPER_OPPORTUNITY_DIR = path.join(root, "opps");
    process.env.PAPER_LEDGER_DB_PATH = path.join(root, "paper_ledger.db");
    // The same account as the open-flow tests: a ₹1 crore paper account, so a whole NIFTY lot fits the per-trade cap.
    if (PaperTradingEngine) installEngine();
  }
  function installEngine() {
    g.__upstoxPaperEngine = new PaperTradingEngine({ accountCapital: 10_000_000 }, { allowMock: false, depthSource: liveDepthAt(() => depthMs) });
  }

  it("runs the session end to end and restores it from the cloud copy each time", async () => {
    const store = await import("./paperOpportunityStore.ts");
    const { createPaperOpportunity } = await import("./paperOpportunityMonitor.ts");
    const { setOpenSnapshotProviderForTests } = await import("./paperOpenDeps.ts");
    const { runOpenFlow } = await import("./paperOpportunityOpenFlow.ts");
    const { getPaperTradingEngine } = await import("./paperStore.ts");
    const { syncLinkedOpportunities } = await import("./paperOpportunitySync.ts");
    const { _setPoolForTesting, _resetPoolForTesting } = await import("./supabasePersistence.ts");
    PaperTradingEngine = (await import("../paperEngine.ts")).PaperTradingEngine;
    installEngine();
    const {
      _resetPaperPersistenceForTesting, checkpointPaperValidationStateSerialized, restorePaperValidationState,
      paperPersistenceBlockedReason,
    } = await import("./paperValidationPersistence.ts");

    const cloud = fakeCloud();
    _resetPoolForTesting();
    _resetPaperPersistenceForTesting();
    _setPoolForTesting(cloud);

    let clock = at("09:15:30");
    setOpenSnapshotProviderForTests(async () => liveSnapshot(clock), () => clock);

    // 1. Market open gate: NSE is not open before 09:15 and is open from 09:15 IST.
    const { activeWindows } = await import("./paperCycle.ts");
    assert.equal(activeWindows(at("09:14")).nse, false, "NSE is closed before the 09:15 open");
    assert.equal(activeWindows(at("09:15")).nse, true, "NSE opens at 09:15 IST");

    // 2. The first cycle restores the (empty) cloud copy, which is what unblocks trading.
    const first = await restorePaperValidationState(at("09:15:30").getTime());
    assert.equal(first.status, "RESTORED");
    assert.equal(paperPersistenceBlockedReason(), null, "trading is allowed once the restore has run");

    const engine = () => getPaperTradingEngine();
    const openOpp = (label: string) => {
      const snap = liveSnapshot(clock);
      const opp = createPaperOpportunity({
        instrumentType: "OPTION", underlying: "NIFTY", symbol: null, instrumentKey: `NSE_FO|${label}`, optionType: "CE",
        strike: snap.spot ?? 22100, expiry: "2099-12-31T15:30:00.000Z", strategyType: "LONG_CALL", direction: "BULLISH",
        entry: 100, stop: 60, target1: 160, target2: 200, spotAtEntry: snap.spot ?? 22050, iv: 15, delta: 0.45,
        oi: 50000, volume: 10000, spread: 2, score: 70, confidence: 70, grade: "A", signalAgreement: 5, regime: "NORMAL",
        eventRisk: null, reasons: [label], strategyVersion: "20.1", source: "LIVE", provenance: "LIVE_COLLECTOR",
      } as never);
      store.savePaperOpportunity(opp);
      return opp;
    };
    const openFlow = async (id: string) => {
      depthMs = clock.getTime();
      const res = await runOpenFlow(id);
      return { status: res.status, body: (await res.json()) as { code: string; tradeId?: string } };
    };

    // 3. Signal A opens once; a second request for the same opportunity is refused, not doubled.
    clock = at("10:00");
    const oppA = openOpp("A");
    const openA = await openFlow(oppA.id);
    assert.equal(openA.body.code, "OPENED", JSON.stringify(openA.body));
    const tradeA = engine().getTrades().find((t) => t.id === openA.body.tradeId)!;
    assert.equal((await openFlow(oppA.id)).status, 409, "a second open of the same opportunity is refused");
    assert.equal(engine().getTrades().length, 1, "still one position");

    // 4. Stop: the leg trades through the stop, the monitor closes A as a stop-loss.
    clock = at("10:30");
    const stopPx = tradeA.stopLoss - 5;
    engine().evaluateOpenTrades(priceLeg(liveSnapshot(clock), tradeA.legs[0], stopPx, clock), clock);
    const closedA = engine().getTrades().find((t) => t.id === tradeA.id)!;
    assert.equal(closedA.status === "OPEN", false, "stop closes the trade");
    assert.equal(closedA.exitReason, "STOP_LOSS");
    assert.ok((closedA.realizedPnL ?? 0) < 0, "a stop is a net loss after costs");
    assert.ok(closedA.transactionCosts && closedA.transactionCosts.totalCosts > 0, "the closed stop carries its costs");

    // 5. Target: signal B opens on the same contract (A is closed) and the leg trades through target 1.
    clock = at("11:00");
    const oppB = openOpp("B");
    const openB = await openFlow(oppB.id);
    assert.equal(openB.body.code, "OPENED", JSON.stringify(openB.body));
    const tradeB = engine().getTrades().find((t) => t.id === openB.body.tradeId)!;
    clock = at("11:20");
    engine().evaluateOpenTrades(priceLeg(liveSnapshot(clock), tradeB.legs[0], tradeB.target1 + 5, clock), clock);
    const closedB = engine().getTrades().find((t) => t.id === tradeB.id)!;
    assert.equal(closedB.status === "OPEN", false, "target closes the trade");
    assert.equal(closedB.exitReason, "TARGET");
    assert.ok((closedB.realizedPnL ?? 0) > 0, "a target is a net win after costs");
    assert.equal(syncLinkedOpportunities(), 2, "both closed trades sync to their opportunities");
    assert.equal(store.getPaperOpportunity(oppA.id)?.status, "STOP_HIT");
    assert.equal(store.getPaperOpportunity(oppB.id)?.status, "TARGET1_HIT");

    // 6. Signal C opens and stays open into the afternoon.
    clock = at("12:00");
    const oppC = openOpp("C");
    const openC = await openFlow(oppC.id);
    assert.equal(openC.body.code, "OPENED", JSON.stringify(openC.body));
    const tradeC = engine().getTrades().find((t) => t.id === openC.body.tradeId)!;

    // 7. Checkpoint, then restart on an empty disk: exactly one open position, restored once.
    assert.equal(await checkpointPaperValidationStateSerialized(), true, "the checkpoint is written to the cloud");
    useFreshDisk("disk-1");
    _resetPaperPersistenceForTesting();
    const restored1 = await restorePaperValidationState(at("12:05").getTime());
    assert.equal(restored1.status, "RESTORED");
    const afterRestart = engine().getTrades();
    assert.equal(afterRestart.length, 3, "all three trades come back from the cloud copy");
    assert.equal(new Set(afterRestart.map((t) => t.id)).size, 3, "no trade is duplicated by the restore");
    assert.equal(afterRestart.filter((t) => t.status === "OPEN").length, 1, "one open position, not two");
    assert.equal(afterRestart.find((t) => t.id === tradeA.id)?.exitReason, "STOP_LOSS", "closed history is restored intact");
    assert.equal(afterRestart.find((t) => t.id === tradeC.id)?.status, "OPEN");

    // 8. The open signal is not opened a second time after the restart.
    clock = at("12:06");
    const again = await openFlow(oppC.id);
    assert.equal(again.status, 409, "the open signal is refused after the restart");
    assert.equal(engine().getTrades().filter((t) => t.status === "OPEN").length, 1, "still one open position");

    // 9. 15:15 IST square-off closes C as EOD_SQUARE_OFF; nothing is left open.
    clock = at("15:15");
    const swept = engine().closeDeadlineTrades(clock);
    assert.equal(swept.closed, 1, "the 15:15 square-off closes the open position");
    assert.equal(engine().getTrades().find((t) => t.id === tradeC.id)?.exitReason, "EOD_SQUARE_OFF");
    assert.equal(await checkpointPaperValidationStateSerialized(), true);

    // 10. Restart again: the closed day comes back exactly once, with nothing open.
    useFreshDisk("disk-2");
    _resetPaperPersistenceForTesting();
    const restored2 = await restorePaperValidationState(at("15:20").getTime());
    assert.equal(restored2.status, "RESTORED");
    const endOfDay = engine().getTrades();
    assert.equal(endOfDay.length, 3, "no duplicate positions after the second restart");
    assert.equal(endOfDay.filter((t) => t.status === "OPEN").length, 0, "nothing is left open after the square-off");
    assert.equal(endOfDay.find((t) => t.id === tradeC.id)?.exitReason, "EOD_SQUARE_OFF");

    // Net money, reconciled: the day's closed trades carry gross − charges = net.
    const summary = engine().getPortfolioSummary("exec-v1");
    assert.ok(Math.abs(summary.grossPnL - summary.totalCosts - summary.realizedPnL) < 0.05, "gross − charges = net for the day");

    _resetPoolForTesting();
  });
});
