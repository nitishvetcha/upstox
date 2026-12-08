// A lab opportunity that never linked a paper trade (refused at open) still closes at its own time limit: 45 minutes for the
// scalp profile, 25 for the 5m candle. Priced at the live mark when quoted this session; otherwise closed unpriced.
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createPaperOpportunity, closeLabUnlinkedAtDeadline, labDeadlineDue } from "./paperOpportunityMonitor.ts";
import { getPaperOpportunity, savePaperOpportunity, type PaperOpportunity } from "./paperOpportunityStore.ts";
import { runOnce } from "./paperTradeMonitorRunner.ts";
import { OPPORTUNITY_ENGINE_VERSION } from "../engine/opportunityEngine.ts";

const DAY = "2026-12-03";
const at = (hhmm: string, day = DAY) => new Date(`${day}T${hhmm}:00+05:30`);

let dir = "";
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "lab-deadline-"));
  process.env.PAPER_OPPORTUNITY_DIR = path.join(dir, "paper-opps");
  process.env.MONITOR_LOG_DIR = path.join(dir, "monitor-logs");
  process.env.SESSION_EVIDENCE_DIR = path.join(dir, "paper-sessions");
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

// An OPEN, unlinked BANKNIFTY call from the 2m lab, recorded at 10:00 IST. Only openedAt moves: createdAt stays current.
function unlinkedScalp(patch: Partial<PaperOpportunity> = {}): PaperOpportunity {
  const opp = createPaperOpportunity({
    instrumentType: "OPTION", underlying: "BANKNIFTY", symbol: null, instrumentKey: "NSE_FO|TEST_BN_CE",
    optionType: "CE", strike: 64200, expiry: "2026-12-31", strategyType: "Lab Scalp 2m Momentum",
    direction: "BULLISH", entry: 100, stop: 82, target1: 122, target2: 122, spotAtEntry: 64200,
    score: 0, confidence: 0, grade: "UNGRADED", reasons: [], regime: "BULLISH", strategyVersion: OPPORTUNITY_ENGINE_VERSION,
    source: "LIVE", strategyProfile: "lab-scalp-2m",
  });
  const recorded = { ...opp, openedAt: at("10:00").toISOString(), ...patch };
  savePaperOpportunity(recorded);
  return recorded;
}

describe("labDeadlineDue", () => {
  it("is due at the profile's time limit, measured from the recorded signal", () => {
    const opp = unlinkedScalp();
    assert.equal(labDeadlineDue(opp, at("10:44")), null);
    assert.equal(labDeadlineDue(opp, at("10:45")), "TIME_EXIT_45M");
  });

  it("never applies to a linked trade, whose exit the paper engine owns", () => {
    assert.equal(labDeadlineDue(unlinkedScalp({ openedPaperTradeId: "pt_1" }), at("10:30")), null);
  });
});

describe("closeLabUnlinkedAtDeadline", () => {
  it("closes unpriced when no live quote arrives, so the card stops reading OPEN", () => {
    const opp = unlinkedScalp();
    const result = closeLabUnlinkedAtDeadline(opp, "TIME_EXIT_45M", at("10:45"), null);
    assert.equal(result.toStatus, "EOD_UNPRICED");
    const stored = getPaperOpportunity(opp.id)!;
    assert.equal(stored.status, "EOD_UNPRICED");
    assert.equal(stored.exitPrice, null);
    assert.equal(stored.realizedPnl, null);
  });

  it("closes at the live mark when one is quoted in the same session, and books the result", () => {
    const opp = unlinkedScalp();
    closeLabUnlinkedAtDeadline(opp, "TIME_EXIT_45M", at("10:45"), 120);
    const stored = getPaperOpportunity(opp.id)!;
    assert.equal(stored.status, "TIME_EXIT_45M");
    assert.equal(stored.exitPrice, 120);
    assert.equal(stored.realizedPnl, 20);
  });

  it("ignores a quote from an earlier session, so yesterday's price never prices today's exit", () => {
    const opp = unlinkedScalp();
    closeLabUnlinkedAtDeadline(opp, "TIME_EXIT_45M", at("10:45", "2026-12-04"), 120);
    assert.equal(getPaperOpportunity(opp.id)!.status, "EOD_UNPRICED");
  });
});

describe("runOnce closes unlinked lab opportunities at their deadline", () => {
  it("closes a lab card at 45 minutes even though the exec-v1 monitor skips lab profiles", async () => {
    const unpriced = unlinkedScalp();
    const priced = unlinkedScalp({ strike: 64300 });
    await runOnce(async (opp) => (opp.id === priced.id ? { currentPrice: 120, source: "LIVE" } : null), at("10:46"));
    assert.equal(getPaperOpportunity(unpriced.id)!.status, "EOD_UNPRICED");
    assert.equal(getPaperOpportunity(priced.id)!.status, "TIME_EXIT_45M");
  });

  it("leaves a lab card alone before its time limit", async () => {
    const opp = unlinkedScalp();
    await runOnce(async () => ({ currentPrice: 120, source: "LIVE" }), at("10:44"));
    assert.equal(getPaperOpportunity(opp.id)!.status, "OPEN");
  });
});
