// Regression: an unlinked option past its expiry with no verified LIVE quote stayed OPEN forever. The chain stops listing
// an expired contract, so every sweep skipped it as price_unavailable.
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createPaperOpportunity } from "./paperOpportunityMonitor.ts";
import { getPaperOpportunity, savePaperOpportunity } from "./paperOpportunityStore.ts";
import type { PaperOpportunity } from "./paperOpportunityStore.ts";
import { runOnce } from "./paperTradeMonitorRunner.ts";
import { OPPORTUNITY_ENGINE_VERSION } from "../engine/opportunityEngine.ts";

const EXPIRY = "2026-12-03"; // date-only: the contract trades until 15:30 IST that day, which is 10:00 UTC
const BEFORE_EXPIRY = new Date("2026-12-03T09:00:00.000Z"); // 14:30 IST
const AFTER_EXPIRY = new Date("2026-12-03T10:30:00.000Z"); // 16:00 IST

let dir = "";
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "expired-unpriced-"));
  process.env.PAPER_OPPORTUNITY_DIR = path.join(dir, "paper-opps");
  process.env.MONITOR_LOG_DIR = path.join(dir, "monitor-logs");
  process.env.SESSION_EVIDENCE_DIR = path.join(dir, "paper-sessions");
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

// An OPEN unlinked CE option, opened before the expiry above. Only openedAt is moved: a createdAt before 2026-10-14 would
// make isFixture() drop the record from the sweep.
function openOption(patch: Partial<PaperOpportunity> = {}): PaperOpportunity {
  const opp = createPaperOpportunity({
    instrumentType: "OPTION", underlying: "NIFTY", symbol: null, instrumentKey: "NSE_FO|TEST_EXPIRY", optionType: "CE",
    strike: 24000, expiry: EXPIRY, strategyType: "BREAKOUT", direction: "BULLISH",
    entry: 100, stop: 80, target1: 130, target2: 160, spotAtEntry: 24000, score: 80, confidence: 75, grade: "A",
    reasons: [], regime: "BULLISH_TREND", strategyVersion: OPPORTUNITY_ENGINE_VERSION, source: "LIVE",
  });
  const stored = { ...opp, openedAt: "2026-12-02T04:00:00.000Z", ...patch };
  savePaperOpportunity(stored);
  return stored;
}

describe("expired unlinked option with no verified LIVE quote", () => {
  it("closes EOD_UNPRICED with no exit price instead of staying OPEN", async () => {
    const opp = openOption();
    const run = await runOnce(async () => null, AFTER_EXPIRY);

    assert.equal(run.skippedReasons?.price_unavailable, undefined, "an expired contract is closed, not skipped");
    assert.equal(run.eodUnpriced, 1);
    const fresh = getPaperOpportunity(opp.id)!;
    assert.equal(fresh.status, "EOD_UNPRICED");
    assert.equal(fresh.exitPrice, null);
    assert.equal(fresh.realizedPnl, null);
    assert.equal(fresh.realizedR, null);
    assert.equal(fresh.closedAt, AFTER_EXPIRY.toISOString());
    const last = fresh.events[fresh.events.length - 1];
    assert.equal(last.toStatus, "EOD_UNPRICED");
    assert.equal(last.price, null);
    assert.equal(last.source, "UNAVAILABLE");
    assert.match(last.reason, /^expired at 2026-12-03: closed unpriced/);
  });

  for (const [label, quote] of [
    ["a LIVE quote stamped after expiry", { currentPrice: 150, source: "LIVE" as const }],
    ["a stale quote", { currentPrice: 150, source: "STALE" as const }],
    ["a delayed EOD quote", { currentPrice: 150, source: "EOD" as const }],
    ["a NaN price", { currentPrice: Number.NaN }],
    ["a zero price", { currentPrice: 0 }],
  ] as const) {
    it(`does not price the exit from ${label}`, async () => {
      const opp = openOption();
      await runOnce(async () => quote, AFTER_EXPIRY);
      const fresh = getPaperOpportunity(opp.id)!;
      assert.equal(fresh.status, "EOD_UNPRICED");
      assert.equal(fresh.exitPrice, null);
    });
  }

  it("keeps an option that has not expired open when no quote arrives", async () => {
    const opp = openOption();
    const run = await runOnce(async () => null, BEFORE_EXPIRY);
    assert.equal(run.skippedReasons?.price_unavailable, 1);
    assert.equal(getPaperOpportunity(opp.id)!.status, "OPEN");
  });

  it("still evaluates a LIVE quote on an unexpired option through the normal target path", async () => {
    const opp = openOption();
    await runOnce(async () => ({ currentPrice: 135, source: "LIVE" as const }), BEFORE_EXPIRY);
    assert.equal(getPaperOpportunity(opp.id)!.status, "TARGET1_HIT");
  });

  it("leaves an option linked to a PaperTrade to its ledger", async () => {
    const opp = openOption({ openedPaperTradeId: "pt_ledger_owned" });
    await runOnce(async () => null, AFTER_EXPIRY);
    assert.equal(getPaperOpportunity(opp.id)!.status, "OPEN");
  });

  it("is idempotent: a later sweep finds nothing to close and writes no second event", async () => {
    const opp = openOption();
    await runOnce(async () => null, AFTER_EXPIRY);
    const once = getPaperOpportunity(opp.id)!;
    const again = await runOnce(async () => null, new Date(AFTER_EXPIRY.getTime() + 60_000));
    assert.equal(again.openBefore, 0);
    assert.equal(again.updated, 0);
    const twice = getPaperOpportunity(opp.id)!;
    assert.equal(twice.status, "EOD_UNPRICED");
    assert.equal(twice.events.length, once.events.length);
  });
});
