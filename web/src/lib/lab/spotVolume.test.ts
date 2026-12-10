// Index spot bars carry no volume. A zero volume (spot's own 0, or a zero-volume futures bar) must read as missing (null),
// so the 1.3x volume rules do not silently block every index setup.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spotWithFuturesVolume } from "./bars.ts";
import type { Candle } from "../types.ts";

const bar = (timestamp: string, volume: number | null): Candle => ({ timestamp, open: 100, high: 101, low: 99, close: 100, volume });
const T1 = "2026-11-02T09:15:00+05:30";
const T2 = "2026-11-02T09:16:00+05:30";
const T3 = "2026-11-02T09:17:00+05:30";

test("spot bars with a futures series: a zero futures bar becomes null, a positive one is kept", () => {
  const spot = [bar(T1, 0), bar(T2, 0), bar(T3, 0)];
  const futures = [bar(T1, 5000), bar(T2, 0), bar(T3, 1200)];
  const out = spotWithFuturesVolume(spot, futures);
  assert.deepEqual(out.map((c) => c.volume), [5000, null, 1200]);
});

test("spot with no futures series, or an all-zero futures series, carries null volume throughout", () => {
  const spot = [bar(T1, 0), bar(T2, 0)];
  assert.deepEqual(spotWithFuturesVolume(spot, null).map((c) => c.volume), [null, null]);
  assert.deepEqual(spotWithFuturesVolume(spot, [bar(T1, 0), bar(T2, 0)]).map((c) => c.volume), [null, null]);
});

test("a spot bar with no matching futures bar is null, not zero", () => {
  const out = spotWithFuturesVolume([bar(T3, 0)], [bar(T1, 4000)]);
  assert.equal(out[0]!.volume, null);
});
