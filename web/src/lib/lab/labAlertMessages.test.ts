import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { LabAlertChannel, renderEntryAlert, renderExitAlert, renderEodSummary, shouldSendEod, type LabEntryAlert, type LabExitAlert, type LabEodSummary } from "./labAlertMessages.ts";

const entry = (over: Partial<LabEntryAlert> = {}): LabEntryAlert => ({
  tradeId: "pt_123", lane: "exec-v1.2", symbol: "NIFTY", strike: 24500, optionType: "CE", expiry: "2026-12-17",
  side: "BUY", qty: 75, lots: 1, entryPrice: 142.5, fillSide: "ask", spreadPct: 0.8, quoteAgeS: 1.2,
  premiumStop: 116.85, premiumStopPct: 18, underlyingLevel: 24410, t1: 178, t1R: 1.2, t2: 210, t2R: 2.1, beFloor: 150.2,
  setupReason: "ORB breakout", rvol: 2.1,
  grade: "A+", fillGrade: "Prime", maxEntry: 139.96, ltp: 139.5, capital1Lot: 10687.5, netT1: 2320.72,
  verdict: { state: "BUY", tone: "green", headline: "🟢 ACTIONABLE · BUY (1 LOT)", reason: "", buy: true, sendTelegram: true },
  ...over,
});

const exit = (over: Partial<LabExitAlert> = {}): LabExitAlert => ({
  tradeId: "pt_123", contract: "NIFTY 24500 CE · exp 2026-12-17", exitReason: "PROFIT_LOCK_EXIT", exitPrice: 170.1, peakR: 1.4, realizedR: 0.9, givebackPct: 44, thresholdPct: 45,
  period: "pre", minutes: 82, entrySlipBps: 100, exitSlipBps: 100, openBefore: 2, openAfter: 1, dailyNetR: 1.1, ...over,
});

describe("entry alert", () => {
  it("starts with the verdict line and carries grade, fill, price and 1-lot figures", () => {
    const out = renderEntryAlert(entry());
    const lines = out.split("\n");
    assert.equal(lines[0], "🟢 ACTIONABLE · BUY (1 LOT)");
    assert.equal(lines[1], "🟦 EXEC-V1 · SAME DAY · ENTRY");
    for (const field of [
      "Grade: A+ | Fill: PRIME",
      "Spread: 0.80% | Quote age: 1.2s",
      "Max entry: ₹139.96 | Live LTP: ₹139.50",
      "Entry: ₹142.50 | Simulated fill (ask-side depth)",
      "T1: ₹178.00 (+1.20R) | T2: ₹210.00 (+2.10R)",
      "1-lot capital: ₹10687.50 | Net T1: +₹2320.72",
    ]) assert.ok(out.includes(field), `missing ${field}`);
    assert.equal(lines.at(-1), "Trade ID: pt_123");
  });

  it("a missing verdict defaults to the exact paper line, never BUY", () => {
    const out = renderEntryAlert(entry({ verdict: null }));
    assert.equal(out.split("\n")[0], "⚪ PAPER / RESEARCH ONLY · DO NOT BUY REAL MONEY");
    assert.ok(!out.includes("BUY (1 LOT)"));
  });

  it("renders n/a for a missing display field, and still sends", () => {
    const out = renderEntryAlert(entry({ spreadPct: null, quoteAgeS: null, rvol: null, setupReason: null, maxEntry: null, netT1: null, grade: null, fillGrade: null }));
    assert.ok(out.includes("Grade: n/a | Fill: n/a"));
    assert.ok(out.includes("Spread: n/a% | Quote age: n/as"));
    assert.ok(out.includes("Max entry: n/a"));
    assert.ok(out.includes("Net T1: n/a"));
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
    assert.ok(out.startsWith("✅ 🟦 EXEC-V1 · SAME DAY · EXIT\nContract: NIFTY 24500 CE · exp 2026-12-17\nTrade ID: pt_123\nReason: PROFIT_LOCK_EXIT"));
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
    assert.ok(out.startsWith("📊 🟦 EXEC-V1 · SAME DAY · END OF DAY — 2026-12-11\n"));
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

describe("exec entry alert rationale line", () => {
  it("carries the one-line rationale with net R:R and DTE", async () => {
    const { renderEntryAlert } = await import("./labAlertMessages.ts");
    const text = renderEntryAlert({
      tradeId: "t9", lane: "exec-v1.2", symbol: "NIFTY", strike: 26000, optionType: "CE", expiry: "2026-12-15", side: "BUY",
      qty: 65, lots: 1, entryPrice: 100, fillSide: "ask", spreadPct: 0.84, quoteAgeS: 1.2, premiumStop: 80, premiumStopPct: 20,
      underlyingLevel: null, t1: 140, t1R: 2, t2: 160, t2R: 3, beFloor: null, setupReason: "ORB", rvol: null,
      grade: "A+", fillGrade: "Prime", maxEntry: 110, ltp: 100, capital1Lot: 6500, netT1: 2400, netRr: 1.94, dte: 3,
    } as Parameters<typeof renderEntryAlert>[0]);
    assert.ok(text.includes("Rationale: A+ setup · trend n/a · RVOL n/a · DTE 3 · spread 0.84% · quote 1.2s (Prime fill) · post-tax R:R 1.94"), text);
  });
});

describe("entry alert quantity for SENSEX", () => {
  it("shows the trade's 20-unit lot", async () => {
    const { renderEntryAlert } = await import("./labAlertMessages.ts");
    const text = renderEntryAlert({
      tradeId: "sx2", lane: "exec-v1.2", symbol: "SENSEX", strike: 84000, optionType: "CE", expiry: "2026-12-18", side: "BUY",
      qty: 20, lots: 1, entryPrice: 100, fillSide: "ask", spreadPct: 0.8, quoteAgeS: 1, premiumStop: 80, premiumStopPct: 20,
      underlyingLevel: null, t1: 140, t1R: 2, t2: 160, t2R: 3, beFloor: null, setupReason: null, rvol: null,
      grade: "A+", fillGrade: "Prime", maxEntry: 110, ltp: 100, capital1Lot: 2000, netT1: 800,
    } as Parameters<typeof renderEntryAlert>[0]);
    assert.ok(text.includes("Qty: 20 (1 lot)"), text);
  });
});
