import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Candle } from "../types.ts";
import type { PaperOpportunity } from "../services/paperOpportunityStore.ts";
import { collectLabOpportunities, LAB_SIGNAL_MAX_AGE_MS, type LabCollectDeps } from "./collector.ts";
import { mockSnapshotTradeInputs as mockSnapshot } from "../testFixtures/mockSnapshotTradeInputs.ts";

const M = new Date("2026-10-05T07:00:00Z");
const ts = (hhmm: string) => `2026-10-05T${hhmm}:00+05:30`;
const bar = (hhmm: string, o: number, h: number, l: number, c: number): Candle => ({ timestamp: ts(hhmm), open: o, high: h, low: l, close: c, volume: null });

// Opening range 09:15-09:30 (high 101), then a 5-minute close at 101.5 at 09:30: a fresh long breakout.
const BREAKOUT_BARS: Candle[] = [
  bar("09:15", 100, 101, 99, 100),
  bar("09:20", 100, 101, 99, 100),
  bar("09:25", 100, 101, 99, 100),
  bar("09:30", 100, 101.6, 100.4, 101.5),
];
const SIGNAL_CLOSED_AT = Date.parse(ts("09:35"));

function setup(overrides: Partial<LabCollectDeps> = {}) {
  const saved: PaperOpportunity[] = [];
  const snapshot = mockSnapshot("nifty", M);
  const deps: LabCollectDeps = {
    now: () => new Date(SIGNAL_CLOSED_AT + 2 * 60_000),
    candles5m: async (index) => (index === "nifty" ? BREAKOUT_BARS : []),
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

  it("skips a signal when this index, direction and session already has a lab opportunity", async () => {
    // Stored records carry the real creation time; this one was recorded earlier in the same session.
    const earlier = [{ strategyProfile: "lab-candle-5m" as const, underlying: "NIFTY", direction: "BULLISH" as const, createdAt: ts("09:40") }];
    const { deps } = setup({ existing: () => earlier });
    assert.deepEqual((await collectLabOpportunities(deps)).created, []);
  });

  it("skips a signal whose bar closed outside the freshness window", async () => {
    const { deps } = setup({ now: () => new Date(SIGNAL_CLOSED_AT + LAB_SIGNAL_MAX_AGE_MS + 60_000) });
    assert.deepEqual((await collectLabOpportunities(deps)).created, []);
  });

  it("records nothing and reports an error when the provider is not LIVE (fail closed)", async () => {
    const { deps } = setup({ provenanceOk: () => false });
    const result = await collectLabOpportunities(deps);
    assert.deepEqual(result.created, []);
    assert.match(result.errors[0] ?? "", /provenance not LIVE/);
  });

  it("isolates one index's failure from the other index", async () => {
    const { deps, saved } = setup({
      candles5m: async (index) => {
        if (index === "nifty") throw new Error("boom");
        return BREAKOUT_BARS;
      },
    });
    const result = await collectLabOpportunities(deps);
    assert.deepEqual(result.errors, ["nifty: boom"]);
    assert.equal(saved.length, 1);
    assert.equal(saved[0]!.underlying, "BANKNIFTY");
  });
});
