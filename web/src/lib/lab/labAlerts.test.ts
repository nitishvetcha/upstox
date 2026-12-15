// Strategy Lab Telegram alerts: formatting, dedup and the 15:32 digest, with an injected sender (no network).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { PaperTrade } from "../paperTypes.ts";
import type { PaperOpportunity } from "../services/paperOpportunityStore.ts";
import { labEntryMessage, labEodDigest, labExitKind, labExitMessage, runLabAlerts, type LabAlertDeps } from "./labAlerts.ts";
import type { LabBarReadiness } from "./scanStatus.ts";

const NOW = new Date("2026-12-10T08:00:00.000Z"); // 13:30 IST, Thursday
const minsAgo = (m: number, from = NOW) => new Date(from.getTime() - m * 60_000).toISOString();

function trade(over: Partial<PaperTrade> = {}): PaperTrade {
  return {
    id: "t1", status: "OPEN", index: "nifty", instrumentType: "OPTION", strategy: "LONG_CALL" as PaperTrade["strategy"],
    createdAt: minsAgo(2), updatedAt: minsAgo(2), signalTimestamp: minsAgo(3), entryTimestamp: minsAgo(2), exitTimestamp: null,
    expiry: "2026-12-15",
    legs: [{ side: "BUY", type: "CE", strike: 26000, entryLtp: 100, entryFillPrice: 101, entryFillSource: "ASK" as never, currentPrice: null, exitPrice: null }],
    entryPrice: 101, currentPrice: null, exitPrice: null, quantity: 65, lots: 1, lotSize: 65,
    stopLoss: 70, target1: 160, target2: 160, realizedPnL: null, unrealizedPnL: null, maxProfit: null, maxLoss: null,
    exitReason: null, targetReached: null, recommendationScore: 0, confidence: 0, riskAmount: 2000, riskReward: 2,
    marketDataTimestamp: null, marketDataSource: "UPSTOX_LIVE", executionMode: "PAPER", opportunityId: "o1", entryQuoteAgeMs: 1200,
    strategyProfile: "lab-options-runner",
    ...over,
  } as PaperTrade;
}

const opp = {
  grade: "A+", spread: 0.8,
  labMeta: { bars: [...Array.from({ length: 21 }, () => ({ volume: 100 })), { volume: 250 }] },
} as unknown as PaperOpportunity;

function deps(over: Partial<LabAlertDeps> & { sent?: string[]; claimed?: Set<string> } = {}): LabAlertDeps & { sent: string[] } {
  const sent = over.sent ?? [];
  const claimed = over.claimed ?? new Set<string>();
  return {
    now: NOW, trades: [], opportunity: () => opp, readiness: [], dailyContext: [], spreadBlocks: () => 0,
    claim: (k) => (claimed.has(k) ? false : (claimed.add(k), true)),
    release: (k) => void claimed.delete(k),
    send: async (text) => (sent.push(text), true),
    ...over,
    sent,
  };
}

describe("lab alert formatting", () => {
  it("maps ledger exit reasons to the four alert kinds", () => {
    assert.equal(labExitKind("TARGET"), "TARGET");
    assert.equal(labExitKind("TRAILING_SL"), "TRAIL_STOP");
    assert.equal(labExitKind("BREAKEVEN_STOP"), "TRAIL_STOP");
    assert.equal(labExitKind("STOP_LOSS"), "STOP");
    assert.equal(labExitKind("OVERNIGHT_GAP_EXIT"), "STOP");
    assert.equal(labExitKind("EOD_SQUARE_OFF"), "EOD_EXIT");
    assert.equal(labExitKind("TIME_EXIT_EXPIRY"), "EOD_EXIT");
    assert.equal(labExitKind("MANUAL_CLOSE"), null);
    assert.equal(labExitKind("CANCELLED"), null);
  });

  it("focused NIFTY ORB entry has its own header, a 2R label and the lane's warning tags", () => {
    const focusedOpp = { ...opp, reasons: ["Focused NIFTY ORB CE on the 5m bar", "ONE_LOT_SL_OVER_TRADE_CAP: 1-lot stop-loss ₹2,600, above per-trade cap ₹375", "NEWS_SENTIMENT: opposes CE (score -0.50)"] } as unknown as PaperOpportunity;
    const text = labEntryMessage(trade({ strategyProfile: "lab-focused-nifty-orb" }), focusedOpp, NOW);
    assert.ok(text.split("\n")[1]!.startsWith("🎯 <b>[FOCUSED NIFTY ORB] — NIFTY ATM "), text.split("\n")[1]);
    assert.ok(text.includes("<b>2R target:</b>"));
    assert.ok(text.includes("⚠ <b>Warnings:</b> ONE_LOT_SL_OVER_TRADE_CAP"));
    assert.ok(text.includes("NEWS_SENTIMENT: opposes CE (score -0.50)"));
    assert.ok(!text.includes("STRATEGY LAB ·"));
    assert.ok(!labEntryMessage(trade({ strategyProfile: "lab-candle-5m" }), focusedOpp, NOW).includes("Warnings:"));
  });

  it("post-entry manager exits show the peak reached and the R locked at exit", () => {
    assert.equal(labExitKind("PROFIT_LOCK_EXIT"), "PROFIT_LOCK_EXIT");
    assert.equal(labExitKind("MOMENTUM_FADE_EXIT"), "MOMENTUM_FADE_EXIT");
    const text = labExitMessage(trade({ status: "CLOSED", exitReason: "PROFIT_LOCK_EXIT", exitPrice: 125, realizedPnL: 1100, riskAmount: 2000, peakNetR: 1.25 }), "PROFIT_LOCK_EXIT");
    assert.ok(text.includes("PROFIT_LOCK_EXIT at ₹125.0"));
    assert.ok(text.includes("Peak reached:</b> +1.25R → <b>locked at exit:</b> +0.55R"), text);
    assert.ok(!labExitMessage(trade({ status: "CLOSED", exitReason: "TARGET", realizedPnL: 10 }), "TARGET").includes("Peak reached"));
  });

  it("entry alert carries the lab header and every plan field", () => {
    const text = labEntryMessage(trade(), opp, NOW);
    assert.ok(text.split("\n")[1].startsWith("⚡ <b>STRATEGY LAB · OPTION RUNNER</b>"));
    for (const field of ["Grade:</b> A+", "NIFTY 26000 CE · exp 2026-12-15", "Entry LTP:</b> ₹100.0", "Max entry:", "Stop:</b> ₹70.0",
      "Target:</b> ₹160.0", "Mid spread:</b> 0.80%", "RVOL:</b> 2.50x", "DTE:</b> 3 trading days", "Net ₹ at target:</b> +₹"]) {
      assert.ok(text.includes(field), `missing ${field} in\n${text}`);
    }
    assert.ok(!text.includes("PAPER VALIDATION"), "not the Exec-V1 header");
    assert.ok(labEntryMessage(trade({ strategyProfile: "lab-candle-5m" }), null, NOW).split("\n")[1].startsWith("⚡ <b>STRATEGY LAB · 5M CANDLE</b>"));
  });

  it("missing evidence reads n/a, never a guess", () => {
    const text = labEntryMessage(trade(), null, NOW);
    assert.ok(text.includes("Grade:</b> UNGRADED"));
    assert.ok(text.includes("Mid spread:</b> n/a | <b>RVOL:</b> n/a"));
  });

  it("exit alert: win and loss headers, net R and net rupees", () => {
    const win = labExitMessage(trade({ status: "CLOSED", exitReason: "TRAILING_SL", exitPrice: 115, realizedPnL: 1380, riskAmount: 2000 }), "TRAIL_STOP");
    assert.ok(win.startsWith("✅ <b>STRATEGY LAB EXIT</b>"));
    assert.ok(win.includes("TRAIL_STOP at ₹115.0"));
    assert.ok(win.includes("+0.69R") && win.includes("+₹1,380"));
    const loss = labExitMessage(trade({ status: "STOPPED_OUT", exitReason: "STOP_LOSS", exitPrice: 70, realizedPnL: -2100 }), "STOP");
    assert.ok(loss.startsWith("🛑 <b>STRATEGY LAB EXIT</b>"));
    assert.ok(loss.includes("-1.05R") && loss.includes("−₹2,100"));
  });

  it("digest lists five indices, today's trades and the top gate rejections", () => {
    const readiness: LabBarReadiness[] = [
      { index: "NIFTY", timeframe: "5m", lane: "lab-options-runner", bars: 75, firstBar: "09:15", blocker: null, latest: { barTime: "15:25", outcome: "no afternoon break", volRatio: 1, rsi: 50, trend: null, gates: { trend: 4, prior_break: 9 } } },
      { index: "NIFTY", timeframe: "5m", lane: "lab-candle-5m", bars: 75, firstBar: "09:15", blocker: null, latest: { barTime: "15:25", outcome: "no breakout", volRatio: 1, rsi: 50, trend: null, gates: { rvol_gate: 12 } } },
      { index: "SENSEX", timeframe: "5m", lane: "lab-candle-5m", bars: 0, firstBar: null, blocker: "no completed bar yet", latest: null },
    ];
    const closed = trade({ status: "CLOSED", exitReason: "TARGET", exitTimestamp: "2026-12-10T08:30:00.000Z", realizedPnL: 3000, riskAmount: 2000 });
    const text = labEodDigest({
      day: "2026-12-10", readiness, spreadBlocks: 2, trades: [closed, trade({ id: "t2", status: "OPEN", unrealizedPnL: 450 })],
      dailyContext: [{ index: "NIFTY", date: "2026-12-10", state: "LOADED", bars: 60, atr14: 210.44, prev3DayHigh: 1, prev3DayLow: 1, error: null, attemptedAt: null }],
    });
    assert.ok(text.startsWith("📊 <b>STRATEGY LAB EOD SUMMARY</b> · 2026-12-10"));
    for (const index of ["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "SENSEX"]) assert.ok(text.includes(`• ${index}:`), index);
    assert.ok(text.includes("runner 75 bars ✓, candle 75 bars ✓ · ATR14 210.4"));
    assert.ok(text.includes("candle ✗ no completed bar yet"));
    assert.ok(text.includes("Closed today (1)") && text.includes("TARGET +1.50R +₹3,000"));
    assert.ok(text.includes("Open (1)") && text.includes("unrealized +₹450"));
    assert.ok(text.includes("rvol_gate 12 · prior_break 9 · trend 4 · spread 2"));
  });
});

describe("runLabAlerts", () => {
  it("sends one entry per trade ID across cycles", async () => {
    const d = deps({ trades: [trade()] });
    assert.deepEqual(await runLabAlerts(d), { entries: 1, exits: 0, digest: false });
    assert.deepEqual(await runLabAlerts(d), { entries: 0, exits: 0, digest: false });
    assert.equal(d.sent.length, 1);
  });

  it("a failed send releases the claim, so the next cycle retries", async () => {
    let up = false;
    const d = deps({ trades: [trade()], send: async (text) => (up ? (d.sent.push(text), true) : false) });
    assert.equal((await runLabAlerts(d)).entries, 0);
    up = true;
    assert.equal((await runLabAlerts(d)).entries, 1);
  });

  it("exit alert once per trade; entry and exit both go out when a trade opened and closed in one cycle", async () => {
    const closed = trade({ status: "TARGET_HIT", exitReason: "TARGET", exitTimestamp: minsAgo(1), exitPrice: 160, realizedPnL: 3700 });
    const d = deps({ trades: [closed] });
    assert.deepEqual(await runLabAlerts(d), { entries: 1, exits: 1, digest: false });
    assert.deepEqual(await runLabAlerts(d), { entries: 0, exits: 0, digest: false });
  });

  it("skips Exec-V1, other lab lanes, stale trades and manual closes", async () => {
    const d = deps({
      trades: [
        trade({ id: "a", strategyProfile: undefined }),
        trade({ id: "b", strategyProfile: "lab-stocks-intraday" }),
        trade({ id: "c", entryTimestamp: minsAgo(45) }),
        trade({ id: "d", entryTimestamp: minsAgo(45), status: "CLOSED", exitReason: "MANUAL_CLOSE", exitTimestamp: minsAgo(1) }),
      ],
    });
    assert.deepEqual(await runLabAlerts(d), { entries: 0, exits: 0, digest: false });
    assert.equal(d.sent.length, 0);
  });

  it("option runner entries reach Telegram only on a green or blue verdict; B grade is held back, not claimed", async () => {
    const d = deps({ trades: [trade()], opportunity: () => ({ ...opp, grade: "B" }) as PaperOpportunity });
    assert.deepEqual(await runLabAlerts(d), { entries: 0, exits: 0, digest: false });
    assert.equal(d.sent.length, 0);
  });

  it("5m candle entries still go out, on the paper line, whatever the grade", async () => {
    const d = deps({ trades: [trade({ strategyProfile: "lab-candle-5m" })], opportunity: () => ({ ...opp, grade: "B" }) as PaperOpportunity });
    assert.equal((await runLabAlerts(d)).entries, 1);
    assert.equal(d.sent[0].split("\n")[0], "<b>⚪ PAPER / RESEARCH ONLY · DO NOT BUY REAL MONEY</b>");
  });

  it("an exit is held back when its entry alert was never announced", async () => {
    const closed = trade({ status: "TARGET_HIT", exitReason: "TARGET", exitTimestamp: minsAgo(1), exitPrice: 160, realizedPnL: 3700 });
    const d = deps({ trades: [closed], announced: () => false });
    assert.deepEqual(await runLabAlerts(d), { entries: 1, exits: 0, digest: false });
  });

  it("an exit goes out after the entry claim expired when the trade records its entry alert", async () => {
    // Entry 90 min old: outside the 30-min entry window, so only the exit can send.
    const closed = trade({ status: "TARGET_HIT", exitReason: "TARGET", entryTimestamp: minsAgo(90), exitTimestamp: minsAgo(1), exitPrice: 160, realizedPnL: 3700, entryAlertStatus: "SENT" });
    const d = deps({ trades: [closed], announced: () => false });
    assert.deepEqual(await runLabAlerts(d), { entries: 0, exits: 1, digest: false });
  });

  it("marks the trade as announced only after its entry alert is delivered", async () => {
    const marked: string[] = [];
    const ok = deps({ trades: [trade()], markEntryAnnounced: (id) => void marked.push(id) });
    await runLabAlerts(ok);
    assert.deepEqual(marked, ["t1"]);
    const failing = deps({ trades: [trade({ id: "t2" })], send: async () => false, markEntryAnnounced: (id) => void marked.push(id) });
    await runLabAlerts(failing);
    assert.deepEqual(marked, ["t1"]);
  });

  it("digest once per day from 15:32 IST, not before, not on a holiday weekend", async () => {
    const at = (iso: string) => new Date(iso);
    const claimed = new Set<string>();
    assert.equal((await runLabAlerts(deps({ now: at("2026-12-10T10:01:00Z"), claimed }))).digest, false); // 15:31 IST
    assert.equal((await runLabAlerts(deps({ now: at("2026-12-10T10:02:00Z"), claimed }))).digest, true); // 15:32 IST
    assert.equal((await runLabAlerts(deps({ now: at("2026-12-10T10:03:00Z"), claimed }))).digest, false); // already sent
    assert.equal((await runLabAlerts(deps({ now: at("2026-12-12T10:02:00Z"), claimed }))).digest, false); // Saturday
    assert.equal((await runLabAlerts(deps({ now: at("2026-12-11T10:31:00Z"), claimed }))).digest, false); // 16:01 IST: too late
  });
});
