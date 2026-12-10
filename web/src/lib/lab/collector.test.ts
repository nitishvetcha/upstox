import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Candle, UnderlyingId } from "../types.ts";
import type { PaperOpportunity } from "../services/paperOpportunityStore.ts";
import { collectLabOpportunities, type LabCollectDeps } from "./collector.ts";
import { isLiveLabProfile, labSignalMaxAgeMs } from "./profiles.ts";
import { lastLabBarReadiness } from "./scanStatus.ts";
import type { PremiumObservation } from "./premiumObservations.ts";
import { mockSnapshotTradeInputs as mockSnapshot } from "../testFixtures/mockSnapshotTradeInputs.ts";

const M = new Date("2026-10-05T07:00:00Z");
const ts = (hhmm: string) => `2026-10-05T${hhmm}:00+05:30`;
const bar = (hhmm: string, o: number, h: number, l: number, c: number, volume: number | null = null): Candle => ({ timestamp: ts(hhmm), open: o, high: h, low: l, close: c, volume });

// Opening range 09:15-09:30 (high 100.5, low 98.8). Warm-up bars drift to 100.4 by 09:55 (the 15m trend needs three closed
// buckets). The 10:00 bar closes at 101.4 on 2x volume: a fresh long breakout with RSI ~71, EMA9 above EMA21, close above
// VWAP and a body of 79% of its range. Every chart rule passes.
const BREAKOUT_BARS: Candle[] = [
  bar("09:15", 100, 100.5, 99.5, 100, 1000),
  bar("09:20", 100, 100.2, 98.8, 99, 1000),
  bar("09:25", 99.1, 100.4, 99, 100.2, 1000),
  bar("09:30", 100.15, 100.3, 100.05, 100.25, 1000),
  bar("09:35", 100.25, 100.35, 100.15, 100.3, 1000),
  bar("09:40", 100.3, 100.4, 100.2, 100.3, 1000),
  bar("09:45", 100.3, 100.4, 100.2, 100.35, 1000),
  bar("09:50", 100.35, 100.4, 100.25, 100.3, 1000),
  bar("09:55", 100.3, 100.45, 100.25, 100.4, 1000),
  bar("10:00", 100.3, 101.6, 100.2, 101.4, 2000),
  // The first pullback to the range edge, closing back above it: the long fires here, one bar after the breakout.
  bar("10:05", 100.5, 101.4, 100.5, 101.3, 2000),
];
const SIGNAL_CLOSED_AT = Date.parse(ts("10:10"));
// Only the 5-minute lane carries a breakout here; the 2-minute lane stays empty.
const fiveMinute = (index: UnderlyingId, barMinutes: number) => (index === "nifty" && barMinutes === 5 ? BREAKOUT_BARS : []);
// The opening range is 1.7 points: 0.68x this daily ATR, inside the candle lane's 0.35x-1.20x band.
const BREAKOUT_DAILY = { priorHigh: 0, priorLow: 1e9, atr14: 2.5 };

function setup(overrides: Partial<LabCollectDeps> = {}) {
  const saved: PaperOpportunity[] = [];
  const snapshot = mockSnapshot("nifty", M);
  const deps: LabCollectDeps = {
    now: () => new Date(SIGNAL_CLOSED_AT + 2 * 60_000),
    candles: async (index, barMinutes) => fiveMinute(index, barMinutes),
    snapshot: async () => snapshot,
    provenanceOk: () => true,
    existing: () => [],
    save: (o) => void saved.push(o),
    dailyContext: () => BREAKOUT_DAILY,
    ...overrides,
  };
  return { deps, saved };
}

describe("collectLabOpportunities", () => {
  it("records one lab opportunity for a fresh long breakout, on the ATM call, with the premium rules", async () => {
    const { deps, saved } = setup();
    const result = await collectLabOpportunities(deps);
    assert.equal(result.errors.length, 0, result.errors.join("; "));
    assert.equal(result.created.length, 1);
    const opp = saved[0]!;
    assert.equal(opp.strategyProfile, "lab-candle-5m");
    assert.equal(opp.underlying, "NIFTY");
    assert.equal(opp.direction, "BULLISH");
    assert.equal(opp.optionType, "CE");
    assert.ok(["A+", "A", "B", "C"].includes(opp.grade), `grade ${opp.grade}`);
    const b = opp.labMeta!.scoreBreakdown!;
    assert.equal(opp.score, b.trend + b.volume + b.structure + b.rsi + b.execution);
    assert.equal(opp.stop, Math.round(opp.entry * 0.75 * 100) / 100);
    assert.equal(opp.target1, Math.round(opp.entry * 1.375 * 100) / 100);
    assert.equal(opp.provenance, "LIVE_COLLECTOR");
  });

  it("hands one compact SIGNAL premium row to recordPremium for each recorded opportunity", async () => {
    const rows: PremiumObservation[] = [];
    const { deps, saved } = setup({ recordPremium: (r) => void rows.push(...r) });
    await collectLabOpportunities(deps);
    assert.equal(saved.length, 1);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.source, "SIGNAL");
    assert.equal(rows[0]?.signalId, saved[0]!.id);
    assert.equal(rows[0]?.optionType, "CE");
  });

  it("records the chart metadata: timeframe, pattern, opening range and the underlying levels", async () => {
    const { deps, saved } = setup();
    await collectLabOpportunities(deps);
    const meta = saved[0]!.labMeta!;
    assert.equal(meta.timeframe, "5m");
    assert.equal(meta.patternName, "ORB_5M_BREAKOUT");
    assert.equal(meta.orbHigh, 100.5);
    assert.equal(meta.orbLow, 98.8);
    assert.equal(meta.underlyingEntry, 101.3); // the pullback's confirmation bar close
    assert.equal(meta.underlyingStop, 100.5); // the first pullback's low
    assert.equal(meta.underlyingTarget, 102.5); // 1.5R above the 0.8-point underlying risk
    assert.equal(meta.bars.length, 11); // every completed bar up to and including the 10:05 signal bar
    assert.equal(meta.volumeSource, "FUTURES"); // the fixture bars carry volume
  });

  it("skips a signal whose own bar is already recorded", async () => {
    const first = setup();
    assert.ok((await collectLabOpportunities(first.deps)).created.length > 0, "the first run records the signal");
    const recorded = first.saved.map((o) => ({ ...o }));
    const second = setup({ existing: () => recorded });
    assert.deepEqual((await collectLabOpportunities(second.deps)).created, []);
  });

  it("blocks a second same-direction trade in a profile while one is OPEN on another index", async () => {
    // BANKNIFTY already holds an open BULLISH lab-candle-5m trade: NIFTY's fresh long must wait, and nothing is recorded.
    const openElsewhere = [{
      strategyProfile: "lab-candle-5m" as const, underlying: "BANKNIFTY", direction: "BULLISH" as const, status: "OPEN" as const,
      createdAt: ts("09:50"), labMeta: { signalTime: ts("09:50") },
    }];
    const { deps, saved } = setup({ existing: () => openElsewhere as never });
    const result = await collectLabOpportunities(deps);
    assert.deepEqual(result.created, []);
    assert.equal(saved.length, 0);
    assert.ok(result.blocked.some((b) => b.includes("across indices")), result.blocked.join("; "));
  });

  it("does not let an earlier bar in the same session block a fresh signal", async () => {
    // An earlier, different signal bar on the same index, profile and direction must not suppress the new one.
    const earlier = [{
      strategyProfile: "lab-candle-5m" as const, underlying: "NIFTY", direction: "BULLISH" as const, createdAt: ts("10:10"),
      labMeta: { signalTime: ts("09:30") },
    }];
    const { deps, saved } = setup({ existing: () => earlier as never });
    assert.ok((await collectLabOpportunities(deps)).created.length > 0, "a later bar is recorded");
    assert.ok(saved.length > 0);
  });

  it("skips a signal whose bar closed outside the profile's freshness window", async () => {
    const { deps } = setup({ now: () => new Date(SIGNAL_CLOSED_AT + labSignalMaxAgeMs("lab-candle-5m") + 60_000) });
    assert.deepEqual((await collectLabOpportunities(deps)).created, []);
  });

  it("records nothing and reports an error when the provider is not LIVE (fail closed)", async () => {
    const { deps } = setup({ provenanceOk: () => false });
    const result = await collectLabOpportunities(deps);
    assert.deepEqual(result.created, []);
    assert.match(result.errors[0] ?? "", /provenance not LIVE/);
  });

  it("isolates one index's failure from the other index, for every profile", async () => {
    const { deps, saved } = setup({
      candles: async (index, barMinutes) => {
        if (index === "nifty") throw new Error("boom");
        return index === "banknifty" && barMinutes === 5 ? BREAKOUT_BARS : [];
      },
    });
    const result = await collectLabOpportunities(deps);
    assert.equal(result.errors.length, 2, "one error per live profile (candle 5m and options runner; 2m pullback is disabled) on the failing index");
    assert.ok(result.errors.every((e) => e.startsWith("nifty") && e.endsWith("boom")));
    assert.equal(saved.length, 1, "banknifty still records its breakout");
    assert.equal(saved[0]!.underlying, "BANKNIFTY");
  });

  it("the option runner never records a BANKNIFTY signal (NIFTY only)", async () => {
    const { deps, saved } = setup({ candles: async (index, barMinutes) => (index === "banknifty" && barMinutes === 5 ? BREAKOUT_BARS : []) });
    await collectLabOpportunities(deps);
    assert.equal(saved.filter((o) => o.strategyProfile === "lab-options-runner" && o.underlying === "BANKNIFTY").length, 0);
  });

  it("records no live lab-scalp-2m signal, while the 5m candle lane still records", async () => {
    // Feed the breakout to every bar size, so the 2m (pullback) lane has the same bars the 5m lane gets.
    const { deps, saved } = setup({ candles: async (index) => (index === "nifty" ? BREAKOUT_BARS : []) });
    const result = await collectLabOpportunities(deps);
    assert.equal(result.errors.length, 0, result.errors.join("; "));
    assert.ok(saved.some((o) => o.strategyProfile === "lab-candle-5m"), "5m candle lane stays active");
    assert.equal(saved.filter((o) => o.strategyProfile === "lab-scalp-2m").length, 0, "2m pullback lane is disabled for live");
  });

  it("reports 'no daily context' for the candle and runner lanes, never 'no breakout', and counts the candle lane's rejects", async () => {
    const { deps } = setup({ dailyContext: () => null });
    await collectLabOpportunities(deps);
    const rows = lastLabBarReadiness().filter((r) => r.index === "NIFTY" && r.timeframe === "5m");
    assert.equal(rows.length, 2, "candle and runner keep separate rows on the same 5m bars");
    const candle = rows.find((r) => r.lane === "lab-candle-5m");
    assert.equal(candle?.latest?.outcome, "no daily context");
    assert.equal(candle?.latest?.gates?.no_daily_ctx, 1, "the candle scanner counts the bar at the daily-context gate");
    assert.equal(rows.find((r) => r.lane === "lab-options-runner")?.latest?.outcome, "no daily context");
  });

  it("gates live profiles: lab-scalp-2m is off, the candle and options runner lanes are on", () => {
    assert.equal(isLiveLabProfile("lab-scalp-2m"), false);
    assert.equal(isLiveLabProfile("lab-candle-5m"), true);
    assert.equal(isLiveLabProfile("lab-options-runner"), true);
  });
});
