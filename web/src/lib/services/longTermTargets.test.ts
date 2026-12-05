// Long-term model estimate: direction, horizon bucket and ATR / structural targets. Exact numbers, so a rule change shows.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DailyBar } from "../stockV2/swingV1.ts";
import { buildLongTermModel, structuralLevels } from "./longTermTargets.ts";
import { evaluateLongTerm } from "./longTermEvaluator.ts";

const NOW = new Date("2026-12-05T10:00:00Z");
const bar = (i: number, close: number, high = close + 1, low = close - 1): DailyBar => ({ date: `d${i}`, open: close, high, low, close, volume: 1 });
const series = (closes: number[]): DailyBar[] => closes.map((c, i) => bar(i, c));
const linear = (from: number, step: number, n = 260) => Array.from({ length: n }, (_, i) => from + i * step);
// 260 flat bars at 100 with a confirmed pivot high at `hi` (index 200) and pivot low at `lo` (index 230).
const withPivots = (hi: number, lo: number): DailyBar[] =>
  series(Array.from({ length: 260 }, () => 100)).map((b, i) => (i === 200 ? { ...b, high: hi } : i === 230 ? { ...b, low: lo } : b));

describe("buildLongTermModel: direction", () => {
  it("Increase: price above the 200-day average, 50-day above it, and rising", () => {
    const m = buildLongTermModel({ bars: [], ltp: 100, atr: 2, sma50: 110, sma200: 90, sma50TwentyAgo: 100 });
    assert.equal(m.direction, "INCREASE");
    assert.equal(m.directionLabel, "Increase");
    assert.equal(m.trendVelocityPct, 10);
  });

  it("Decrease: price below the 200-day average, 50-day below it, and falling", () => {
    const m = buildLongTermModel({ bars: [], ltp: 100, atr: 2, sma50: 80, sma200: 110, sma50TwentyAgo: 90 });
    assert.equal(m.direction, "DECREASE");
    assert.equal(m.directionLabel, "Decrease");
  });

  it("Sideways-Hold when the 50-day average is flat, or when a moving average is missing", () => {
    const flat = buildLongTermModel({ bars: [], ltp: 100, atr: 2, sma50: 100, sma200: 100, sma50TwentyAgo: 100 });
    assert.equal(flat.direction, "SIDEWAYS_HOLD");
    assert.equal(flat.directionLabel, "Sideways-Hold");
    assert.equal(buildLongTermModel({ bars: [], ltp: 100, atr: 2, sma50: null, sma200: 90, sma50TwentyAgo: 100 }).direction, "SIDEWAYS_HOLD");
  });
});

describe("buildLongTermModel: targets (ATR plus structural pivots)", () => {
  it("Increase, no pivots: base 3 ATR above, conservative 1.5 ATR, invalidation 2 ATR below, expected move from the base", () => {
    const t = buildLongTermModel({ bars: [], ltp: 100, atr: 2, sma50: 110, sma200: 90, sma50TwentyAgo: 100 }).targets!;
    assert.deepEqual(t, { base: 106, conservative: 103, invalidation: 96, expectedMovePct: 6 });
    assert.ok(t.invalidation < 100 && t.conservative <= t.base);
  });

  it("Decrease, no pivots: base 3 ATR below, conservative 1.5 ATR below, invalidation 2 ATR above", () => {
    const t = buildLongTermModel({ bars: [], ltp: 100, atr: 2, sma50: 80, sma200: 110, sma50TwentyAgo: 90 }).targets!;
    assert.deepEqual(t, { base: 94, conservative: 97, invalidation: 104, expectedMovePct: -6 });
    assert.ok(t.invalidation > 100 && t.conservative >= t.base);
  });

  it("uses confirmed pivots inside the ATR band: resistance as conservative, support as invalidation", () => {
    const bars = withPivots(103, 97); // resistance 103 (inside the 106 base), support 97 (inside 3 ATR below)
    const t = buildLongTermModel({ bars, ltp: 100, atr: 2, sma50: 110, sma200: 90, sma50TwentyAgo: 100 }).targets!;
    assert.equal(t.conservative, 103);
    assert.equal(t.invalidation, 97);
  });

  it("ignores pivots outside the ATR band and falls back to the ATR levels", () => {
    const bars = withPivots(110, 90); // resistance 110 is beyond the 106 base; support 90 is beyond 3 ATR
    const t = buildLongTermModel({ bars, ltp: 100, atr: 2, sma50: 110, sma200: 90, sma50TwentyAgo: 100 }).targets!;
    assert.equal(t.conservative, 103);
    assert.equal(t.invalidation, 96);
  });

  it("Sideways-Hold gives no directional targets", () => {
    const m = buildLongTermModel({ bars: [], ltp: 100, atr: 2, sma50: 100, sma200: 100, sma50TwentyAgo: 100 });
    assert.equal(m.targets, null);
    assert.match(m.basis, /no directional target/);
  });

  it("returns no targets without a price or ATR, and never a NaN", () => {
    const m = buildLongTermModel({ bars: [], ltp: null, atr: null, sma50: 110, sma200: 90, sma50TwentyAgo: 100 });
    assert.equal(m.targets, null);
    assert.equal(m.atrDistance, null);
    assert.equal(m.levels.support, null);
  });
});

describe("buildLongTermModel: horizon bucket", () => {
  const withVelocity = (v: number) => buildLongTermModel({ bars: [], ltp: 100, atr: 2, sma50: 100 * (1 + v / 100), sma200: 90, sma50TwentyAgo: 100 });

  it("a fast trend (6% or more over 20 sessions) lands in 3–6 months", () => {
    assert.deepEqual(withVelocity(10).horizon, { bucket: "3–6 months", basis: "TREND_VELOCITY" });
  });

  it("a moderate trend (2–6%) lands in 6–12 months, a slow one in 12–24 months", () => {
    assert.equal(withVelocity(3).horizon.bucket, "6–12 months");
    assert.equal(withVelocity(0.5).horizon.bucket, "12–24 months");
  });

  it("without a 20-session history, the distance from the 200-day average in ATRs sets the bucket", () => {
    const far = buildLongTermModel({ bars: [], ltp: 100, atr: 2, sma50: 110, sma200: 91, sma50TwentyAgo: null });
    assert.deepEqual(far.horizon, { bucket: "3–6 months", basis: "ATR_DISTANCE" }); // 4.5 ATR away
    const mid = buildLongTermModel({ bars: [], ltp: 100, atr: 2, sma50: 110, sma200: 97, sma50TwentyAgo: null });
    assert.equal(mid.horizon.bucket, "6–12 months"); // 1.5 ATR away
  });

  it("reports the horizon as unavailable when neither speed nor distance can be measured", () => {
    assert.deepEqual(buildLongTermModel({ bars: [], ltp: null, atr: null, sma50: null, sma200: null, sma50TwentyAgo: null }).horizon, {
      bucket: "12–24 months",
      basis: "UNAVAILABLE",
    });
  });
});

describe("structuralLevels", () => {
  it("returns the nearest confirmed pivot high above price and pivot low below it", () => {
    assert.deepEqual(structuralLevels(withPivots(110, 90), 100), { support: 90, resistance: 110 });
  });

  it("does not confirm a pivot inside the last five bars, which have no right-hand neighbours yet", () => {
    const bars = series(Array.from({ length: 260 }, () => 100)).map((b, i) => (i === 258 ? { ...b, high: 120 } : b));
    assert.equal(structuralLevels(bars, 100).resistance, null);
  });
});

describe("evaluateLongTerm exposes the model", () => {
  it("an uptrend is Increase, a downtrend Decrease, a flat stock Sideways-Hold, with no fundamentals needed", () => {
    const up = evaluateLongTerm({ symbol: "UP", capital: 25_000, now: NOW, ltp: null, fundamentals: null, candles: series(linear(100, 0.5)) });
    assert.equal(up.model.direction, "INCREASE");
    assert.ok(up.model.targets && up.model.targets.base > up.technicals.ltp!);

    const down = evaluateLongTerm({ symbol: "DN", capital: 25_000, now: NOW, ltp: null, fundamentals: null, candles: series(linear(300, -0.5)) });
    assert.equal(down.model.direction, "DECREASE");
    assert.ok(down.model.targets && down.model.targets.expectedMovePct < 0);

    const flat = evaluateLongTerm({ symbol: "FL", capital: 25_000, now: NOW, ltp: null, fundamentals: null, candles: series(linear(100, 0, 260)) });
    assert.equal(flat.model.direction, "SIDEWAYS_HOLD");
    assert.equal(flat.model.targets, null);
  });
});
