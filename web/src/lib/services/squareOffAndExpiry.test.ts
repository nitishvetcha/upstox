// Intraday stocks square off at 15:15 IST (was 15:30). Date-only MCX commodity option expiries close at 23:30 IST
// (index options stay at 15:30): an MCX contract must not be judged expired at 16:00 IST on its expiry day.
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { expiryInstant } from "../paperMath.ts";
import {
  applyEndOfDay,
  closeExpiredUnpriced,
  createPaperOpportunity,
  evaluatePaperOpportunity,
  sessionCloseFor,
} from "./paperOpportunityMonitor.ts";
import { getPaperOpportunity, savePaperOpportunity } from "./paperOpportunityStore.ts";
import type { PaperOpportunity } from "./paperOpportunityStore.ts";
import { OPPORTUNITY_ENGINE_VERSION } from "../engine/opportunityEngine.ts";

const ist = (hhmm: string, day = "2026-12-03") => new Date(`${day}T${hhmm}:00+05:30`);

let dir = "";
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "squareoff-expiry-"));
  process.env.PAPER_OPPORTUNITY_DIR = path.join(dir, "paper-opps");
  process.env.MONITOR_LOG_DIR = path.join(dir, "monitor-logs");
  process.env.SESSION_EVIDENCE_DIR = path.join(dir, "paper-sessions");
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

// An OPEN intraday stock opened at 10:00 IST. Only openedAt moves: createdAt stays current so isFixture() keeps the record.
function openStock(patch: Partial<PaperOpportunity> = {}, strategyType = "BREAKOUT"): PaperOpportunity {
  const opp = createPaperOpportunity({
    instrumentType: "STOCK", underlying: "RELIANCE", symbol: "RELIANCE", instrumentKey: "NSE_EQ|TEST_RELIANCE",
    strategyType, direction: "BULLISH", entry: 100, stop: 95, target1: 110, target2: 120, spotAtEntry: 100,
    score: 80, confidence: 75, grade: "A", reasons: [], regime: "BULLISH_TREND",
    strategyVersion: OPPORTUNITY_ENGINE_VERSION, source: "LIVE",
  });
  const stored = { ...opp, openedAt: ist("10:00").toISOString(), ...patch };
  savePaperOpportunity(stored);
  return stored;
}

// An OPEN unlinked CE option with a date-only expiry on 2026-12-03.
function openOption(underlying: string): PaperOpportunity {
  const opp = createPaperOpportunity({
    instrumentType: "OPTION", underlying, symbol: null, instrumentKey: `TEST_${underlying}_CE`, optionType: "CE",
    strike: 9000, expiry: "2026-12-03", strategyType: "BREAKOUT", direction: "BULLISH",
    entry: 100, stop: 80, target1: 130, target2: 160, spotAtEntry: 9000, score: 80, confidence: 75, grade: "A",
    reasons: [], regime: "BULLISH_TREND", strategyVersion: OPPORTUNITY_ENGINE_VERSION, source: "LIVE",
  });
  const stored = { ...opp, openedAt: "2026-12-02T04:00:00.000Z" };
  savePaperOpportunity(stored);
  return stored;
}

describe("intraday stock square-off at 15:15 IST", () => {
  it("squares off at 15:15 IST for a stock opened earlier in the session", () => {
    assert.equal(sessionCloseFor(ist("10:00").toISOString()).toISOString(), ist("15:15").toISOString());
    assert.equal(sessionCloseFor(ist("14:14").toISOString()).toISOString(), ist("15:15").toISOString());
  });

  it("an opening inside 15:15–15:30 is due at once, so it is never carried overnight", () => {
    assert.equal(sessionCloseFor(ist("15:15").toISOString()).toISOString(), ist("15:15").toISOString());
    assert.equal(sessionCloseFor(ist("15:29").toISOString()).toISOString(), ist("15:15").toISOString());
  });

  it("an opening from 15:30 onward rolls to the next session's square-off, as after-hours openings always did", () => {
    assert.equal(sessionCloseFor(ist("15:30").toISOString()).toISOString(), ist("15:15", "2026-12-04").toISOString());
  });

  it("stays open one second before 15:15, then exits EOD_EXIT at the last verified LIVE price", () => {
    const opp = openStock({ lastLivePrice: 105, lastLivePriceAt: ist("15:10").toISOString() });
    assert.equal(applyEndOfDay(opp, new Date(ist("15:15").getTime() - 1_000)), null, "not yet square-off");
    const res = applyEndOfDay(opp, ist("15:15"));
    assert.equal(res?.toStatus, "EOD_EXIT");
    assert.equal(getPaperOpportunity(opp.id)!.exitPrice, 105);
  });

  it("a LIVE price captured after 15:15 cannot price the exit", () => {
    const opp = openStock({ lastLivePrice: 118, lastLivePriceAt: ist("15:20").toISOString() });
    const res = applyEndOfDay(opp, ist("15:30"));
    assert.equal(res?.toStatus, "EOD_UNPRICED");
    assert.equal(getPaperOpportunity(opp.id)!.exitPrice, null);
  });

  it("leaves a multi-day swing stock and an option out of the square-off", () => {
    const swing = openStock({ lastLivePrice: 105, lastLivePriceAt: ist("15:10").toISOString() }, "SWING_V1_MODE_B");
    assert.equal(applyEndOfDay(swing, ist("15:30")), null, "swing carries overnight by design");
    const option = openOption("NIFTY");
    assert.equal(applyEndOfDay(option, ist("15:30")), null, "options use their own intraday exits");
  });
});

describe("MCX date-only option expiry closes at 23:30 IST", () => {
  it("puts an MCX expiry at 23:30 IST and an index expiry at 15:30 IST", () => {
    assert.equal(expiryInstant("2026-12-03", true).toISOString(), ist("23:30").toISOString());
    assert.equal(expiryInstant("2026-12-03").toISOString(), ist("15:30").toISOString());
    assert.equal(expiryInstant("2026-12-03T10:00:00Z", true).toISOString(), "2026-12-03T10:00:00.000Z", "a full ISO instant is used as given");
  });

  it("an MCX option on its expiry day is not expired at 16:00 IST", () => {
    const opp = openOption("CRUDEOIL");
    assert.equal(closeExpiredUnpriced(opp, ist("16:00")), null, "the MCX contract still trades until 23:30");
    const res = evaluatePaperOpportunity(opp, { currentPrice: 110, source: "LIVE", timestamp: ist("16:00").toISOString() });
    assert.notEqual(res.toStatus, "EXPIRED");
    assert.equal(getPaperOpportunity(opp.id)!.status, "OPEN");
  });

  it("an MCX option is expired once 23:30 IST on its expiry day has passed", () => {
    const opp = openOption("CRUDEOIL");
    assert.equal(closeExpiredUnpriced(opp, ist("23:31"))?.toStatus, "EOD_UNPRICED");
  });

  it("an index option on the same date is expired at 16:00 IST (its close is 15:30)", () => {
    const opp = openOption("NIFTY");
    assert.equal(closeExpiredUnpriced(opp, ist("16:00"))?.toStatus, "EOD_UNPRICED");
  });

  it("a LIVE quote stamped after expiry does not price the exit", () => {
    const opp = openOption("CRUDEOIL");
    const res = evaluatePaperOpportunity(opp, { currentPrice: 150, source: "LIVE", timestamp: ist("23:31").toISOString() });
    assert.equal(res.toStatus, "EOD_UNPRICED");
    const saved = getPaperOpportunity(opp.id)!;
    assert.equal(saved.status, "EOD_UNPRICED");
    assert.equal(saved.exitPrice, null);
    assert.equal(saved.realizedPnl, null);
  });
});
