import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { _resetPoolForTesting, _setPoolForTesting } from "./supabasePersistence.ts";
import {
  _resetPaperPersistenceForTesting,
  checkpointValidationState,
  paperPersistenceBlockedReason,
  restorePaperValidationState,
} from "./paperValidationPersistence.ts";
import { getPaperTradingEngine } from "./paperStore.ts";
import type { PaperTrade, PaperTradeEvent } from "../paperTypes.ts";

// A fresh process: the ledger starts empty, as on a Render instance that restarted over the weekend.
process.env.DATABASE_URL = "postgres://paper-test.invalid/validation";
process.env.PAPER_TRADES_DIR = mkdtempSync(path.join(tmpdir(), "paper-trades-cold-"));
process.env.PAPER_OPPORTUNITY_DIR = mkdtempSync(path.join(tmpdir(), "paper-opps-cold-"));

type StateRow = { updated_at: Date; updated_at_raw: string; trades: unknown; events: unknown; opportunities: unknown };

// One cloud row. Records every write so the test can assert how many there were.
function fakeDb(select: StateRow) {
  const writes: unknown[][] = [];
  return {
    writes,
    async query(text: string, params: unknown[] = []) {
      if (/CREATE TABLE/.test(text)) return { rows: [] };
      if (/SELECT updated_at/.test(text)) return { rows: [select] };
      if (/INSERT INTO paper_validation_state|UPDATE paper_validation_state/.test(text)) {
        writes.push(params);
        return { rows: [{ updated_at_raw: "2026-12-07 03:20:00.000001+00" }] };
      }
      return { rows: [] };
    },
  };
}

// The trade shape the ledger validates, as in paperLedgerRecovery.test.ts.
function makeTestTrade(id: string): PaperTrade {
  return {
    id,
    status: "OPEN",
    index: "nifty",
    strategy: "Long Call",
    createdAt: "2026-12-04T09:20:00.000Z",
    updatedAt: "2026-12-04T09:20:00.000Z",
    signalTimestamp: "2026-12-04T09:20:00.000Z",
    entryTimestamp: "2026-12-04T09:20:00.000Z",
    exitTimestamp: null,
    expiry: "2026-12-08",
    legs: [{ side: "SELL", type: "CE", strike: 24500, entryLtp: 150, entryFillPrice: 150, entryFillSource: "BID", currentPrice: 150, exitPrice: null }],
    entryPrice: 150,
    currentPrice: 150,
    exitPrice: null,
    quantity: 50,
    lots: 1,
    lotSize: 50,
    stopLoss: 200,
    target1: 75,
    target2: 50,
    realizedPnL: null,
    unrealizedPnL: 0,
    maxProfit: 7500,
    maxLoss: 2500,
    exitReason: null,
    targetReached: null,
    recommendationScore: 85,
    confidence: 80,
    riskAmount: 2500,
    riskReward: 3.0,
    marketDataTimestamp: "2026-12-04T09:20:00.000Z",
    marketDataSource: "TEST_MOCK",
    executionMode: "PAPER",
    riskConfigSnapshot: {} as any,
    riskAssessmentSnapshot: {} as any,
  };
}

test("a Monday 08:50 cold start adopts the open intraday trade; its first checkpoint is a heartbeat write, never a refusal", async () => {
  _resetPoolForTesting();
  _resetPaperPersistenceForTesting();
  const trade = makeTestTrade("pt_weekend_open");
  const opened: PaperTradeEvent = {
    timestamp: "2026-12-04T09:20:00.000Z",
    tradeId: trade.id,
    event: "PAPER_TRADE_OPENED",
    marketDataTimestamp: "2026-12-04T09:20:00.000Z",
    price: 150,
    reason: "TEST_EVENT",
    details: {},
  } as PaperTradeEvent;
  // Friday's last checkpoint: one open trade, opened once, no opportunities.
  const client = fakeDb({
    updated_at: new Date("2026-12-04T10:00:00Z"),
    updated_at_raw: "2026-12-04 10:00:00+00",
    trades: [trade],
    events: [opened],
    opportunities: [],
  });
  _setPoolForTesting(client);
  const monday = Date.parse("2026-12-07T03:20:00Z"); // Monday 08:50 IST

  const restored = await restorePaperValidationState(monday);
  assert.equal(restored.status, "RESTORED");
  assert.equal(restored.restoredTrades, 1, "the cloud history extends the empty local ledger, so it is adopted");
  assert.equal(getPaperTradingEngine().getTrades().filter((t) => t.status === "OPEN").length, 1);
  assert.equal(paperPersistenceBlockedReason(), null);

  // The row is three days old, so this first checkpoint is the due heartbeat: one write, and never a refusal.
  const first = await checkpointValidationState({}, monday);
  assert.equal(first.ok, true);
  assert.equal(first.reason, undefined);
  assert.equal(client.writes.length, 1);

  // Nothing changed after that: the next cycle writes nothing.
  const second = await checkpointValidationState({}, monday + 60_000);
  assert.equal(second.ok, true);
  assert.equal(second.skippedUnchanged, true);
  assert.equal(client.writes.length, 1);
});
