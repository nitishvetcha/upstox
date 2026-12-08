import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Candle } from "../types.ts";
import { atrSeries, emaSeries, rsiSeries } from "./bars.ts";
import { scanCandle5m } from "./candle5m.ts";
import { scanPullback5m } from "./pullback5m.ts";

const DAY = "2026-12-07";

// A candle at `minute` IST past midnight (555 = 09:15).
function bar(minute: number, open: number, high: number, low: number, close: number, volume: number | null): Candle {
  const hh = String(Math.floor(minute / 60)).padStart(2, "0");
  const mm = String(minute % 60).padStart(2, "0");
  return { timestamp: `${DAY}T${hh}:${mm}:00+05:30`, open, high, low, close, volume };
}

describe("chart indicators", () => {
  it("EMA of a flat series is the flat value from the first bar", () => {
    const e = emaSeries(Array.from({ length: 12 }, () => 100), 9);
    assert.equal(e[0], 100);
    assert.equal(e[11], 100);
  });

  it("RSI is defined from the second bar and 100 on a strictly rising series", () => {
    const closes = Array.from({ length: 20 }, (_, i) => 100 + i);
    const r = rsiSeries(closes, 14);
    assert.equal(r[0], null);
    assert.equal(r[1], 100);
    assert.equal(r[19], 100);
  });

  it("ATR of a constant 2-point true range is 2 from the first bar", () => {
    const session = Array.from({ length: 16 }, (_, i) => bar(555 + i * 2, 100, 101, 99, 100, null));
    const a = atrSeries(session, 14);
    assert.equal(a[0], 2);
    assert.equal(a[13], 2);
    assert.equal(a[15], 2);
  });

  it("a non-finite input nulls the whole series (fail closed)", () => {
    assert.ok(emaSeries([1, Number.NaN, 3, 4, 5, 6, 7, 8, 9, 10], 9).every((v) => v === null));
    assert.ok(rsiSeries([1, Number.NaN, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], 14).every((v) => v === null));
  });
});

describe("lab signal gates", () => {
  it("5m: no volume means no VWAP, so no signal fires at all", () => {
    const session = [
      bar(555, 100, 101, 99, 100.5, null),
      bar(560, 100.5, 101.5, 99.5, 101, null),
      bar(565, 101, 102, 100.5, 101.5, null),
      bar(570, 101.5, 104, 101.5, 103.5, null),
    ];
    assert.deepEqual(scanCandle5m(session), []);
  });

  it("pullback: no volume means no VWAP, so no signal fires at all", () => {
    const session = Array.from({ length: 30 }, (_, i) => bar(555 + i * 5, 100 + i, 101 + i, 99 + i, 100.8 + i, null));
    assert.deepEqual(scanPullback5m(session), []);
  });
});
