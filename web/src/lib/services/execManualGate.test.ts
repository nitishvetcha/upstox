import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { dispatchPendingTradeAlerts, execEntryBlockedByAlerts } from "./execTradeAlerts.ts";
import { EXEC_V1_2_FILTER_VERSION } from "./executionFilters.ts";
import type { PaperTrade } from "../paperTypes.ts";

const pendingEntry = (id: string) =>
  ({ id, index: "nifty", expiry: "2026-12-17", status: "OPEN", filterVersion: EXEC_V1_2_FILTER_VERSION, legs: [{ side: "BUY", type: "CE", strike: 24500 }],
     entryPrice: 142.5, entryTimestamp: "2026-12-11T05:00:00.000Z", stopLoss: 116.85, target1: 178, target2: 210, quantity: 75, lots: 1,
     riskAmount: 1000, entryAlertStatus: null, exitAlertStatus: null }) as unknown as PaperTrade;

function ledgerOf(trades: PaperTrade[]) {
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

describe("manual entry gate follows the exec-v1.2 lane pause", () => {
  it("is open, closes after a failed send, and reopens after the channel recovers", async () => {
    assert.equal(execEntryBlockedByAlerts(), null);

    await dispatchPendingTradeAlerts(ledgerOf([pendingEntry("pt_gate_1")]), now, async () => false);
    const blocked = execEntryBlockedByAlerts();
    assert.ok(blocked?.startsWith("ALERT_CHANNEL_DOWN"), `expected a pause reason, got ${blocked}`);

    // A later successful send clears the pause (one recovery message is sent too).
    await dispatchPendingTradeAlerts(ledgerOf([pendingEntry("pt_gate_2")]), now, async () => true);
    assert.equal(execEntryBlockedByAlerts(), null);
  });
});
