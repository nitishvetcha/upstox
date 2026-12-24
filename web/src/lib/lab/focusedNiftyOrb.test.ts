import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Candle } from "../types.ts";
import { focusedNiftyOrbEnabled, focusedOrbSignals, planFocusedOrb, rebaseFocusedOrb, type FocusedOrbSignal } from "./focusedNiftyOrb.ts";

const bar = (hhmm: string, o: number, h: number, l: number, c: number, v: number | null = 1000): Candle => ({
  timestamp: `2026-12-15T${hhmm}:00+05:30`,
  open: o,
  high: h,
  low: l,
  close: c,
  volume: v,
});

// Opening range 90-102 (three bars, typical prices ~95 so VWAP sits near 95-97).
const OR = [bar("09:15", 92, 100, 90, 95), bar("09:20", 95, 102, 92, 96), bar("09:25", 96, 101, 91, 95)];

describe("focusedOrbSignals", () => {
  it("fires CE when a 5m close breaks above the OR high and VWAP, stop at the breakout low", () => {
    const s = focusedOrbSignals([...OR, bar("09:30", 101, 104, 101, 103)]);
    assert.equal(s.length, 1);
    assert.equal(s[0]!.direction, "CE");
    assert.equal(s[0]!.signalTime, "2026-12-15T09:30:00+05:30");
    assert.equal(s[0]!.spotStop, 101);
    assert.equal(s[0]!.spotRisk, 2);
  });

  it("fires PE when a close breaks below the OR low and VWAP, stop at the breakout high", () => {
    const s = focusedOrbSignals([...OR, bar("09:30", 91, 92, 88, 89)]);
    assert.equal(s.length, 1);
    assert.equal(s[0]!.direction, "PE");
    assert.equal(s[0]!.spotStop, 92);
  });

  it("ignores breakouts at or after 11:15 and bars inside the opening range", () => {
    assert.deepEqual(focusedOrbSignals([...OR, bar("11:15", 101, 104, 101, 103)]), []);
  });

  it("allows at most two signals a day", () => {
    const s = focusedOrbSignals([
      ...OR,
      bar("09:30", 101, 104, 101, 103),
      bar("09:35", 103, 106, 103, 105),
      bar("09:40", 105, 108, 105, 107),
    ]);
    assert.deepEqual(s.map((x) => x.ordinal), [1, 2]);
  });

  it("fails closed on a missing opening range", () => {
    assert.deepEqual(focusedOrbSignals([OR[0]!, OR[1]!, bar("09:30", 101, 104, 101, 103)]), []);
  });

  it("cannot trigger without volume for VWAP", () => {
    const noVol = [...OR, bar("09:30", 101, 104, 101, 103, null)].map((c) => ({ ...c, volume: null }));
    assert.deepEqual(focusedOrbSignals(noVol), []);
  });
});

describe("planFocusedOrb", () => {
  const sig: FocusedOrbSignal = {
    ordinal: 1,
    direction: "CE",
    signalTime: "2026-12-15T09:30:00+05:30",
    spotEntry: 103,
    spotStop: 101,
    spotRisk: 2,
    orHigh: 102,
    orLow: 90,
    vwap: 97,
  };
  const base = {
    signal: sig,
    premium: 200,
    delta: 0.5,
    lotSize: 65,
    accountCapital: 25_000,
    riskPerTradePercent: 1.5,
    upstoxConnected: true,
    dailyLossCapHit: false,
  };

  it("plans the stop from the delta-mapped breakout distance and a 1:2 target", () => {
    const p = planFocusedOrb(base);
    assert.ok(p.ok);
    assert.equal(p.stop, 199); // 0.5 delta x 2 spot points = 1 premium point
    assert.equal(p.target, 202);
    assert.equal(p.stopCapped, false);
    assert.deepEqual(p.warnings, []);
  });

  it("maps a put's negative delta the same way as a call's", () => {
    const p = planFocusedOrb({ ...base, signal: { ...sig, direction: "PE" }, delta: -0.5 });
    assert.ok(p.ok);
    assert.equal(p.stop, 199);
    assert.deepEqual(p.warnings, []);
  });

  it("caps the stop at 20% of premium and warns when delta is unknown", () => {
    const p = planFocusedOrb({ ...base, delta: null });
    assert.ok(p.ok);
    assert.equal(p.stop, 160);
    assert.equal(p.target, 280);
    assert.equal(p.stopCapped, true);
    assert.ok(p.warnings.some((w) => w.startsWith("DELTA_UNKNOWN")));
  });

  it("warns, does not block, when the 1-lot stop-loss is over the per-trade cap", () => {
    const p = planFocusedOrb({ ...base, signal: { ...sig, spotRisk: 20 } });
    assert.ok(p.ok);
    assert.ok(p.warnings.some((w) => w.startsWith("ONE_LOT_SL_OVER_TRADE_CAP")));
  });

  it("blocks when the Upstox connection is not verified", () => {
    const p = planFocusedOrb({ ...base, upstoxConnected: false });
    assert.deepEqual([p.ok, p.ok ? "" : p.code], [false, "NO_UPSTOX_CONNECTION"]);
  });

  it("blocks when the daily loss cap is hit", () => {
    const p = planFocusedOrb({ ...base, dailyLossCapHit: true });
    assert.deepEqual([p.ok, p.ok ? "" : p.code], [false, "DAILY_LOSS_CAP_HIT"]);
  });

  it("blocks when one lot costs more than capital", () => {
    const p = planFocusedOrb({ ...base, premium: 500 }); // 500 x 65 = 32,500 > 25,000
    assert.deepEqual([p.ok, p.ok ? "" : p.code], [false, "ONE_LOT_OVER_CAPITAL"]);
  });

  it("blocks an unpriced premium", () => {
    const p = planFocusedOrb({ ...base, premium: null });
    assert.deepEqual([p.ok, p.ok ? "" : p.code], [false, "ONE_LOT_UNPRICED"]);
  });

  it("turns event, 0-DTE and sentiment flags into warnings only", () => {
    const p = planFocusedOrb({ ...base, eventRisk: "RBI", zeroDte: true, sentiment: "negative" });
    assert.ok(p.ok);
    assert.ok(p.warnings.includes("EVENT_RISK: RBI"));
    assert.ok(p.warnings.includes("0DTE"));
    assert.ok(p.warnings.includes("NEWS_SENTIMENT: negative"));
  });
});

describe("rebaseFocusedOrb", () => {
  it("keeps the planned premium risk and 2R target on the fresh entry", () => {
    assert.deepEqual(rebaseFocusedOrb(200, 190, 210), { stop: 200, target: 230 });
  });
});

describe("focusedNiftyOrbEnabled", () => {
  it("is on only when FOCUSED_NIFTY_ORB is exactly 'on'", () => {
    assert.equal(focusedNiftyOrbEnabled({ FOCUSED_NIFTY_ORB: "on" }), true);
    assert.equal(focusedNiftyOrbEnabled({}), false);
    assert.equal(focusedNiftyOrbEnabled({ FOCUSED_NIFTY_ORB: "ON" }), false);
  });
});
