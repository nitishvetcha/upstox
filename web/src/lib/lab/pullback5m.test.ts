import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Candle } from "../types.ts";
import { PULLBACK_FROM_MIN, PULLBACK_TO_MIN, scanPullback5m } from "./pullback5m.ts";

const ts = (minute: number) => `2026-12-03T${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}:00+05:30`;
const bar = (minute: number, o: number, h: number, l: number, c: number, volume: number | null): Candle => ({ timestamp: ts(minute), open: o, high: h, low: l, close: c, volume });
const OPEN = 9 * 60 + 15;

// Opening range and a warm-up that drifts up, so the 15m trend has closed buckets before 10:00 (same shape as lab.test.ts).
const OR_BARS = [
  bar(OPEN, 100, 100.5, 99.5, 100, 1000),
  bar(OPEN + 5, 100, 100.2, 98.8, 99, 1000),
  bar(OPEN + 10, 99.1, 100.4, 99, 100.2, 1000),
];
const WARM_UP = [100.2, 100.25, 100.3, 100.3, 100.35, 100.4].map((c, k) => bar(OPEN + 15 + k * 5, c - 0.05, c + 0.1, c - 0.1, c, 1000));
const TEN = 10 * 60;

// A pullback bar (10:00) whose low reaches VWAP from above and closes back above it, then a bullish confirmation bar (10:05)
// that closes above the pullback high on 2x volume.
const pullbackSession = (): Candle[] => [
  ...OR_BARS,
  ...WARM_UP,
  bar(TEN, 100.45, 100.55, 100.1, 100.5, 1000),
  bar(TEN + 5, 100.45, 100.9, 100.4, 100.85, 2000),
];

// Mirror a session around 100: highs and lows swap, so an uptrend becomes a downtrend.
const mirror = (bars: Candle[]): Candle[] => bars.map((c) => ({ ...c, open: 200 - c.open, high: 200 - c.low, low: 200 - c.high, close: 200 - c.close }));

describe("scanPullback5m", () => {
  it("fires one long on the confirmation bar after a pullback to VWAP, with the pattern and the structural stop", () => {
    const signals = scanPullback5m(pullbackSession());
    assert.equal(signals.length, 1);
    const [sig] = signals;
    assert.equal(sig?.kind, "TREND_PULLBACK");
    assert.equal(sig?.patternName, "PULLBACK_5M_TREND");
    assert.equal(sig?.direction, "LONG");
    assert.equal(sig?.signalTime, ts(TEN + 5), "the signal is the confirmation bar, not the pullback bar");
    assert.ok(sig!.stop < sig!.entry, "stop sits under the entry");
    assert.ok(sig!.stop <= 100.1 + 1e-9, "stop at or below the pullback low (100.10)");
  });

  it("does not fire on a confirmation bar with real volume below RVOL 1.5", () => {
    // The average is 1000 a bar, so 1000 is RVOL 1.0.
    const quiet = pullbackSession().map((c, i, all) => (i === all.length - 1 ? { ...c, volume: 1000 } : c));
    assert.equal(scanPullback5m(quiet).length, 0);
  });

  it("on a bar with no volume, fires only when the body is at least 60%", () => {
    // Body 0.56 of the range: under the 0.60 no-volume floor, so no signal. The entry's 0.50 body guard alone would pass it.
    const thin = pullbackSession().map((c, i, all) => (i === all.length - 1 ? bar(TEN + 5, 100.45, 100.9, 100.4, 100.73, null) : c));
    assert.equal(scanPullback5m(thin).length, 0, "body 56% is below the 60% no-volume floor");
    // Body 0.80 of the range: clears the floor and the 72 score floor.
    const full = pullbackSession().map((c, i, all) => (i === all.length - 1 ? { ...c, volume: null } : c));
    assert.equal(scanPullback5m(full).length, 1, "a 80% body clears the no-volume floor");
  });

  it("treats a zero-volume index bar as no volume: EMA21 stands in for VWAP and the body and score floors apply", () => {
    // Upstox index spot bars report volume 0. The last bar is the confirmation: body 80%, pulls back to EMA21 and closes up.
    const zero = pullbackSession().map((c, i, all) => (i === all.length - 1 ? { ...c, volume: 0 } : c));
    const sigs = scanPullback5m(zero);
    assert.equal(sigs.length, 1, "a structural pullback on a zero-volume bar fires");
    const [sig] = sigs;
    assert.equal(sig!.vwap, null, "no VWAP without volume");
    const score = sig?.score ?? 0;
    assert.ok(score >= 72 && score <= 100, `rescaled score ${score}`);
  });

  it("does not fire when the confirmation bar fails to close above the pullback high", () => {
    const session = pullbackSession();
    session[session.length - 1] = bar(TEN + 5, 100.45, 100.5, 100.4, 100.48, 2000); // closes under the pullback high (100.55)
    assert.deepEqual(scanPullback5m(session), []);
  });

  it("does not fire without a pullback: a bar that never touches VWAP or EMA21 is not a pullback", () => {
    const session = [...OR_BARS, ...WARM_UP, bar(TEN, 100.45, 100.9, 100.4, 100.85, 1000), bar(TEN + 5, 100.85, 101.2, 100.8, 101.15, 2000)];
    assert.deepEqual(scanPullback5m(session), []);
  });

  it("mirrors every rule for a short: a pullback up to VWAP, then a bearish bar closing below the pullback low", () => {
    const [sig] = scanPullback5m(mirror(pullbackSession()));
    assert.equal(sig?.kind, "TREND_PULLBACK");
    assert.equal(sig?.direction, "SHORT");
    assert.ok(sig!.stop > sig!.entry, "short stop sits above the entry");
  });

  it("works only from 10:00 to 14:30 IST", () => {
    assert.equal(PULLBACK_FROM_MIN, 10 * 60);
    assert.equal(PULLBACK_TO_MIN, 14 * 60 + 30);
  });
});
