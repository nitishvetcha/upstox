import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { dispatchPendingTradeAlerts, dispatchTradeMilestones, entryAlertFor, execAlertChannel, EXEC_V12_LANE } from "./execTradeAlerts.ts";
import { renderEntryAlert } from "../lab/labAlertMessages.ts";
import { EXEC_V1_2_FILTER_VERSION } from "./executionFilters.ts";
import { createPaperOpportunity } from "./paperOpportunityMonitor.ts";
import { savePaperOpportunity, type PaperOpportunity } from "./paperOpportunityStore.ts";
import { OPPORTUNITY_ENGINE_VERSION } from "../engine/opportunityEngine.ts";
import type { PaperTrade } from "../paperTypes.ts";

// Linked opportunities carry the conviction grade the verdict reads. Seeded once into a temp store.
before(() => {
  process.env.PAPER_OPPORTUNITY_DIR = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "exec-alerts-")), "paper-opps");
  for (const [id, grade] of [["opp_aplus", "A+"], ["opp_b", "B"]] as const) {
    const opp = createPaperOpportunity({
      instrumentType: "OPTION", underlying: "NIFTY", symbol: null, instrumentKey: "NSE_FO|TEST", optionType: "CE",
      strike: 24500, expiry: "2026-12-17", strategyType: "BREAKOUT", direction: "BULLISH",
      entry: 142.5, stop: 116.85, target1: 178, target2: 210, spotAtEntry: 24500, score: 80, confidence: 75, grade,
      reasons: [], regime: "BULLISH_TREND", strategyVersion: OPPORTUNITY_ENGINE_VERSION, source: "LIVE",
    });
    savePaperOpportunity({ ...opp, id, grade } as PaperOpportunity);
  }
});

const trade = (over: Record<string, unknown> = {}) =>
  ({
    id: "pt_1", index: "nifty", expiry: "2026-12-17", status: "OPEN", filterVersion: EXEC_V1_2_FILTER_VERSION,
    legs: [{ side: "BUY", type: "CE", strike: 24500 }], entryPrice: 142.5, entryTimestamp: "2026-12-11T05:00:00.000Z",
    exitTimestamp: null, exitPrice: null, exitReason: null, stopLoss: 116.85, target1: 178, target2: 210,
    quantity: 75, lots: 1, realizedPnL: null, riskAmount: 1000, peakNetR: null, entrySpreadPct: 0.8,
    entryQuoteAgeMs: 1200, strategy: "ORB", entryAlertStatus: null, exitAlertStatus: null,
    opportunityId: "opp_aplus", ...over,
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
    recordEntryBuy(id: string) {
      const t = trades.find((x) => x.id === id);
      if (!t) return false;
      t.entryBuy = true;
      return true;
    },
    recordMilestone(id: string, key: string) {
      const t = trades.find((x) => x.id === id);
      if (!t) return false;
      t.milestonesSent = [...(t.milestonesSent ?? []), key];
      return true;
    },
  };
}

// 10 minutes after the trade's entry: inside the 30-minute entry window.
const now = new Date("2026-12-11T05:10:00.000Z");
const okSender = (sent: string[]) => async (text: string) => { sent.push(text); return true; };

it("entry alert warns when one lot loses more than the per-trade limit", () => {
  const prev = [process.env.ACCOUNT_CAPITAL, process.env.RISK_PER_TRADE_PERCENT];
  process.env.ACCOUNT_CAPITAL = "25000";
  process.env.RISK_PER_TRADE_PERCENT = "1.5";
  try {
    assert.match(renderEntryAlert(entryAlertFor(trade(), { grade: "A+", lockedOut: false, now })), /⚠️ 1 lot costs .* above your own limit of ₹375 per trade/u);
  } finally {
    for (const [i, k] of ["ACCOUNT_CAPITAL", "RISK_PER_TRADE_PERCENT"].entries()) {
      if (prev[i] === undefined) delete process.env[k];
      else process.env[k] = prev[i];
    }
  }
});

describe("dispatchPendingTradeAlerts", () => {
  it("sends the entry alert once for an A+ open exec-v1.2 trade and records SENT", async () => {
    const t = trade({ legs: [{ side: "BUY", type: "CE", strike: 24500, entryLtp: 139.5 }] });
    const ledger = fakeLedger([t]);
    const sent: string[] = [];
    assert.equal(await dispatchPendingTradeAlerts(ledger, now, okSender(sent)), 1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].split("\n")[0], "🟢 ACTIONABLE · BUY (1 LOT)");
    assert.match(sent[0], /🟦 EXEC-V1 · SAME DAY · ENTRY/u);
    assert.match(sent[0], /Trade ID: pt_1/);
    assert.equal(t.entryAlertStatus, "SENT");
    assert.equal(await dispatchPendingTradeAlerts(ledger, now, okSender(sent)), 0);
    assert.equal(sent.length, 1, "a recorded entry is never re-sent");
  });

  it("a delivered entry that reads BUY sets entryBuy; a WAIT entry does not", async () => {
    const wait = trade();
    const waitSent: string[] = [];
    assert.equal(await dispatchPendingTradeAlerts(fakeLedger([wait]), now, okSender(waitSent)), 0);
    assert.equal(waitSent.length, 0, "a WAIT entry is not sent to Telegram");
    assert.equal(wait.entryAlertStatus, null, "and stays pending, so it sends if it turns BUY");
    assert.notEqual(wait.entryBuy, true, "no live price reads WAIT, so no BUY flag");
    const buy = trade({ id: "pt_buy", legs: [{ side: "BUY", type: "CE", strike: 24500, entryLtp: 139.5 }] });
    const sent: string[] = [];
    await dispatchPendingTradeAlerts(fakeLedger([buy]), now, okSender(sent));
    assert.equal(sent[0].split("\n")[0], "🟢 ACTIONABLE · BUY (1 LOT)");
    assert.equal(buy.entryBuy, true);
  });

  it("sends the exit alert for a closed exec-v1.2 trade and skips other lanes and pending trades", async () => {
    const closed = trade({ id: "pt_2", status: "STOPPED_OUT", exitTimestamp: "2026-12-11T05:40:00.000Z", exitPrice: 116.85, exitReason: "STOP_LOSS", realizedPnL: -1000, entryAlertStatus: "SENT" });
    const oldLane = trade({ id: "pt_3", status: "OPEN", filterVersion: "exec-v1.1" });
    const pending = trade({ id: "pt_4", status: "PENDING" });
    const sent: string[] = [];
    assert.equal(await dispatchPendingTradeAlerts(fakeLedger([closed, oldLane, pending]), now, okSender(sent)), 1);
    assert.equal(sent.length, 1);
    assert.match(sent[0], /🟦 EXEC-V1 · SAME DAY · EXIT\nContract: NIFTY 24500 CE/u);
    assert.match(sent[0], /Trade ID: pt_2/);
    assert.equal(oldLane.entryAlertStatus, null);
    assert.equal(pending.entryAlertStatus, null);
  });

  it("holds back the exit of a trade whose entry was never announced", async () => {
    const closed = trade({ id: "pt_5", status: "STOPPED_OUT", exitTimestamp: "2026-12-11T05:40:00.000Z", exitPrice: 116.85, exitReason: "STOP_LOSS", realizedPnL: -1000 });
    const sent: string[] = [];
    assert.equal(await dispatchPendingTradeAlerts(fakeLedger([closed]), now, okSender(sent)), 0);
    assert.equal(sent.length, 0);
    assert.equal(closed.exitAlertStatus, null);
  });

  it("sends nothing and records nothing for a trade with no trade_id", async () => {
    const t = trade({ id: "" });
    const sent: string[] = [];
    assert.equal(await dispatchPendingTradeAlerts(fakeLedger([t]), now, okSender(sent)), 0);
    assert.equal(sent.length, 0);
    assert.equal(t.entryAlertStatus, null);
  });

  it("never sends B-grade entries or Rejected fills, and records nothing for them", async () => {
    const bGrade = trade({ id: "pt_b", opportunityId: "opp_b" });
    const wide = trade({ id: "pt_wide", entrySpreadPct: 3.5 });
    const sent: string[] = [];
    assert.equal(await dispatchPendingTradeAlerts(fakeLedger([bGrade, wide]), now, okSender(sent)), 0);
    assert.equal(sent.length, 0);
    assert.equal(bGrade.entryAlertStatus, null);
    assert.equal(wide.entryAlertStatus, null);
  });

  it("does not send an entry older than the 30-minute window", async () => {
    const stale = trade({ id: "pt_stale", entryTimestamp: "2026-12-11T04:00:00.000Z" });
    const sent: string[] = [];
    assert.equal(await dispatchPendingTradeAlerts(fakeLedger([stale]), now, okSender(sent)), 0);
    assert.equal(sent.length, 0);
    assert.equal(stale.entryAlertStatus, null);
  });

  // Last on purpose: the channel is a module singleton, so this failure pauses the lane for the rest of the file.
  it("records ALERT_FAILED, pauses the lane, and does not retry a failed entry", async () => {
    const t = trade({ id: "pt_9", legs: [{ side: "BUY", type: "CE", strike: 24500, entryLtp: 139.5 }] }); // BUY, so it is sent and can fail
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

// Entry verdict: the first line of the alert. The trade's Max Entry for these numbers is 139.96 (labCardMoney, 75 qty).
describe("exec-v1.2 entry verdict", () => {
  const priced = (entryLtp: number) => trade({ legs: [{ side: "BUY", type: "CE", strike: 24500, entryLtp }] });
  const firstLine = (t: PaperTrade, ctx?: { grade?: string | null; lockedOut?: boolean | null }) => renderEntryAlert(entryAlertFor(t, ctx)).split("\n")[0];

  it("reads BUY only for A+ or A, Prime fill, LTP within Max Entry, breaker normal", () => {
    assert.equal(firstLine(priced(139.5), { grade: "A+", lockedOut: false }), "🟢 ACTIONABLE · BUY (1 LOT)");
    assert.equal(firstLine(priced(139.5), { grade: "A", lockedOut: false }), "🟢 ACTIONABLE · BUY (1 LOT)");
  });

  it("waits above Max Entry", () => {
    assert.equal(firstLine(priced(142.5), { grade: "A+", lockedOut: false }), "🔵 NOT ACTIONABLE · WAIT (ABOVE MAX ENTRY)");
  });

  it("skips low conviction and blocks on lockout", () => {
    assert.equal(firstLine(priced(139.5), { grade: "B", lockedOut: false }), "🟡 NOT ACTIONABLE · SKIP (LOW CONVICTION)");
    assert.equal(firstLine(priced(139.5), { grade: "A+", lockedOut: true }), "🔴 DO NOT BUY · BLOCKED");
  });

  it("never reads BUY with no context: unknown breaker blocks before conviction is read", () => {
    assert.equal(firstLine(priced(139.5)), "🔴 DO NOT BUY · BLOCKED");
    assert.equal(firstLine(priced(139.5), { grade: "A+" }), "🔴 DO NOT BUY · BLOCKED");
  });

  it("a Rejected fill (spread above the gate) blocks even at A+", () => {
    const wide = trade({ legs: [{ side: "BUY", type: "CE", strike: 24500, entryLtp: 139.5 }], entrySpreadPct: 3.5 });
    assert.equal(firstLine(wide, { grade: "A+", lockedOut: false }), "🔴 DO NOT BUY · BLOCKED");
  });

  it("fills the grade, fill, Max Entry, LTP and 1-lot fields the alert shows", () => {
    const a = entryAlertFor(priced(139.5), { grade: "A+", lockedOut: false });
    assert.equal(a.grade, "A+");
    assert.equal(a.fillGrade, "Prime");
    assert.equal(a.maxEntry, 139.96);
    assert.equal(a.ltp, 139.5);
    assert.equal(a.capital1Lot, 10687.5);
  });
});

describe("entry alert sizing uses the trade's own lot (SENSEX 20)", () => {
  it("Qty and 1-lot capital follow the trade's quantity", async () => {
    const { entryAlertFor } = await import("./execTradeAlerts.ts");
    const trade = {
      id: "sx1", status: "OPEN", index: "SENSEX", instrumentType: "OPTION", expiry: "2026-12-18", quantity: 20, lots: 1, lotSize: 20,
      entryPrice: 100, stopLoss: 80, target1: 140, target2: 160, entrySpreadPct: 0.8, entryQuoteAgeMs: 1000,
      legs: [{ side: "BUY", type: "CE", strike: 84000, entryLtp: 100, entryFillPrice: 100 }],
    } as unknown as Parameters<typeof entryAlertFor>[0];
    const alert = entryAlertFor(trade, { grade: "A+" });
    assert.equal(alert.qty, 20);
    assert.equal(alert.capital1Lot, 2000, "entry 100 × 20 units");
  });
});

describe("dispatchTradeMilestones", () => {
  const open = (over: Record<string, unknown> = {}) =>
    trade({
      status: "OPEN", entryBuy: true, lots: 1, quantity: 65, entryPrice: 100, target1: 140, stopLoss: 80, riskAmount: 10_000,
      currentPrice: 134, marketDataTimestamp: new Date(now.getTime() - 10_000).toISOString(), milestonesSent: [],
      index: "NIFTY", expiry: "2026-12-18", legs: [{ side: "BUY", type: "CE", strike: 26000, entryLtp: 100, entryFillPrice: 100 }],
      ...over,
    });

  it("sends the T1 approach once, records it on the trade, and does not repeat it", async () => {
    const t = open();
    const ledger = fakeLedger([t]);
    const sent: string[] = [];
    assert.equal(await dispatchTradeMilestones(ledger, now, okSender(sent)), 1);
    assert.match(sent[0], /APPROACHING T1 \(85%\+\) · TRAIL STOP OR BOOK PARTIAL/);
    assert.deepEqual(t.milestonesSent, ["T1_85"]);
    assert.equal(await dispatchTradeMilestones(ledger, now, okSender(sent)), 0);
    assert.equal(sent.length, 1);
  });

  it("a failed send is not recorded, so the next cycle retries it", async () => {
    const t = open();
    const ledger = fakeLedger([t]);
    assert.equal(await dispatchTradeMilestones(ledger, now, async () => false), 0);
    assert.deepEqual(t.milestonesSent, []);
    const sent: string[] = [];
    assert.equal(await dispatchTradeMilestones(ledger, now, okSender(sent)), 1);
  });

  it("a trade whose entry was not a BUY never gets milestones", async () => {
    const sent: string[] = [];
    assert.equal(await dispatchTradeMilestones(fakeLedger([open({ entryBuy: null })]), now, okSender(sent)), 0);
    assert.equal(sent.length, 0);
  });

  it("a stale or missing quote sends nothing (fail closed)", async () => {
    const sent: string[] = [];
    assert.equal(await dispatchTradeMilestones(fakeLedger([open({ marketDataTimestamp: new Date(now.getTime() - 300_000).toISOString() })]), now, okSender(sent)), 0);
    assert.equal(await dispatchTradeMilestones(fakeLedger([open({ currentPrice: null })]), now, okSender(sent)), 0);
    assert.equal(sent.length, 0);
  });

  it("a two-lot trade is outside the one-lot calibration and gets nothing", async () => {
    const sent: string[] = [];
    assert.equal(await dispatchTradeMilestones(fakeLedger([open({ lots: 2 })]), now, okSender(sent)), 0);
  });
});
