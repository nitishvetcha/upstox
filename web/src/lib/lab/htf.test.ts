import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Candle } from "../types.ts";
import { htfAligned, htfSeries } from "./htf.ts";

const ts = (minute: number) => `2026-12-03T${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}:00+05:30`;
const bar = (minute: number, close: number): Candle => ({ timestamp: ts(minute), open: close, high: close, low: close, close, volume: 100 });

describe("htfSeries", () => {
  it("counts a 15m bucket only once its last minute has closed, so no bar sees a forming bucket", () => {
    // 5m bars from 09:15. The 09:15-09:29 bucket closes with the 09:25 bar (its last minute, 09:29, is inside that bar).
    const bars = [bar(555, 100), bar(560, 100.1), bar(565, 100.2), bar(570, 100.3)];
    const series = htfSeries(bars, 5);
    assert.equal(series[2], null, "two bars, one bucket closed: the filter is still off");
  });

  it("is ready after three closed buckets, and reports the latest close and a rising EMA", () => {
    // 5m bars at 09:15, 09:20, ... 09:55: buckets 09:15, 09:30, 09:45 close at the 09:25, 09:40 and 09:55 bars.
    const bars = Array.from({ length: 9 }, (_, k) => bar(555 + 5 * k, 100 + 0.1 * k));
    const series = htfSeries(bars, 5);
    const last = series[series.length - 1];
    assert.ok(last, "ready at 09:55");
    assert.equal(last.close, bars[8]!.close, "latest completed 15m close");
    assert.ok(last.slope > 0, "EMA rises on a rising tape");
    assert.equal(htfAligned(last, "LONG"), true);
    assert.equal(htfAligned(last, "SHORT"), false);
  });

  it("aligns SHORT on a falling 15m close under a falling EMA, and never on a null state", () => {
    const bars = Array.from({ length: 9 }, (_, k) => bar(555 + 5 * k, 100 - 0.1 * k));
    const last = htfSeries(bars, 5)[8];
    assert.equal(htfAligned(last ?? null, "SHORT"), true);
    assert.equal(htfAligned(null, "LONG"), false);
  });

  it("uses 2m bars the same way: three 15m buckets are closed by 09:58", () => {
    const bars = Array.from({ length: 23 }, (_, k) => bar(555 + 2 * k, 100 + 0.01 * k));
    const series = htfSeries(bars, 2);
    assert.equal(series[21], null, "09:57 bar: the 09:45 bucket has closed but only two buckets have");
    assert.notEqual(series[22], null, "09:59 bar (the 09:58 bucket has closed): three buckets");
  });
});
