import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  buildDailySummary,
  buildEarlyTokenWarning,
  buildPreMarketCheck,
  heartbeatSlot,
  resetHeartbeatMarkers,
  runDailyHeartbeat,
  type HeartbeatDeps,
} from "./dailyHeartbeat.ts";

// 2099-01-05 is a Monday. IST = UTC + 5:30.
const MON_0912_IST = new Date("2099-01-05T03:42:00.000Z");
const MON_1547_IST = new Date("2099-01-05T10:17:00.000Z");
const MON_1540_IST = new Date("2099-01-05T10:10:00.000Z");
const MON_1200_IST = new Date("2099-01-05T06:30:00.000Z");
const MON_0925_IST = new Date("2099-01-05T03:55:00.000Z");
const SUN_0912_IST = new Date("2099-01-04T03:42:00.000Z");
const MON_0830_IST = new Date("2099-01-05T03:00:00.000Z");
const MON_0839_IST = new Date("2099-01-05T03:09:00.000Z");
const MON_0840_IST = new Date("2099-01-05T03:10:00.000Z");
const MON_0829_IST = new Date("2099-01-05T02:59:00.000Z");

const OK_PERSISTENCE = { tone: "ok" as const, text: "Cloud persistence on: DATABASE_URL is set and no checkpoint error is recorded." };
const EPHEMERAL = { tone: "bad" as const, text: "Ephemeral disk warning: DATABASE_URL is not set, so the paper ledger is lost on a redeploy." };

function deps(over: Partial<HeartbeatDeps> = {}) {
  const sent: string[] = [];
  const d: HeartbeatDeps = {
    tokenStatus: async () => "MISSING",
    readiness: async () => [{ strategy: "NIFTY_OPTIONS", completedTrades: 3, wins: 2, losses: 1, netR: 1.4, profitFactor: 2.1, verdict: "NOT_READY" }],
    openSwing: async () => [{ symbol: "BEL", entry: 300, stop: 285, target: 337.5, status: "OPEN" }],
    ledger: async () => ({ closedTrades: 5, winRate: 60, grossPnL: 1200, totalCosts: 300, netPnL: 900 }),
    breakers: async () => [{ scope: "Exec-V1", status: "NORMAL", isTradeAllowed: true, activeReasons: [] }],
    persistence: () => OK_PERSISTENCE,
    send: async (text) => {
      sent.push(text);
      return { success: true };
    },
    appBaseUrl: "https://example.test",
    ...over,
  };
  return { d, sent };
}

describe("heartbeat windows", () => {
  it("maps 09:12 IST to the pre-market check and 15:47 IST to the summary on a trading day", () => {
    assert.equal(heartbeatSlot(MON_0912_IST), "TOKEN_CHECK");
    assert.equal(heartbeatSlot(MON_1547_IST), "DAILY_SUMMARY");
  });

  it("does not treat the 15:40 swing scan time as the summary", () => {
    assert.equal(heartbeatSlot(MON_1540_IST), null);
  });

  it("is silent outside the windows and on weekends", () => {
    assert.equal(heartbeatSlot(MON_1200_IST), null);
    assert.equal(heartbeatSlot(MON_0925_IST), null);
    assert.equal(heartbeatSlot(SUN_0912_IST), null);
  });
});

describe("09:10 IST pre-market check", () => {
  beforeEach(() => resetHeartbeatMarkers());

  it("reports an expired token with the reconnect link", async () => {
    const { d, sent } = deps({ tokenStatus: async () => "EXPIRED" });
    const r = await runDailyHeartbeat(MON_0912_IST, d);
    assert.equal(r.sent, true);
    assert.equal(r.reason, "REMINDER_SENT");
    assert.equal(sent.length, 1);
    assert.match(sent[0], /NOT VALID/);
    assert.match(sent[0], /https:\/\/example\.test\/api\/auth\/upstox\/start/);
    assert.match(sent[0], /EXPIRED/);
  });

  it("still sends a usable token as VALID, with the persistence state", async () => {
    const { d, sent } = deps({ tokenStatus: async () => "CONFIGURED_UNVERIFIED" });
    const r = await runDailyHeartbeat(MON_0912_IST, d);
    assert.equal(r.reason, "CHECK_SENT");
    assert.equal(sent.length, 1);
    assert.match(sent[0], /Upstox token:<\/b> VALID/);
    assert.match(sent[0], /Cloud persistence on/);
    assert.doesNotMatch(sent[0], /Reconnect/);
  });

  it("names the ephemeral disk when DATABASE_URL is not set", async () => {
    const { d, sent } = deps({ tokenStatus: async () => "CONFIGURED_UNVERIFIED", persistence: () => EPHEMERAL });
    await runDailyHeartbeat(MON_0912_IST, d);
    assert.match(sent[0], /Ephemeral disk warning/);
  });

  it("is idempotent: a second run on the same IST date does not send again", async () => {
    const { d, sent } = deps();
    await runDailyHeartbeat(MON_0912_IST, d);
    const again = await runDailyHeartbeat(MON_0912_IST, d);
    assert.equal(again.reason, "ALREADY_SENT_TODAY");
    assert.equal(sent.length, 1);
  });

  it("falls back to a relative link when no base URL is configured", () => {
    assert.match(buildPreMarketCheck("MISSING", OK_PERSISTENCE), /\/api\/auth\/upstox\/start/);
  });
});

describe("15:45 IST daily summary", () => {
  beforeEach(() => resetHeartbeatMarkers());

  it("sends money after charges, breakers, persistence, readiness and open swing once per day", async () => {
    const { d, sent } = deps();
    const r = await runDailyHeartbeat(MON_1547_IST, d);
    assert.equal(r.reason, "SUMMARY_SENT");
    assert.equal(sent.length, 1);
    assert.match(sent[0], /Gross ₹1,200 − charges ₹300 = net ₹900/);
    assert.match(sent[0], /Resolved trades: 5 · win rate 60%/);
    assert.match(sent[0], /Exec-V1: circuit breaker normal/);
    assert.match(sent[0], /Cloud persistence on/);
    assert.match(sent[0], /NIFTY_OPTIONS/);
    assert.match(sent[0], /win rate 67%/);
    assert.match(sent[0], /BEL: entry ₹300\.00/);

    const again = await runDailyHeartbeat(MON_1547_IST, d);
    assert.equal(again.reason, "ALREADY_SENT_TODAY");
    assert.equal(sent.length, 1);
  });

  it("shows a paused breaker with its reasons", () => {
    const text = buildDailySummary(
      "2099-01-05",
      [],
      [],
      {
        ledger: { closedTrades: 0, winRate: null, grossPnL: 0, totalCosts: 0, netPnL: 0 },
        breakers: [{ scope: "lab-candle-5m", status: "HEAT_STOP", isTradeAllowed: false, activeReasons: ["2 stop losses"] }],
        persistence: OK_PERSISTENCE,
      },
    );
    assert.match(text, /lab-candle-5m: new trades paused \(heat stop\): 2 stop losses/);
    assert.match(text, /win rate n\/a/);
  });

  it("states that there are no open swing positions when none are open", () => {
    const text = buildDailySummary("2099-01-05", [], [], {
      ledger: { closedTrades: 0, winRate: null, grossPnL: 0, totalCosts: 0, netPnL: 0 },
      breakers: [],
      persistence: OK_PERSISTENCE,
    });
    assert.match(text, /No open swing-v1 positions/);
  });

  it("reports a failed send rather than claiming success", async () => {
    const { d } = deps({ send: async () => ({ success: false, error: "boom" }) });
    const r = await runDailyHeartbeat(MON_1547_IST, d);
    assert.equal(r.sent, false);
    assert.match(r.reason, /SEND_FAILED: boom/);
  });
});

describe("08:30 IST early token warning", () => {
  beforeEach(() => resetHeartbeatMarkers());

  it("claims the 08:30 to 08:39 window on a trading day, and nothing either side", () => {
    assert.equal(heartbeatSlot(MON_0830_IST), "EARLY_TOKEN_CHECK");
    assert.equal(heartbeatSlot(MON_0839_IST), "EARLY_TOKEN_CHECK");
    assert.equal(heartbeatSlot(MON_0829_IST), null);
    assert.equal(heartbeatSlot(MON_0840_IST), null);
    assert.equal(heartbeatSlot(new Date("2099-01-04T03:00:00.000Z")), null, "Sunday");
  });

  it("warns when the token is missing, naming the 08:50 digest and the reconnect link", async () => {
    const { d, sent } = deps({ tokenStatus: async () => "MISSING" });
    const r = await runDailyHeartbeat(MON_0830_IST, d);
    assert.equal(r.sent, true);
    assert.equal(r.reason, "EARLY_WARNING_SENT");
    assert.match(sent[0]!, /Upstox login needed · 08:30 IST/);
    assert.match(sent[0]!, /08:50/);
    assert.match(sent[0]!, /https:\/\/example\.test\/api\/auth\/upstox\/start/);
  });

  it("sends nothing at all when the token is already usable", async () => {
    const { d, sent } = deps({ tokenStatus: async () => "CONFIGURED_UNVERIFIED" });
    const r = await runDailyHeartbeat(MON_0830_IST, d);
    assert.equal(r.sent, false);
    assert.equal(r.reason, "TOKEN_VALID_NO_WARNING");
    assert.equal(sent.length, 0);
  });

  it("warns once per day, not on every tick in the window", async () => {
    const { d, sent } = deps({ tokenStatus: async () => "EXPIRED" });
    assert.equal((await runDailyHeartbeat(MON_0830_IST, d)).sent, true);
    const second = await runDailyHeartbeat(MON_0839_IST, d);
    assert.equal(second.sent, false);
    assert.equal(second.reason, "ALREADY_SENT_TODAY");
    assert.equal(sent.length, 1);
  });

  it("a token that only expires later in the window still gets its warning", async () => {
    let status = "CONFIGURED_UNVERIFIED";
    const { d, sent } = deps({ tokenStatus: async () => status });
    assert.equal((await runDailyHeartbeat(MON_0830_IST, d)).reason, "TOKEN_VALID_NO_WARNING");
    status = "EXPIRED";
    assert.equal((await runDailyHeartbeat(MON_0839_IST, d)).sent, true, "the day was not consumed by the valid check");
    assert.equal(sent.length, 1);
  });

  it("a failed send does not consume the day's one warning", async () => {
    const fail = deps({ tokenStatus: async () => "MISSING", send: async () => ({ success: false, error: "telegram down" }) });
    const first = await runDailyHeartbeat(MON_0830_IST, fail.d);
    assert.equal(first.sent, false);
    assert.match(first.reason, /SEND_FAILED/);
    const ok = deps({ tokenStatus: async () => "MISSING" });
    assert.equal((await runDailyHeartbeat(MON_0839_IST, ok.d)).sent, true, "the retry goes through");
  });

  it("does not disturb the 09:10 pre-market check", () => {
    assert.equal(heartbeatSlot(MON_0912_IST), "TOKEN_CHECK");
    assert.match(buildPreMarketCheck("MISSING", OK_PERSISTENCE), /Pre-market check · 09:10 IST/);
  });

  it("builds a warning that never claims the token is fine", () => {
    const text = buildEarlyTokenWarning("EXPIRED", "https://example.test");
    assert.match(text, /NOT VALID/);
    assert.ok(!/VALID \(status/.test(text.replace("NOT VALID", "")), "no contradictory VALID line");
  });
});
