import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { dispatchPendingTradeAlerts, execEntryBlockedByAlerts } from "./execTradeAlerts.ts";
import { EXEC_V1_2_FILTER_VERSION } from "./executionFilters.ts";
import { createPaperOpportunity } from "./paperOpportunityMonitor.ts";
import { savePaperOpportunity, type PaperOpportunity } from "./paperOpportunityStore.ts";
import { OPPORTUNITY_ENGINE_VERSION } from "../engine/opportunityEngine.ts";
import type { PaperTrade } from "../paperTypes.ts";

// The entry needs a linked A+ opportunity, or the verdict fails closed and nothing is sent.
before(() => {
  process.env.PAPER_OPPORTUNITY_DIR = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "exec-gate-")), "paper-opps");
  const opp = createPaperOpportunity({
    instrumentType: "OPTION", underlying: "NIFTY", symbol: null, instrumentKey: "NSE_FO|TEST", optionType: "CE",
    strike: 24500, expiry: "2026-12-17", strategyType: "BREAKOUT", direction: "BULLISH",
    entry: 142.5, stop: 116.85, target1: 178, target2: 210, spotAtEntry: 24500, score: 80, confidence: 75, grade: "A+",
    reasons: [], regime: "BULLISH_TREND", strategyVersion: OPPORTUNITY_ENGINE_VERSION, source: "LIVE",
  });
  savePaperOpportunity({ ...opp, id: "opp_aplus", grade: "A+" } as PaperOpportunity);
});

const pendingEntry = (id: string) =>
  ({ id, index: "nifty", expiry: "2026-12-17", status: "OPEN", filterVersion: EXEC_V1_2_FILTER_VERSION, legs: [{ side: "BUY", type: "CE", strike: 24500, entryLtp: 139.5 }], // a live LTP makes the verdict BUY; only BUY reaches Telegram
     entryPrice: 142.5, entryTimestamp: "2026-12-11T05:00:00.000Z", stopLoss: 116.85, target1: 178, target2: 210, quantity: 75, lots: 1,
     riskAmount: 1000, entryAlertStatus: null, exitAlertStatus: null, entrySpreadPct: 0.8, entryQuoteAgeMs: 1200,
     opportunityId: "opp_aplus" }) as unknown as PaperTrade;

function ledgerOf(trades: PaperTrade[]) {
  return {
    getTrades: () => trades,
    recordAlertStatus(id: string, field: "entryAlertStatus" | "exitAlertStatus", status: "SENT" | "ALERT_FAILED") {
      const t = trades.find((x) => x.id === id);
      if (!t) return false;
      t[field] = status;
      return true;
    },
    recordEntryBuy: () => true,
    recordMilestone: () => true,
  };
}

// 10 minutes after the entry: inside the entry window.
const now = new Date("2026-12-11T05:10:00.000Z");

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
