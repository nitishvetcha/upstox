import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Candle } from "../types.ts";
import { candleCutoffNote, chartModel, LAB_PER_TRADE_RISK, matchesProfileFilter, parseProfileFilter, PATTERN_LABEL, recordBadge, sizingText } from "./present.ts";

const ts = (hhmm: string) => `2026-10-05T${hhmm}:00+05:30`;
const bar = (hhmm: string, o: number, h: number, l: number, c: number, volume: number | null): Candle => ({ timestamp: ts(hhmm), open: o, high: h, low: l, close: c, volume });
const meta = (bars: Candle[]) => ({ bars, signalTime: ts("09:30"), orbHigh: 101, orbLow: 99, underlyingEntry: 101.5, underlyingStop: 100.4, underlyingTarget: 103.15 });

describe("parseProfileFilter", () => {
  it("defaults to exec-v1 for a missing or unknown value, and takes the first of a repeated param", () => {
    assert.equal(parseProfileFilter(undefined), "exec-v1");
    assert.equal(parseProfileFilter("bogus"), "exec-v1");
    assert.equal(parseProfileFilter(["all", "lab-scalp-2m"]), "all");
  });
  it("accepts every filter value", () => {
    for (const v of ["all", "exec-v1", "lab-candle-5m", "lab-scalp-2m"]) assert.equal(parseProfileFilter(v), v);
  });
});

describe("matchesProfileFilter", () => {
  it("keeps exec-v1 records (no profile) out of the lab filters, and lab records out of exec-v1", () => {
    const exec = {};
    const candle = { strategyProfile: "lab-candle-5m" as const };
    assert.equal(matchesProfileFilter(exec, "exec-v1"), true);
    assert.equal(matchesProfileFilter(candle, "exec-v1"), false);
    assert.equal(matchesProfileFilter(candle, "lab-candle-5m"), true);
    assert.equal(matchesProfileFilter(exec, "lab-scalp-2m"), false);
    assert.equal(matchesProfileFilter(candle, "all"), true);
  });
});

describe("recordBadge", () => {
  it("names the profile and pattern for lab records, and has no badge for exec-v1", () => {
    assert.equal(recordBadge({ strategyProfile: "lab-candle-5m", labMeta: { patternName: "VWAP_ENGULFING_5M" } }), "5m Candle · VWAP Engulfing");
    assert.equal(recordBadge({ strategyProfile: "lab-scalp-2m", labMeta: { patternName: "MOMENTUM_SWING_2M" } }), "2m Scalp · Momentum Breakout");
    assert.equal(recordBadge({ strategyProfile: "lab-scalp-2m" }), "2m Scalp");
    assert.equal(recordBadge({}), null);
  });
  it("gives every pattern its own label", () => {
    assert.equal(new Set(Object.values(PATTERN_LABEL)).size, Object.keys(PATTERN_LABEL).length);
  });
});

describe("chartModel", () => {
  it("plots candles in UTC seconds, a VWAP line when the bars carry volume, and entry, stop and target levels", () => {
    const bars = [bar("09:15", 100, 101, 99, 100, 1000), bar("09:20", 100, 101, 99, 100, 1000), bar("09:25", 100, 101, 99, 100, 1000), bar("09:30", 100, 101.6, 100.4, 101.5, 1000)];
    const m = chartModel(meta(bars), "LONG", "5m Candle · ORB Breakout");
    assert.equal(m.candles.length, 4);
    assert.equal(m.candles[0]!.time, Date.parse(ts("09:15")) / 1000);
    assert.equal(m.overlays.length, 1);
    assert.equal(m.overlays[0]!.name, "VWAP");
    assert.equal(m.overlays[0]!.data.length, 4);
    assert.deepEqual(m.levels.map((l) => l.title), ["OR high", "OR low", "Entry (underlying)", "Stop (underlying)", "T1 (underlying)"]);
    assert.deepEqual(m.marks, [{ time: Date.parse(ts("09:30")) / 1000, side: "LONG", kind: "ENTRY", text: "5m Candle · ORB Breakout" }]);
  });

  it("omits the VWAP line without volume, and the opening-range lines when the range is unknown", () => {
    const bars = [bar("09:15", 100, 101, 99, 100, null), bar("09:30", 100, 101.6, 100.4, 101.5, null)];
    const m = chartModel({ ...meta(bars), orbHigh: null, orbLow: null }, "SHORT", "x");
    assert.deepEqual(m.overlays, []);
    assert.deepEqual(m.levels.map((l) => l.title), ["Entry (underlying)", "Stop (underlying)", "T1 (underlying)"]);
    assert.equal(m.marks[0]!.side, "SHORT");
  });
});

describe("sizingText", () => {
  const sized = { lots: 2, quantity: 130, lotSize: 65, riskRupees: 4870, oneLotRiskRupees: 2435, status: "SIZED" };
  it("states lots, quantity and rupee risk against the ₹5,000 per-trade limit", () => {
    assert.equal(LAB_PER_TRADE_RISK, 5000);
    assert.equal(sizingText(sized), "2 lots · qty 130 · risk ₹4,870 of ₹5,000");
    assert.equal(sizingText({ ...sized, lots: 1, quantity: 65, riskRupees: 2435 }), "1 lot · qty 65 · risk ₹2,435 of ₹5,000");
  });
  it("says why no whole lot fits, and names one lot's risk", () => {
    assert.equal(sizingText({ ...sized, lots: 0, quantity: 0, riskRupees: 0, oneLotRiskRupees: 6510, status: "ZERO_LOTS" }), "No whole lot fits ₹5,000: one lot risks ₹6,510");
  });
  it("marks records written before sizing was stored", () => {
    assert.equal(sizingText(undefined), "Sizing not recorded");
    assert.equal(sizingText(null), "Sizing not recorded");
  });
});

describe("candleCutoffNote", () => {
  it("is silent before 13:30 IST and states the pause from 13:30 on, with active trades still managed", () => {
    assert.equal(candleCutoffNote(new Date("2026-10-05T07:59:00Z")), null); // 13:29 IST
    assert.equal(candleCutoffNote(new Date("2026-10-05T08:00:00Z")), "New 5m entries paused after 13:30 IST — active trades still managed until 15:15 IST"); // 13:30 IST
  });
});
