import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { LabAlertChannel, renderEntryAlert, renderExitAlert, renderEodSummary, shouldSendEod, type LabEntryAlert, type LabExitAlert, type LabEodSummary } from "./labAlertMessages.ts";

const entry = (over: Partial<LabEntryAlert> = {}): LabEntryAlert => ({
  tradeId: "pt_123", lane: "exec-v1.2", symbol: "NIFTY", strike: 24500, optionType: "CE", expiry: "2026-12-17",
  side: "BUY", qty: 75, lots: 1, entryPrice: 142.5, fillSide: "ask", spreadPct: 0.8, quoteAgeS: 1.2,
  premiumStop: 116.85, premiumStopPct: 18, underlyingLevel: 24410, t1: 178, t1R: 1.2, t2: 210, t2R: 2.1, beFloor: 150.2,
  setupReason: "ORB breakout", rvol: 2.1, ...over,
});

const exit = (over: Partial<LabExitAlert> = {}): LabExitAlert => ({
  tradeId: "pt_123", exitReason: "PROFIT_LOCK_EXIT", exitPrice: 170.1, peakR: 1.4, realizedR: 0.9, givebackPct: 44, thresholdPct: 45,
  period: "pre", minutes: 82, entrySlipBps: 100, exitSlipBps: 100, openBefore: 2, openAfter: 1, dailyNetR: 1.1, ...over,
});

describe("entry alert", () => {
  it("renders every required line in the spec order, with the trade id last", () => {
    const lines = renderEntryAlert(entry()).split("\n");
    assert.equal(lines[1], "⚡ STRATEGY LAB ENTRY");
    assert.equal(lines[2], "Lane: exec-v1.2 | Paper");
    assert.equal(lines[3], "Instrument: NIFTY 24500 CE (2026-12-17)");
    assert.equal(lines[5], "Entry: ₹142.50 | Simulated fill (ask-side depth)");
    assert.equal(lines[6], "Spread at entry: 0.80% | Quote age: 1.2s");
    assert.equal(lines[7], "Stop: ₹116.85 (18.00% premium | underlying invalidation @ 24410.00)");
    assert.equal(lines[8], "T1: ₹178.00 (+1.20R) | T2: ₹210.00 (+2.10R)");
    assert.equal(lines.at(-1), "Trade ID: pt_123");
    assert.equal(lines.length, 13);
    assert.equal(lines[0], "⚪ PAPER / RESEARCH ONLY · DO NOT BUY");
  });

  it("renders n/a for a missing display field, and still sends", () => {
    const out = renderEntryAlert(entry({ spreadPct: null, quoteAgeS: null, rvol: null, setupReason: null }));
    assert.ok(out.includes("Spread at entry: n/a% | Quote age: n/as"));
    assert.ok(out.includes("| RVOL n/a×"));
    assert.ok(out.includes("Reason: n/a |"));
  });

  it("throws without a trade_id, so nothing is sent", () => {
    assert.throws(() => renderEntryAlert(entry({ tradeId: null })), /no trade_id/);
    assert.throws(() => renderEntryAlert(entry({ tradeId: "" })), /no trade_id/);
  });
});

describe("exit alert", () => {
  it("renders the exit lines, with the threshold period", () => {
    const out = renderExitAlert(exit());
    assert.ok(out.startsWith("🛑 STRATEGY LAB EXIT\nTrade ID: pt_123\nReason: PROFIT_LOCK_EXIT"));
    assert.ok(out.includes("Exit: ₹170.10 | Peak R reached: +1.40R"));
    assert.ok(out.includes("Peak giveback: 44.0% (threshold 45% pre-14:00)"));
    assert.ok(out.includes("Ledger: 2 open → 1 open | Daily net R: +1.10"));
  });

  it("throws without a trade_id", () => {
    assert.throws(() => renderExitAlert(exit({ tradeId: undefined })), /no trade_id/);
  });
});

describe("EOD summary", () => {
  const eod: LabEodSummary = {
    date: "2026-12-11", closed: 3, wins: 2, losses: 1, grossR: 1.8, netR: 1.5, exitReasons: { PROFIT_LOCK_EXIT: 1, TIME_STOP: 2 },
    avgSpreadPct: 0.9, avgExitSlipBps: 100, openCarried: 0, readinessClosed: 3, pf: 2.4, maxDdR: 0.6, gateAlerts: [],
  };
  it("renders each line, with comma-separated exit reason counts", () => {
    const out = renderEodSummary(eod);
    assert.ok(out.startsWith("📊 STRATEGY LAB EOD — 2026-12-11\n"));
    assert.ok(out.includes("Exit reasons: PROFIT_LOCK_EXIT: 1, TIME_STOP: 2"));
    assert.ok(out.includes("Readiness ledger: 3 / 250 closed trades (exec-v1.2 only)"));
    assert.ok(out.endsWith("⚠️ Gate alerts: none | Next milestone: 250 trades"));
  });
});

describe("EOD timing", () => {
  const at = (hhmm: string) => new Date(`2026-12-11T${hhmm}:00+05:30`);
  it("sends once in 15:32 to 16:00 IST, and only when a trade closed", () => {
    assert.equal(shouldSendEod(at("15:31"), 2, false), false);
    assert.equal(shouldSendEod(at("15:32"), 2, false), true);
    assert.equal(shouldSendEod(at("15:59"), 2, false), true);
    assert.equal(shouldSendEod(at("16:00"), 2, false), false);
    assert.equal(shouldSendEod(at("15:40"), 0, false), false, "zero-trade day is skipped");
    assert.equal(shouldSendEod(at("15:40"), 2, true), false, "already sent today");
  });
});

describe("alert channel", () => {
  it("a failed send pauses the lane and marks the channel down; recovery sends one ALERT_CHANNEL_DOWN and resumes", async () => {
    const ch = new LabAlertChannel();
    const sent: string[] = [];
    const down = async (t: string) => { sent.push(t); return false; };
    const up = async (t: string) => { sent.push(t); return true; };

    assert.equal(await ch.send("exec-v1.2", "entry", down), "ALERT_FAILED");
    assert.equal(ch.isLanePaused("exec-v1.2"), true);

    assert.equal(await ch.send("exec-v1.2", "exit", up), "SENT");
    assert.equal(ch.isLanePaused("exec-v1.2"), false);
    assert.equal(sent.filter((t) => t.startsWith("ALERT_CHANNEL_DOWN")).length, 1);

    await ch.send("exec-v1.2", "next", up);
    assert.equal(sent.filter((t) => t.startsWith("ALERT_CHANNEL_DOWN")).length, 1, "recovery message is sent once");
  });
});
