import { describe, it, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { circuitBreaker, labCircuitBreakers, profileHeatStop } from "./portfolioCircuitBreaker.ts";
import type { PaperTrade } from "../paperTypes.ts";

function closed(profile: "lab-candle-5m" | "lab-scalp-2m" | null, exitIso: string, pnl: number): PaperTrade {
  return { strategyProfile: profile, status: "STOPPED_OUT", exitTimestamp: exitIso, realizedPnL: pnl } as unknown as PaperTrade;
}

describe("per-profile lab heat stop", () => {
  const now = new Date("2026-12-07T10:30:00+05:30");

  it("two losing 2m closes pause 2m Scalp for 60m after the latest loss, and not 5m or exec-v1", () => {
    const trades = [
      closed("lab-scalp-2m", "2026-12-07T10:00:00+05:30", -500),
      closed("lab-scalp-2m", "2026-12-07T10:20:00+05:30", -400),
    ];
    const scalp = profileHeatStop(trades, "lab-scalp-2m", now);
    assert.equal(scalp.active, true);
    assert.match(scalp.reason ?? "", /paused for 50m/);
    assert.equal(profileHeatStop(trades, "lab-candle-5m", now).active, false);
    assert.equal(profileHeatStop(trades, "lab-candle-5m", now).reason, undefined);
  });

  it("exec-v1 losses never count toward a lab profile's streak", () => {
    const trades = [closed(null, "2026-12-07T10:00:00+05:30", -500), closed(null, "2026-12-07T10:20:00+05:30", -400)];
    assert.equal(profileHeatStop(trades, "lab-scalp-2m", now).active, false);
  });

  it("one loss does not pause, and a winning close breaks the streak", () => {
    assert.equal(profileHeatStop([closed("lab-scalp-2m", "2026-12-07T10:20:00+05:30", -500)], "lab-scalp-2m", now).active, false);
    const broken = [
      closed("lab-scalp-2m", "2026-12-07T10:00:00+05:30", -500),
      closed("lab-scalp-2m", "2026-12-07T10:10:00+05:30", -400),
      closed("lab-scalp-2m", "2026-12-07T10:20:00+05:30", 300),
    ];
    assert.equal(profileHeatStop(broken, "lab-scalp-2m", now).active, false);
  });

  it("the pause ends 60 minutes after the latest loss", () => {
    const trades = [
      closed("lab-scalp-2m", "2026-12-07T10:00:00+05:30", -500),
      closed("lab-scalp-2m", "2026-12-07T10:20:00+05:30", -400),
    ];
    assert.equal(profileHeatStop(trades, "lab-scalp-2m", new Date("2026-12-07T11:19:00+05:30")).active, true);
    assert.equal(profileHeatStop(trades, "lab-scalp-2m", new Date("2026-12-07T11:21:00+05:30")).active, false);
  });

  it("each lab profile has its own breaker instance", () => {
    assert.notEqual(labCircuitBreakers["lab-candle-5m"], labCircuitBreakers["lab-scalp-2m"]);
  });
});

describe("portfolioCircuitBreaker", () => {
  beforeEach(() => {
    circuitBreaker.resetAll();
  });

  it("initializes with NORMAL status and allows trades", () => {
    const state = circuitBreaker.getState();
    assert.equal(state.status, "NORMAL");
    assert.equal(state.isTradeAllowed, true);
    assert.equal(state.realizedDailyLoss, 0);
    assert.equal(state.consecutiveLosses, 0);
    assert.equal(state.activeReasons.length, 0);

    const check = circuitBreaker.canOpenTrade();
    assert.equal(check.allowed, true);
  });

  it("records a single loss without tripping heat stop", () => {
    circuitBreaker.recordTradeExit({
      tradeId: "trade_1",
      realizedPnl: -500,
    });

    const state = circuitBreaker.getState();
    assert.equal(state.status, "NORMAL");
    assert.equal(state.isTradeAllowed, true);
    assert.equal(state.realizedDailyLoss, 500);
    assert.equal(state.consecutiveLosses, 1);
  });

  it("trips 60-minute HEAT_STOP after 2 consecutive losses", () => {
    const t0 = new Date("2026-11-23T10:00:00.000Z");
    circuitBreaker.recordTradeExit({ tradeId: "t1", realizedPnl: -400 }, t0);
    circuitBreaker.recordTradeExit({ tradeId: "t2", realizedPnl: -450 }, t0);

    const state = circuitBreaker.getState(t0);
    assert.equal(state.status, "HEAT_STOP");
    assert.equal(state.isTradeAllowed, false);
    assert.equal(state.consecutiveLosses, 2);
    assert.equal(state.realizedDailyLoss, 850);
    assert.ok(state.cooldownRemainingSec > 0);
    assert.ok(state.activeReasons[0].includes("HEAT STOP ACTIVE"));

    const gate = circuitBreaker.canOpenTrade(0, t0);
    assert.equal(gate.allowed, false);
    assert.equal(gate.code, "HEAT_STOP");

    // After 61 minutes, heat stop expires
    const t61 = new Date(t0.getTime() + 61 * 60 * 1000);
    const expiredState = circuitBreaker.getState(t61);
    assert.equal(expiredState.status, "NORMAL");
    assert.equal(expiredState.isTradeAllowed, true);
  });

  it("win resets consecutive loss counter", () => {
    circuitBreaker.recordTradeExit({ tradeId: "t1", realizedPnl: -500 });
    assert.equal(circuitBreaker.getState().consecutiveLosses, 1);

    // Winning trade
    circuitBreaker.recordTradeExit({ tradeId: "t2", realizedPnl: +800 });
    const state = circuitBreaker.getState();
    assert.equal(state.consecutiveLosses, 0);
    assert.equal(state.status, "NORMAL");
  });

  it("trips DAILY_HALT when cumulative daily loss reaches or exceeds limit", () => {
    // Default account capital 100,000, maxDailyLossPercent 2.0% -> ₹2,000 limit
    circuitBreaker.recordTradeExit({ tradeId: "t1", realizedPnl: -1200 });
    circuitBreaker.recordTradeExit({ tradeId: "t2", realizedPnl: -900 }); // Total 2100

    const state = circuitBreaker.getState();
    assert.equal(state.status, "DAILY_HALT");
    assert.equal(state.isTradeAllowed, false);
    assert.equal(state.realizedDailyLoss, 2100);
    assert.ok(state.activeReasons[0].includes("MAX DAILY DRAWDOWN BREACHED"));

    const gate = circuitBreaker.canOpenTrade();
    assert.equal(gate.allowed, false);
    assert.equal(gate.code, "DAILY_HALT");
  });

  it("enforces max concurrent positions cap", () => {
    // Config default max positions = 2 or 3
    const state = circuitBreaker.getState(new Date(), 3);
    assert.equal(state.status, "POSITION_CAP");
    assert.equal(state.isTradeAllowed, false);
    assert.ok(state.activeReasons[0].includes("CONCURRENT POSITIONS CAP"));

    const gate = circuitBreaker.canOpenTrade(3);
    assert.equal(gate.allowed, false);
    assert.equal(gate.code, "POSITION_CAP");
  });

  it("allows operator to clear heat stop manually", () => {
    circuitBreaker.recordTradeExit({ tradeId: "t1", realizedPnl: -400 });
    circuitBreaker.recordTradeExit({ tradeId: "t2", realizedPnl: -400 });
    assert.equal(circuitBreaker.getState().status, "HEAT_STOP");

    circuitBreaker.resetHeatStop();
    const state = circuitBreaker.getState();
    assert.equal(state.status, "NORMAL");
    assert.equal(state.isTradeAllowed, true);
  });

  it("trips DAILY_HALT when unrealized MTM loss plus realized loss breaches daily limit", () => {
    // Realized loss 500, but open positions have 1,600 unrealized MTM loss -> Total 2,100 > 2,000 limit
    circuitBreaker.recordTradeExit({ tradeId: "t1", realizedPnl: -500 });
    const state = circuitBreaker.getState(new Date(), 1, 1600);
    assert.equal(state.status, "DAILY_HALT");
    assert.equal(state.isTradeAllowed, false);
    assert.equal(state.totalDailyDrawdown, 2100);
    assert.equal(state.unrealizedDailyLoss, 1600);
    assert.ok(state.activeReasons[0].includes("MAX DAILY DRAWDOWN BREACHED"));

    const gate = circuitBreaker.canOpenTrade(1, new Date(), 1600);
    assert.equal(gate.allowed, false);
    assert.equal(gate.code, "DAILY_HALT");
  });

  it("blocks simultaneous open trades in correlated equity indices (NIFTY + BANKNIFTY)", () => {
    const gate1 = circuitBreaker.canOpenTrade(1, new Date(), 0, "BANKNIFTY", ["NIFTY"]);
    assert.equal(gate1.allowed, false);
    assert.equal(gate1.code, "CORRELATED_EXPOSURE_LIMIT");
    assert.match(gate1.reason || "", /correlated indices/);

    // Uncorrelated trades (e.g. CRUDEOIL with open NIFTY) are allowed
    const gate2 = circuitBreaker.canOpenTrade(1, new Date(), 0, "CRUDEOIL", ["NIFTY"]);
    assert.equal(gate2.allowed, true);
  });
});

test("the Exec-V1 breaker reads today's losses and loss streak from the ledger", async () => {
  const { circuitBreaker: cb, setBreakerLedger } = await import("./portfolioCircuitBreaker.ts");
  const now = new Date("2026-12-28T09:00:00.000Z"); // 14:30 IST
  const closed = (id: string, pnl: number, exitIso: string, profile?: string) =>
    ({ id, status: "STOPPED_OUT", realizedPnL: pnl, exitTimestamp: exitIso, ...(profile ? { strategyProfile: profile } : {}) }) as never;
  cb.resetAll();
  setBreakerLedger(() => [
    closed("a", -1660, "2026-12-28T08:30:00.000Z"),
    closed("b", -1872, "2026-12-28T08:40:00.000Z"),
    closed("lab", -9000, "2026-12-28T08:45:00.000Z", "lab-candle-5m"),
    closed("old", -5000, "2026-12-24T08:40:00.000Z"),
  ]);
  try {
    const s = cb.getState(now);
    assert.equal(s.realizedDailyLoss, 3532, "today's Exec-V1 losses only");
    assert.equal(s.consecutiveLosses, 2);
    assert.equal(s.isTradeAllowed, false);
    cb.resetHeatStop(now);
    assert.equal(cb.getState(now).consecutiveLosses, 0, "an operator reset clears the streak but not the daily loss");
    assert.equal(cb.getState(now).realizedDailyLoss, 3532);
  } finally {
    setBreakerLedger(null);
    cb.resetAll();
  }
});
