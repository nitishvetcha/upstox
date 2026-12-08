// Completed-bar filter and the latest-check line on /opportunities.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { completedBars } from "./bars.ts";
import { latestCheckLine } from "./present.ts";
import type { LabBarReadiness } from "./scanStatus.ts";
import type { Candle } from "../types.ts";

const bar = (timestamp: string, volume: number | null = 10): Candle => ({ timestamp, open: 100, high: 101, low: 99, close: 100, volume });

describe("completedBars", () => {
  const now = Date.parse("2026-12-08T04:40:00.000Z"); // 10:10 IST

  it("keeps a bar whose interval ended exactly at now, and drops one still forming", () => {
    const closed = bar("2026-12-08T09:05:00+05:30"); // 09:05 to 09:10, ended before now
    const edge = bar("2026-12-08T09:55:00+05:30"); // 09:55 to 10:00 for 5m, ended before now
    const forming = bar("2026-12-08T10:10:00+05:30"); // 10:10 to 10:15: still forming at 10:10
    const kept = completedBars([closed, edge, forming], 5, now);
    assert.deepEqual(kept.map((c) => c.timestamp), [closed.timestamp, edge.timestamp]);
  });

  it("drops a forming minute from a resampled 5m bucket built from closed 1-minute bars", () => {
    const bucket = bar("2026-12-08T10:05:00+05:30", 500); // only 10:05 to 10:09 closed: the 5m bar ends at 10:10
    assert.deepEqual(completedBars([bucket], 5, Date.parse("2026-12-08T04:38:00.000Z")), [], "at 10:08 the bucket is not complete");
    assert.equal(completedBars([bucket], 5, now).length, 1);
  });
});

describe("latestCheckLine", () => {
  const row = (index: string, timeframe: string, latest: LabBarReadiness["latest"], blocker: string | null = null): LabBarReadiness => ({
    index, timeframe, bars: 10, firstBar: "09:15", blocker, latest,
  });

  it("formats each lane's last completed bar with its volume, RSI and trend", () => {
    const rows = [
      row("NIFTY", "5m", { barTime: "10:40", outcome: "no breakout", volRatio: 0.8, rsi: 51.4, trend: "EMA9<EMA21" }),
      row("NIFTY", "2m", { barTime: "10:40", outcome: "no swing break", volRatio: null, rsi: 48, trend: null }),
      row("BANKNIFTY", "5m", { barTime: "10:35", outcome: "VWAP_ENGULFING_5M blocked: spread too wide", volRatio: 0.9, rsi: 60, trend: "EMA9>EMA21" }),
      row("BANKNIFTY", "2m", null, "no completed bar yet"),
    ];
    assert.equal(
      latestCheckLine(rows),
      "Latest check: NIFTY 5m 10:40 bar no breakout (vol 0.8x, RSI 51, EMA9<EMA21) · NIFTY 2m 10:40 bar no swing break (vol n/a, RSI 48) · " +
        "BANKNIFTY 5m 10:35 bar VWAP_ENGULFING_5M blocked: spread too wide (vol 0.9x, RSI 60, EMA9>EMA21) · BANKNIFTY 2m ✗ no completed bar yet",
    );
  });

  it("says so when no lab scan has run in this process", () => {
    assert.equal(latestCheckLine([]), "Latest check: no lab scan yet in this process");
  });
});
