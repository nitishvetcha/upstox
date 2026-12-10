// Mid-morning connect: the collector reads today's intraday bars from 09:15 IST on the first scan, so both lanes have
// their opening range at once. A feed that starts late, or is empty, is reported as the blocker, not a silent gap.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { collectLabOpportunities, type LabCollectDeps } from "./collector.ts";
import { lastLabBarReadiness } from "./scanStatus.ts";
import { barReadinessLine } from "./present.ts";
import type { Candle } from "../types.ts";

const NOW = new Date("2026-12-08T04:40:00.000Z"); // 10:10 IST, 8 Dec

// Flat completed bars from `startIst` (HH:MM IST) on a fixed grid. Flat bars never trigger a breakout.
function bars(startIst: string, minutes: number, count: number): Candle[] {
  const start = Date.parse(`2026-12-08T${startIst}:00+05:30`);
  return Array.from({ length: count }, (_, i) => ({
    timestamp: new Date(start + i * minutes * 60_000).toISOString(),
    open: 100, high: 100.5, low: 99.5, close: 100, volume: 10,
  }) as Candle);
}

function deps(candles: LabCollectDeps["candles"]): LabCollectDeps {
  return {
    now: () => NOW,
    candles,
    snapshot: async () => {
      throw new Error("no snapshot: these tests produce no signal");
    },
    provenanceOk: () => true,
    existing: () => [],
    save: () => {},
  };
}

describe("collector warmup and bar readiness", () => {
  it("a mid-morning connect with bars from 09:15 is ready for every index at once", async () => {
    await collectLabOpportunities(deps(async (_index, minutes) => bars("09:15", minutes, Math.floor(55 / minutes))));
    const rows = lastLabBarReadiness();
    const nifty5 = rows.find((r) => r.index === "NIFTY" && r.timeframe === "5m");
    assert.equal(nifty5?.firstBar, "09:15");
    assert.equal(nifty5?.blocker, null);
    assert.equal(rows.length, 8, "five candle rows, and option runner rows for NIFTY, BANKNIFTY and FINNIFTY only");
    assert.ok(!rows.some((r) => r.lane === "lab-options-runner" && (r.index === "SENSEX" || r.index === "MIDCPNIFTY")));
    assert.match(barReadinessLine(rows), /^Bars ready: NIFTY 5m Candle ✓ Option Runner ✓ · BANKNIFTY/);
  });

  it("a feed that starts after the open names the blocker instead of failing silently", async () => {
    await collectLabOpportunities(deps(async (_index, minutes) => bars("09:40", minutes, Math.floor(30 / minutes))));
    const row = lastLabBarReadiness().find((r) => r.index === "NIFTY" && r.timeframe === "5m");
    assert.match(row?.blocker ?? "", /bars start 09:40, not 09:15/);
    assert.match(barReadinessLine(lastLabBarReadiness()), /NIFTY 5m Candle ✗ bars start 09:40/);
  });

  it("an empty feed is reported as no completed bar yet", async () => {
    await collectLabOpportunities(deps(async () => []));
    const row = lastLabBarReadiness().find((r) => r.index === "BANKNIFTY" && r.timeframe === "5m");
    assert.equal(row?.blocker, "no completed bar yet");
  });

  it("a bar still forming at 10:10 is never scanned: the last evaluated 5m bar is 10:05", async () => {
    // 09:15 to 10:10 inclusive: the 10:10 five-minute bar runs to 10:15, so it is still forming at 10:10 and carries partial volume.
    const feed = bars("09:15", 5, 12).map((c, i) => (i === 11 ? { ...c, volume: 1 } : c));
    await collectLabOpportunities(deps(async () => feed));
    const row = lastLabBarReadiness().find((r) => r.index === "NIFTY" && r.timeframe === "5m");
    assert.equal(row?.bars, 11, "eleven completed five-minute bars, the forming one excluded");
    assert.equal(row?.latest?.barTime, "10:05");
  });
});
