import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { executionPoints, finishScore, gradeOf, opposingWickShare, ramp, rsiPoints, scoreAtCreation, scoreSetup, type SetupInput } from "./scoring.ts";

const strong: SetupInput = { timeframe: "5m", direction: "LONG", hasVwap: true, volumeRatio: 2.5, volumeFloor: 1.4, body: 0.9, opposingWick: 0.02, distanceAtr: 0.1, rsi: 64 };
const weak: SetupInput = { timeframe: "5m", direction: "LONG", hasVwap: false, volumeRatio: 1.4, volumeFloor: 1.4, body: 0.4, opposingWick: 0.6, distanceAtr: 2, rsi: 80 };

describe("ramp", () => {
  it("clamps between 0 and 1 in both directions and is zero for NaN", () => {
    assert.equal(ramp(5, 0, 10), 0.5);
    assert.equal(ramp(20, 0, 10), 1);
    assert.equal(ramp(-3, 0, 10), 0);
    assert.equal(ramp(1.5, 1.5, 0.7), 0); // smaller-is-better: from > to is handled
    assert.equal(ramp(0.7, 1.5, 0.7), 1);
    assert.equal(ramp(Number.NaN, 0, 10), 0);
  });
});

describe("gradeOf", () => {
  it("maps score bands to A+, A, B, C at the exact edges", () => {
    assert.equal(gradeOf(85), "A+");
    assert.equal(gradeOf(84), "A");
    assert.equal(gradeOf(75), "A");
    assert.equal(gradeOf(74), "B");
    assert.equal(gradeOf(65), "B");
    assert.equal(gradeOf(64), "C");
    assert.equal(gradeOf(0), "C");
  });
});

describe("scoreSetup", () => {
  it("scores a strong long setup high and a weak one low", () => {
    const s = scoreSetup(strong);
    const w = scoreSetup(weak);
    assert.ok(s.trend + s.volume + s.structure + s.rsi > w.trend + w.volume + w.structure + w.rsi + 40);
    assert.equal(s.trend, 25);
    assert.equal(s.rsi, 15); // 64 sits inside the 58-70 core band
  });

  it("gives the EMA-only trend part 15 when there is no VWAP yet", () => {
    assert.equal(scoreSetup({ ...strong, hasVwap: false }).trend, 15);
  });

  it("gives volume its floor credit when the bar has no volume", () => {
    assert.equal(scoreSetup({ ...strong, volumeRatio: null }).volume, 12);
  });

  it("never produces NaN for missing inputs", () => {
    const p = scoreSetup({ ...strong, body: Number.NaN, opposingWick: Number.NaN, distanceAtr: Number.NaN, rsi: Number.NaN, volumeRatio: Number.NaN });
    for (const v of Object.values(p)) assert.ok(Number.isFinite(v));
    assert.equal(p.rsi, 0);
  });
});

describe("rsiPoints", () => {
  it("is 15 in the core band, eases to 8 at the outer edge, and is 0 outside", () => {
    assert.equal(rsiPoints(64, [58, 70], [52, 76]), 15);
    assert.equal(rsiPoints(76, [58, 70], [52, 76]), 8);
    assert.equal(rsiPoints(77, [58, 70], [52, 76]), 0);
    assert.equal(rsiPoints(Number.NaN, [58, 70], [52, 76]), 0);
  });
});

describe("opposingWickShare", () => {
  it("measures the upper wick for a long and the lower wick for a short", () => {
    const bar = { timestamp: "t", open: 100, high: 110, low: 100, close: 104, volume: 1 };
    assert.equal(opposingWickShare(bar, "LONG"), 0.6);
    assert.equal(opposingWickShare(bar, "SHORT"), 0);
  });

  it("returns 0 for a flat bar instead of dividing by zero", () => {
    assert.equal(opposingWickShare({ timestamp: "t", open: 1, high: 1, low: 1, close: 1, volume: 1 }, "LONG"), 0);
  });
});

describe("executionPoints", () => {
  it("is 10 for a tight spread inside the 5m prime window", () => {
    assert.equal(executionPoints({ timeframe: "5m", minute: 10 * 60, spreadPct: 0.002, eventRisk: null }), 10);
  });

  it("deducts 4 for an EXTREME event day", () => {
    assert.equal(executionPoints({ timeframe: "2m", minute: 10 * 60, spreadPct: 0.002, eventRisk: "EXTREME" }), 6);
  });

  it("deducts for a wide spread and for a 5m signal outside 09:30-11:30", () => {
    assert.equal(executionPoints({ timeframe: "5m", minute: 10 * 60, spreadPct: 0.0055, eventRisk: null }), 8);
    assert.equal(executionPoints({ timeframe: "5m", minute: 10 * 60, spreadPct: 0.007, eventRisk: null }), 6);
    assert.equal(executionPoints({ timeframe: "5m", minute: 12 * 60, spreadPct: 0.002, eventRisk: null }), 8);
  });

  it("costs 2 for an unknown spread at creation and nothing while not yet measured", () => {
    assert.equal(executionPoints({ timeframe: "2m", minute: 10 * 60, spreadPct: null, eventRisk: null }), 8);
    assert.equal(executionPoints({ timeframe: "2m", minute: 10 * 60, spreadPct: undefined, eventRisk: null }), 10);
  });

  it("never goes below zero", () => {
    assert.equal(executionPoints({ timeframe: "5m", minute: 15 * 60, spreadPct: 0.01, eventRisk: "EXTREME" }), 0);
  });
});

describe("finishScore and scoreAtCreation", () => {
  it("clamps each part to its maximum and adds to the score", () => {
    const r = finishScore({ trend: 40, volume: 25, structure: 25, rsi: 15 }, 10);
    assert.equal(r.breakdown.trend, 25);
    assert.equal(r.score, 25 + 25 + 25 + 15 + 10);
    assert.equal(r.grade, "A+");
  });

  it("adds the creation-time execution to the scanner parts", () => {
    const parts = { trend: 25, volume: 20, structure: 20, rsi: 15, execution: 10 };
    const r = scoreAtCreation(parts, { timeframe: "5m", signalTime: "2026-10-05T10:00:00+05:30", spreadPct: 0.007, eventRisk: null });
    assert.equal(r.breakdown.execution, 6);
    assert.equal(r.score, 86);
    assert.equal(r.grade, "A+");
  });
});
