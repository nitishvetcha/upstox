import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { dispatchPendingTradeAlerts, entryAlertFor, execAlertChannel, EXEC_V12_LANE } from "./execTradeAlerts.ts";
import { renderEntryAlert } from "../lab/labAlertMessages.ts";
import { EXEC_V1_2_FILTER_VERSION } from "./executionFilters.ts";
import { createPaperOpportunity } from "./paperOpportunityMonitor.ts";
import { savePaperOpportunity, type PaperOpportunity } from "./paperOpportunityStore.ts";
import { OPPORTUNITY_ENGINE_VERSION } from "../engine/opportunityEngine.ts";
import type { PaperTrade } from "../paperTypes.ts";

// Linked opportunities carry the conviction grade the verdict reads. Seeded once into a temp store.
before(() => {
  process.env.PAPER_OPPORTUNITY_DIR = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "exec-alerts-")), "paper-opps");
  for (const [id, grade] of [["opp_aplus", "A+"], ["opp_b", "B"]] as const) {
    const opp = createPaperOpportunity({
      instrumentType: "OPTION", underlying: "NIFTY", symbol: null, instrumentKey: "NSE_FO|TEST", optionType: "CE",
      strike: 24500, expiry: "2026-12-17", strategyType: "BREAKOUT", direction: "BULLISH",
      entry: 142.5, stop: 116.85, target1: 178, target2: 210, spotAtEntry: 24500, score: 80, confidence: 75, grade,
      reasons: [], regime: "BULLISH_TREND", strategyVersion: OPPORTUNITY_ENGINE_VERSION, source: "LIVE",
    });
    savePaperOpportunity({ ...opp, id, grade } as PaperOpportunity);
  }
});

const trade = (over: Record<string, unknown> = {}) =>
  ({
    id: "pt_1", index: "nifty", expiry: "2026-12-17", status: "OPEN", filterVersion: EXEC_V1_2_FILTER_VERSION,
    legs: [{ side: "BUY", type: "CE", strike: 24500 }], entryPrice: 142.5, entryTimestamp: "2026-12-11T05:00:00.000Z",
    exitTimestamp: null, exitPrice: null, exitReason: null, stopLoss: 116.85, target1: 178, target2: 210,
    quantity: 75, lots: 1, realizedPnL: null, riskAmount: 1000, peakNetR: null, entrySpreadPct: 0.8,
    entryQuoteAgeMs: 1200, strategy: "ORB", entryAlertStatus: null, exitAlertStatus: null,
    opportunityId: "opp_aplus", ...over,
  }) as unknown as PaperTrade;

// Mirrors PaperTradingEngine.recordAlertStatus: writes the field on the trade and reports success.
function fakeLedger(trades: PaperTrade[]) {
  return {
    getTrades: () => trades,
    recordAlertStatus(id: string, field: "entryAlertStatus" | "exitAlertStatus", status: "SENT" | "ALERT_FAILED") {
      const t = trades.find((x) => x.id === id);
      if (!t) return false;
      t[field] = status;
      return true;
    },
  };
}

// 10 minutes after the trade's entry: inside the 30-minute entry window.
const now = new Date("2026-12-11T05:10:00.000Z");
const okSender = (sent: string[]) => async (text: string) => { sent.push(text); return true; };

describe("dispatchPendingTradeAlerts", () => {
  it("sends the entry alert once for an A+ open exec-v1.2 trade and records SENT", async () => {
    const t = trade();
    const ledger = fakeLedger([t]);
    const sent: string[] = [];
    assert.equal(await dispatchPendingTradeAlerts(ledger, now, okSender(sent)), 1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].split("\n")[0], "🔵 NOT ACTIONABLE · WAIT (NO LIVE PRICE)");
    assert.match(sent[0], /STRATEGY LAB ENTRY/);
    assert.match(sent[0], /Trade ID: pt_1/);
    assert.equal(t.entryAlertStatus, "SENT");
    assert.equal(await dispatchPendingTradeAlerts(ledger, now, okSender(sent)), 0);
    assert.equal(sent.length, 1, "a recorded entry is never re-sent");
  });

  it("sends the exit alert for a closed exec-v1.2 trade and skips other lanes and pending trades", async () => {
    const closed = trade({ id: "pt_2", status: "STOPPED_OUT", exitTimestamp: "2026-12-11T05:40:00.000Z", exitPrice: 116.85, exitReason: "STOP_LOSS", realizedPnL: -1000, entryAlertStatus: "SENT" });
    const oldLane = trade({ id: "pt_3", status: "OPEN", filterVersion: "exec-v1.1" });
    const pending = trade({ id: "pt_4", status: "PENDING" });
    const sent: string[] = [];
    assert.equal(await dispatchPendingTradeAlerts(fakeLedger([closed, oldLane, pending]), now, okSender(sent)), 1);
    assert.equal(sent.length, 1);
    assert.match(sent[0], /STRATEGY LAB EXIT/);
    assert.match(sent[0], /Trade ID: pt_2/);
    assert.equal(oldLane.entryAlertStatus, null);
    assert.equal(pending.entryAlertStatus, null);
  });

  it("holds back the exit of a trade whose entry was never announced", async () => {
    const closed = trade({ id: "pt_5", status: "STOPPED_OUT", exitTimestamp: "2026-12-11T05:40:00.000Z", exitPrice: 116.85, exitReason: "STOP_LOSS", realizedPnL: -1000 });
    const sent: string[] = [];
    assert.equal(await dispatchPendingTradeAlerts(fakeLedger([closed]), now, okSender(sent)), 0);
    assert.equal(sent.length, 0);
    assert.equal(closed.exitAlertStatus, null);
  });

  it("sends nothing and records nothing for a trade with no trade_id", async () => {
    const t = trade({ id: "" });
    const sent: string[] = [];
    assert.equal(await dispatchPendingTradeAlerts(fakeLedger([t]), now, okSender(sent)), 0);
    assert.equal(sent.length, 0);
    assert.equal(t.entryAlertStatus, null);
  });

  it("never sends B-grade entries or Rejected fills, and records nothing for them", async () => {
    const bGrade = trade({ id: "pt_b", opportunityId: "opp_b" });
    const wide = trade({ id: "pt_wide", entrySpreadPct: 3.5 });
    const sent: string[] = [];
    assert.equal(await dispatchPendingTradeAlerts(fakeLedger([bGrade, wide]), now, okSender(sent)), 0);
    assert.equal(sent.length, 0);
    assert.equal(bGrade.entryAlertStatus, null);
    assert.equal(wide.entryAlertStatus, null);
  });

  it("does not send an entry older than the 30-minute window", async () => {
    const stale = trade({ id: "pt_stale", entryTimestamp: "2026-12-11T04:00:00.000Z" });
    const sent: string[] = [];
    assert.equal(await dispatchPendingTradeAlerts(fakeLedger([stale]), now, okSender(sent)), 0);
    assert.equal(sent.length, 0);
    assert.equal(stale.entryAlertStatus, null);
  });

  // Last on purpose: the channel is a module singleton, so this failure pauses the lane for the rest of the file.
  it("records ALERT_FAILED, pauses the lane, and does not retry a failed entry", async () => {
    const t = trade({ id: "pt_9" });
    const ledger = fakeLedger([t]);
    let calls = 0;
    const failing = async () => { calls++; return false; };
    assert.equal(await dispatchPendingTradeAlerts(ledger, now, failing), 1);
    assert.equal(t.entryAlertStatus, "ALERT_FAILED");
    assert.equal(execAlertChannel.isLanePaused(EXEC_V12_LANE), true);
    assert.equal(await dispatchPendingTradeAlerts(ledger, now, failing), 0);
    assert.equal(calls, 1);
  });
});

// Entry verdict: the first line of the alert. The trade's Max Entry for these numbers is 139.96 (labCardMoney, 75 qty).
describe("exec-v1.2 entry verdict", () => {
  const priced = (entryLtp: number) => trade({ legs: [{ side: "BUY", type: "CE", strike: 24500, entryLtp }] });
  const firstLine = (t: PaperTrade, ctx?: { grade?: string | null; lockedOut?: boolean | null }) => renderEntryAlert(entryAlertFor(t, ctx)).split("\n")[0];

  it("reads BUY only for A+ or A, Prime fill, LTP within Max Entry, breaker normal", () => {
    assert.equal(firstLine(priced(139.5), { grade: "A+", lockedOut: false }), "🟢 ACTIONABLE · BUY (1 LOT)");
    assert.equal(firstLine(priced(139.5), { grade: "A", lockedOut: false }), "🟢 ACTIONABLE · BUY (1 LOT)");
  });

  it("waits above Max Entry", () => {
    assert.equal(firstLine(priced(142.5), { grade: "A+", lockedOut: false }), "🔵 NOT ACTIONABLE · WAIT (ABOVE MAX ENTRY)");
  });

  it("skips low conviction and blocks on lockout", () => {
    assert.equal(firstLine(priced(139.5), { grade: "B", lockedOut: false }), "🟡 NOT ACTIONABLE · SKIP (LOW CONVICTION)");
    assert.equal(firstLine(priced(139.5), { grade: "A+", lockedOut: true }), "🔴 DO NOT BUY · BLOCKED");
  });

  it("never reads BUY with no context: unknown breaker blocks before conviction is read", () => {
    assert.equal(firstLine(priced(139.5)), "🔴 DO NOT BUY · BLOCKED");
    assert.equal(firstLine(priced(139.5), { grade: "A+" }), "🔴 DO NOT BUY · BLOCKED");
  });

  it("a Rejected fill (spread above the gate) blocks even at A+", () => {
    const wide = trade({ legs: [{ side: "BUY", type: "CE", strike: 24500, entryLtp: 139.5 }], entrySpreadPct: 3.5 });
    assert.equal(firstLine(wide, { grade: "A+", lockedOut: false }), "🔴 DO NOT BUY · BLOCKED");
  });

  it("fills the grade, fill, Max Entry, LTP and 1-lot fields the alert shows", () => {
    const a = entryAlertFor(priced(139.5), { grade: "A+", lockedOut: false });
    assert.equal(a.grade, "A+");
    assert.equal(a.fillGrade, "Prime");
    assert.equal(a.maxEntry, 139.96);
    assert.equal(a.ltp, 139.5);
    assert.equal(a.capital1Lot, 10687.5);
  });
});

describe("entry alert sizing uses the trade's own lot (SENSEX 20)", () => {
  it("Qty and 1-lot capital follow the trade's quantity", async () => {
    const { entryAlertFor } = await import("./execTradeAlerts.ts");
    const trade = {
      id: "sx1", status: "OPEN", index: "SENSEX", instrumentType: "OPTION", expiry: "2026-12-18", quantity: 20, lots: 1, lotSize: 20,
      entryPrice: 100, stopLoss: 80, target1: 140, target2: 160, entrySpreadPct: 0.8, entryQuoteAgeMs: 1000,
      legs: [{ side: "BUY", type: "CE", strike: 84000, entryLtp: 100, entryFillPrice: 100 }],
    } as unknown as Parameters<typeof entryAlertFor>[0];
    const alert = entryAlertFor(trade, { grade: "A+" });
    assert.equal(alert.qty, 20);
    assert.equal(alert.capital1Lot, 2000, "entry 100 × 20 units");
  });
});
