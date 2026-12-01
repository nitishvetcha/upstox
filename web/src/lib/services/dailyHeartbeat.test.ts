import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  buildDailySummary,
  buildTokenReminder,
  heartbeatSlot,
  resetHeartbeatMarkers,
  runDailyHeartbeat,
  type HeartbeatDeps,
} from "./dailyHeartbeat.ts";

// 2099-01-05 is a Monday. IST = UTC + 5:30.
const MON_0912_IST = new Date("2099-01-05T03:42:00.000Z");
const MON_1540_IST = new Date("2099-01-05T10:10:00.000Z");
const MON_1200_IST = new Date("2099-01-05T06:30:00.000Z");
const MON_0925_IST = new Date("2099-01-05T03:55:00.000Z");
const SUN_0912_IST = new Date("2099-01-04T03:42:00.000Z");

function deps(over: Partial<HeartbeatDeps> = {}) {
  const sent: string[] = [];
  const d: HeartbeatDeps = {
    tokenStatus: async () => "MISSING",
    readiness: async () => [{ strategy: "NIFTY_OPTIONS", completedTrades: 3, wins: 2, losses: 1, netR: 1.4, profitFactor: 2.1, verdict: "NOT_READY" }],
    openSwing: async () => [{ symbol: "BEL", entry: 300, stop: 285, target: 337.5, status: "OPEN" }],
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
  it("maps 09:10 IST to the token check and 15:40 IST to the summary on a trading day", () => {
    assert.equal(heartbeatSlot(MON_0912_IST), "TOKEN_CHECK");
    assert.equal(heartbeatSlot(MON_1540_IST), "DAILY_SUMMARY");
  });

  it("is silent outside the windows and on weekends", () => {
    assert.equal(heartbeatSlot(MON_1200_IST), null);
    assert.equal(heartbeatSlot(MON_0925_IST), null);
    assert.equal(heartbeatSlot(SUN_0912_IST), null);
  });
});

describe("09:10 IST token reminder", () => {
  beforeEach(() => resetHeartbeatMarkers());

  it("sends one reminder with the reconnect link when the token is missing", async () => {
    const { d, sent } = deps({ tokenStatus: async () => "EXPIRED" });
    const r = await runDailyHeartbeat(MON_0912_IST, d);
    assert.equal(r.sent, true);
    assert.equal(sent.length, 1);
    assert.match(sent[0], /https:\/\/example\.test\/api\/auth\/upstox\/start/);
    assert.match(sent[0], /EXPIRED/);
  });

  it("is idempotent: a second run on the same IST date does not send again", async () => {
    const { d, sent } = deps();
    await runDailyHeartbeat(MON_0912_IST, d);
    const again = await runDailyHeartbeat(MON_0912_IST, d);
    assert.equal(again.reason, "ALREADY_SENT_TODAY");
    assert.equal(sent.length, 1);
  });

  it("sends nothing when the token is usable", async () => {
    const { d, sent } = deps({ tokenStatus: async () => "CONFIGURED_UNVERIFIED" });
    const r = await runDailyHeartbeat(MON_0912_IST, d);
    assert.equal(r.reason, "TOKEN_OK");
    assert.equal(sent.length, 0);
  });

  it("falls back to a relative link when no base URL is configured", () => {
    assert.match(buildTokenReminder("MISSING"), /\/api\/auth\/upstox\/start/);
  });
});

describe("15:35 IST daily summary", () => {
  beforeEach(() => resetHeartbeatMarkers());

  it("sends readiness per strategy and open swing positions once per day", async () => {
    const { d, sent } = deps();
    const r = await runDailyHeartbeat(MON_1540_IST, d);
    assert.equal(r.reason, "SUMMARY_SENT");
    assert.equal(sent.length, 1);
    assert.match(sent[0], /NIFTY_OPTIONS/);
    assert.match(sent[0], /win rate 67%/);
    assert.match(sent[0], /BEL: entry ₹300\.00/);

    const again = await runDailyHeartbeat(MON_1540_IST, d);
    assert.equal(again.reason, "ALREADY_SENT_TODAY");
    assert.equal(sent.length, 1);
  });

  it("states that there are no open swing positions when none are open", () => {
    const text = buildDailySummary("2099-01-05", [], []);
    assert.match(text, /No open swing-v1 positions/);
  });

  it("reports a failed send rather than claiming success", async () => {
    const { d } = deps({ send: async () => ({ success: false, error: "boom" }) });
    const r = await runDailyHeartbeat(MON_1540_IST, d);
    assert.equal(r.sent, false);
    assert.match(r.reason, /SEND_FAILED: boom/);
  });
});
