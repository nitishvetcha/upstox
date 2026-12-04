import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Candle, UnderlyingId } from "../types.ts";
import type { PaperOpportunity } from "../services/paperOpportunityStore.ts";
import { collectLabOpportunities, type LabCollectDeps } from "./collector.ts";
import { labSignalMaxAgeMs } from "./profiles.ts";
import { mockSnapshotTradeInputs as mockSnapshot } from "../testFixtures/mockSnapshotTradeInputs.ts";

const M = new Date("2026-10-05T07:00:00Z");
const ts = (hhmm: string) => `2026-10-05T${hhmm}:00+05:30`;
const bar = (hhmm: string, o: number, h: number, l: number, c: number, volume: number | null = null): Candle => ({ timestamp: ts(hhmm), open: o, high: h, low: l, close: c, volume });

// Opening range 09:15-09:30 (high 101, low 99), then a 5-minute close at 101.5 at 09:30: a fresh long breakout.
const BREAKOUT_BARS: Candle[] = [
  bar("09:15", 100, 101, 99, 100),
  bar("09:20", 100, 101, 99, 100),
  bar("09:25", 100, 101, 99, 100),
  bar("09:30", 100, 101.6, 100.4, 101.5),
];
const SIGNAL_CLOSED_AT = Date.parse(ts("09:35"));
// Only the 5-minute lane carries a breakout here; the 2-minute lane stays empty.
const fiveMinute = (index: UnderlyingId, barMinutes: number) => (index === "nifty" && barMinutes === 5 ? BREAKOUT_BARS : []);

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
    assert.equal(opp.grade, "UNGRADED");
    assert.equal(opp.stop, Math.round(opp.entry * 0.75 * 100) / 100);
    assert.equal(opp.target1, Math.round(opp.entry * 1.375 * 100) / 100);
    assert.equal(opp.provenance, "LIVE_COLLECTOR");
  });

  it("records the chart metadata: timeframe, pattern, opening range and the underlying levels", async () => {
    const { deps, saved } = setup();
    await collectLabOpportunities(deps);
    const meta = saved[0]!.labMeta!;
    assert.equal(meta.timeframe, "5m");
    assert.equal(meta.patternName, "ORB_5M_BREAKOUT");
    assert.equal(meta.orbHigh, 101);
    assert.equal(meta.orbLow, 99);
    assert.equal(meta.underlyingEntry, 101.5);
    assert.equal(meta.underlyingStop, 100.4);
    assert.equal(meta.underlyingTarget, 103.15); // 1.5R above the 1.1-point underlying risk
    assert.equal(meta.bars.length, 4);
    assert.equal(meta.volumeSource, "NONE");
  });

  it("skips a signal when this index, profile, direction and session already has a lab opportunity", async () => {
    // Stored records carry the real creation time; this one was recorded earlier in the same session.
    const earlier = [{ strategyProfile: "lab-candle-5m" as const, underlying: "NIFTY", direction: "BULLISH" as const, createdAt: ts("09:40") }];
    const { deps } = setup({ existing: () => earlier });
    assert.deepEqual((await collectLabOpportunities(deps)).created, []);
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
        return barMinutes === 5 ? BREAKOUT_BARS : [];
      },
    });
    const result = await collectLabOpportunities(deps);
    assert.equal(result.errors.length, 2, "one error per profile on the failing index");
    assert.ok(result.errors.every((e) => e.startsWith("nifty") && e.endsWith("boom")));
    assert.equal(saved.length, 1, "banknifty still records its breakout");
    assert.equal(saved[0]!.underlying, "BANKNIFTY");
  });
});
