import { test } from "node:test";
import assert from "node:assert/strict";
import type { Candle } from "../types.ts";
import {
  istLabel, emaSeries, vwapSeries, rsiSeries, volumeBars, volumeRatios, momentumLegend, momentumSeries,
  visibleBars, optionLevelLines, underlyingLevelLines, chartMarkers, barStart, toSeconds,
} from "./chartSeries.ts";

// 5-minute bars from 09:15 IST on 2026-12-03 (IST = +05:30).
const bar = (i: number, close: number, volume: number | null = 1000, open = close): Candle => {
  const m = 9 * 60 + 15 + i * 5;
  const hh = String(Math.floor(m / 60)).padStart(2, "0");
  const mm = String(m % 60).padStart(2, "0");
  return { timestamp: `2026-12-03T${hh}:${mm}:00+05:30`, open, high: Math.max(open, close) + 0.5, low: Math.min(open, close) - 0.5, close, volume };
};

test("istLabel renders Indian time, never UTC", () => {
  // 09:30 IST is 04:00 UTC.
  assert.equal(istLabel(Date.parse("2026-12-03T04:00:00Z") / 1000), "09:30 IST");
  assert.equal(istLabel(Date.parse("2026-12-03T09:15:00+05:30") / 1000), "09:15 IST");
});

test("barStart snaps to the bar grid and toSeconds parses the offset", () => {
  assert.equal(barStart(toSeconds("2026-12-03T09:17:30+05:30"), 5), toSeconds("2026-12-03T09:15:00+05:30"));
  assert.equal(barStart(toSeconds("2026-12-03T09:17:30+05:30"), 2), toSeconds("2026-12-03T09:16:00+05:30"));
});

test("EMA seeds with the SMA of the first n closes, then recurses", () => {
  const bars = Array.from({ length: 9 }, (_, i) => bar(i, 10 + i));
  const e9 = emaSeries(bars, 9);
  assert.equal(e9[8]!.value, (10 + 18) / 2); // mean of 10..18
  // Next close 30: EMA = 30*(2/10) + mean*(8/10)
  const more = [...bars, bar(9, 30)];
  assert.ok(Math.abs(emaSeries(more, 9)[9]!.value - (30 * 0.2 + 14 * 0.8)) < 1e-9);
});

test("session VWAP is volume-weighted and skips bars without volume", () => {
  const bars = [bar(0, 100, 1000), bar(1, 110, null), bar(2, 120, 3000)];
  const v = vwapSeries(bars);
  assert.equal(v.length, 2);
  const tp0 = (100.5 + 99.5 + 100) / 3;
  assert.equal(v[0]!.value, tp0);
  const tp2 = (120.5 + 119.5 + 120) / 3;
  assert.ok(Math.abs(v[1]!.value - (tp0 * 1000 + tp2 * 3000) / 4000) < 1e-9);
});

test("RSI(14) is 100 on a pure rally and 0 on a pure decline", () => {
  const up = Array.from({ length: 20 }, (_, i) => bar(i, 100 + i));
  const down = Array.from({ length: 20 }, (_, i) => bar(i, 200 - i));
  assert.equal(rsiSeries(up).at(-1)!.value, 100);
  assert.equal(rsiSeries(down).at(-1)!.value, 0);
});

test("volume ratio compares to the prior mean; strong bars get the full colour", () => {
  const bars = [...Array.from({ length: 5 }, (_, i) => bar(i, 100, 1000)), bar(5, 101, 2000), bar(6, 99, 2000, 100)];
  const r = volumeRatios(bars, 5);
  assert.equal(r[5], 2);
  const vb = volumeBars(bars, 5);
  assert.match(vb[5]!.color, /0\.9\)/); // up bar, strong (2x >= 1.5)
  assert.match(vb[6]!.color, /248,113,113,0\.9\)/); // down bar, strong
  assert.match(vb[1]!.color, /0\.35\)/); // up bar, normal
});

test("legend shows live values for the newest bar and is empty when there are no bars", () => {
  const bars = Array.from({ length: 22 }, (_, i) => bar(i, 100 + i * 0.5, 1000));
  const s = momentumSeries(bars);
  const text = momentumLegend(s);
  for (const part of ["EMA9 ", "EMA21 ", "VWAP ", "RSI ", "Vol "]) assert.ok(text.includes(part), `missing ${part}: ${text}`);
  assert.equal(momentumLegend(momentumSeries([])), "");
});

test("option view: exactly one Entry line carries an axis label", () => {
  const lines = optionLevelLines({ entry: 852.4, stop: 810, trailStop: null, t1: 920 });
  assert.equal(lines.filter((l) => l.axis && l.title === "Entry").length, 1);
  assert.deepEqual(lines.map((l) => l.title), ["Entry", "Stop", "T1"]);
});

test("option view shows the trailing stop in place of the initial stop once it moves", () => {
  const lines = optionLevelLines({ entry: 852.4, stop: 810, trailStop: 835, t1: null });
  assert.deepEqual(lines.map((l) => [l.title, l.price]), [["Entry", 852.4], ["Trail stop", 835]]);
});

test("underlying view: OR High and OR Low are drawn without axis labels; no duplicate Entry", () => {
  const lines = underlyingLevelLines({ entry: 22100, stop: 22050, t1: 22200, orHigh: 22120, orLow: 22040 });
  assert.equal(lines.filter((l) => l.axis && l.title.startsWith("Entry")).length, 1);
  assert.equal(lines.find((l) => l.title === "OR High")!.axis, false);
  assert.equal(lines.find((l) => l.title === "OR Low")!.axis, false);
});

test("markers: entry on its signal bar, exit only once the trade closed", () => {
  const open = chartMarkers({ side: "LONG", signalTime: "2026-12-03T10:17:40+05:30", exitTime: null, barMinutes: 5, text: "A+" });
  assert.equal(open.length, 1);
  assert.equal(open[0]!.time, toSeconds("2026-12-03T10:15:00+05:30"));
  const closed = chartMarkers({ side: "LONG", signalTime: "2026-12-03T10:17:40+05:30", exitTime: "2026-12-03T11:02:10+05:30", barMinutes: 5, text: "A+" });
  assert.equal(closed.length, 2);
  assert.equal(closed[1]!.kind, "EXIT");
});

test("visibleBars stops at the exit bar and keeps everything while open", () => {
  const bars = Array.from({ length: 16 }, (_, i) => bar(i, 100)); // 09:15 .. 10:30
  assert.equal(visibleBars(bars, null, 5).length, 16);
  const cut = visibleBars(bars, "2026-12-03T10:17:00+05:30", 5); // exit inside the 10:15 bar
  assert.equal(cut.at(-1)!.timestamp, "2026-12-03T10:15:00+05:30");
});
