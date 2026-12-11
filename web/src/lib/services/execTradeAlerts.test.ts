import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { dispatchPendingTradeAlerts, execAlertChannel, EXEC_V12_LANE } from "./execTradeAlerts.ts";
import { EXEC_V1_2_FILTER_VERSION } from "./executionFilters.ts";
import type { PaperTrade } from "../paperTypes.ts";

const trade = (over: Record<string, unknown> = {}) =>
  ({
    id: "pt_1", index: "nifty", expiry: "2026-12-17", status: "OPEN", filterVersion: EXEC_V1_2_FILTER_VERSION,
    legs: [{ side: "BUY", type: "CE", strike: 24500 }], entryPrice: 142.5, entryTimestamp: "2026-12-11T05:00:00.000Z",
    exitTimestamp: null, exitPrice: null, exitReason: null, stopLoss: 116.85, target1: 178, target2: 210,
    quantity: 75, lots: 1, realizedPnL: null, riskAmount: 1000, peakNetR: null, entrySpreadPct: 0.8,
    entryQuoteAgeMs: 1200, strategy: "ORB", entryAlertStatus: null, exitAlertStatus: null, ...over,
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

const now = new Date("2026-12-11T06:00:00.000Z");
const okSender = (sent: string[]) => async (text: string) => { sent.push(text); return true; };

describe("dispatchPendingTradeAlerts", () => {
  it("sends the entry alert once for an open exec-v1.2 trade and records SENT", async () => {
    const t = trade();
    const ledger = fakeLedger([t]);
    const sent: string[] = [];
    assert.equal(await dispatchPendingTradeAlerts(ledger, now, okSender(sent)), 1);
    assert.equal(sent.length, 1);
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

  it("sends nothing and records nothing for a trade with no trade_id", async () => {
    const t = trade({ id: "" });
    const sent: string[] = [];
    assert.equal(await dispatchPendingTradeAlerts(fakeLedger([t]), now, okSender(sent)), 0);
    assert.equal(sent.length, 0);
    assert.equal(t.entryAlertStatus, null);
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
