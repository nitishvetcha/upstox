import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Candle } from "../types.ts";
import { ALL_ACTIVE_LANES, breakdownText, candleCutoffNote, chartModel, gradeText, instrumentDetail, LAB_PER_TRADE_RISK, matchesProfileFilter, parseProfileFilter, PATTERN_LABEL, PRIMARY_PROFILE_FILTERS, PROFILE_FILTERS, RESEARCH_PROFILE_FILTERS, recordBadge, scanStatusText, sizingText, whyNoSetupLines } from "./present.ts";

const ts = (hhmm: string) => `2026-10-05T${hhmm}:00+05:30`;
const bar = (hhmm: string, o: number, h: number, l: number, c: number, volume: number | null): Candle => ({ timestamp: ts(hhmm), open: o, high: h, low: l, close: c, volume });
const meta = (bars: Candle[]) => ({ bars, signalTime: ts("09:30"), orbHigh: 101, orbLow: 99, underlyingEntry: 101.5, underlyingStop: 100.4, underlyingTarget: 103.15 });

describe("parseProfileFilter", () => {
  it("defaults to exec-v1 for a missing or unknown value, and takes the first of a repeated param", () => {
    assert.equal(parseProfileFilter(undefined), "exec-v1");
    assert.equal(parseProfileFilter(undefined, "all"), "all", "/opportunities passes its own fallback");
    assert.equal(parseProfileFilter("bogus", "all"), "all");
    assert.equal(parseProfileFilter("bogus"), "exec-v1");
    assert.equal(parseProfileFilter(["all", "lab-scalp-2m"]), "all");
  });
  it("accepts every filter value", () => {
    for (const v of ["all", "exec-v1", "lab-candle-5m", "lab-scalp-2m", "lab-options-runner", "lab-stocks-intraday"]) assert.equal(parseProfileFilter(v), v);
  });
  it("shows the disabled and negative-expectancy lanes only in the research group, and labels the default All Active", () => {
    assert.deepEqual(PRIMARY_PROFILE_FILTERS, ["all", "exec-v1", "lab-candle-5m", "lab-options-runner", "lab-focused-nifty-orb", "lab-nifty-confluence"]);
    assert.deepEqual(RESEARCH_PROFILE_FILTERS, ["lab-scalp-2m", "lab-stocks-intraday"]);
    assert.equal(PROFILE_FILTERS.find((f) => f.value === "all")?.label, "All Active");
    assert.deepEqual([...ALL_ACTIVE_LANES], ["lab-candle-5m", "lab-options-runner", "lab-focused-nifty-orb", "lab-nifty-confluence"]);
  });
});

describe("whyNoSetupLines", () => {
  const row = (lane: "lab-candle-5m" | "lab-options-runner", gates: Record<string, number> | null, blocker: string | null = null) => ({
    index: "NIFTY", timeframe: "5m", lane, bars: 40, firstBar: "09:15", blocker,
    latest: gates === null ? null : { barTime: "10:35", outcome: "no breakout", volRatio: 0.8, rsi: 51, trend: "EMA9<EMA21", gates },
  });
  it("lists each lane's gate counts in order, zeros included, under the last scan time", () => {
    const lines = whyNoSetupLines([row("lab-candle-5m", { no_daily_ctx: 0, or_width: 1, htf_15m: 4, rvol_gate: 2, score_gate: 0, no_pullback: 0 })], "2026-12-09T05:10:00.000Z", ["lab-candle-5m"]);
    assert.equal(lines[0], "Why 0 setups right now · last scan 10:40 IST");
    assert.equal(lines[1], "5m Candle NIFTY: Daily Context 0 · OR Width 1 · 15m Trend 4 · RVOL 2 · Score 0 · Pullback 0");
  });
  it("names the blocker or a missing scan instead of counts, and skips lanes outside the view", () => {
    const lines = whyNoSetupLines([row("lab-candle-5m", null, "bars start 09:20"), row("lab-options-runner", null)], null, ["lab-candle-5m"]);
    assert.deepEqual(lines, ["Why 0 setups right now · last scan not yet on this server", "5m Candle NIFTY: ✗ bars start 09:20"]);
  });

  it("shows the last bar and its outcome for a lane without gate counts, not 'no bar scanned yet'", () => {
    const confluence = { index: "NIFTY", timeframe: "5m", lane: "lab-nifty-confluence", bars: 40, firstBar: "09:15", blocker: null,
      latest: { barTime: "10:35", outcome: "CE_OI_NOT_UNWINDING (break seen, layers failed)", volRatio: null, rsi: null, trend: null } };
    const lines = whyNoSetupLines([confluence], null, ["lab-nifty-confluence"]);
    assert.equal(lines[1], "NIFTY Confluence NIFTY: 10:35 CE_OI_NOT_UNWINDING (break seen, layers failed)");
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
    assert.equal(recordBadge({ strategyProfile: "lab-scalp-2m", labMeta: { patternName: "PULLBACK_5M_TREND" } }), "5m Pullback · Trend Pullback");
    assert.equal(recordBadge({ strategyProfile: "lab-scalp-2m" }), "5m Pullback");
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

describe("sizingText one-lot floor", () => {
  it("says a lone lot over the ₹5,000 budget used the ₹7,500 floor", () => {
    const floor = { lots: 1, quantity: 30, lotSize: 30, riskRupees: 6821, oneLotRiskRupees: 6821, status: "SIZED" };
    assert.equal(sizingText(floor), "1 lot · qty 30 · risk ₹6,821 (one-lot floor, max ₹7,500)");
  });
});

describe("candleCutoffNote", () => {
  it("is silent before 13:30 IST and states the pause from 13:30 on, with active trades still managed", () => {
    assert.equal(candleCutoffNote(new Date("2026-10-05T07:59:00Z")), null); // 13:29 IST
    assert.equal(candleCutoffNote(new Date("2026-10-05T08:00:00Z")), "New 5m entries paused after 13:30 IST — active trades still managed until 15:15 IST"); // 13:30 IST
  });
});

describe("instrumentDetail", () => {
  it("shows the exchange for a cash stock, never a strike and side", () => {
    assert.equal(instrumentDetail({ instrumentType: "STOCK", legs: [{ strike: 0, type: "CE" }], strategy: "Breakout" }), "EQ · NSE");
  });
  it("shows the strike and side for an option, and the strategy when no leg is recorded", () => {
    assert.equal(instrumentDetail({ instrumentType: "OPTION", legs: [{ strike: 64200, type: "CE" }], strategy: "x" }), "64200 CE");
    assert.equal(instrumentDetail({ legs: [], strategy: "Lab 5m Trend Pullback" }), "Lab 5m Trend Pullback");
  });
});

describe("scanStatusText", () => {
  it("shows the last scan and each profile's active window", () => {
    assert.equal(scanStatusText("2026-10-05T08:27:00Z"), "Last scan 13:57 IST · Active until 13:30 IST (5m candle) / 14:30 IST (5m pullback)"); // 13:57 IST
    assert.equal(scanStatusText(null), "Last scan not yet on this server · Active until 13:30 IST (5m candle) / 14:30 IST (5m pullback)");
    // A scan restored from an earlier session shows its date; today's does not.
    assert.ok(scanStatusText("2026-10-05T08:27:00Z", new Date("2026-10-06T04:00:00Z")).startsWith("Last scan 2026-10-05 13:57 IST"));
    assert.ok(scanStatusText("2026-10-05T08:27:00Z", new Date("2026-10-05T09:00:00Z")).startsWith("Last scan 13:57 IST"));
  });

  it("shows the grade and the breakdown, and nothing for an ungraded record", () => {
    assert.equal(gradeText(83.4, "A"), "Grade A · 83/100");
    assert.equal(gradeText(0, "UNGRADED"), null);
    assert.equal(gradeText(undefined, "A"), null);
    assert.equal(breakdownText({ trend: 25, volume: 21, structure: 22, rsi: 15, execution: 10 }), "Trend 25 · Vol 21 · Struct 22 · RSI 15 · Exec 10");
    assert.equal(breakdownText(undefined), null);
  });
});
