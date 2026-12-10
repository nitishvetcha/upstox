// The candle lab scans all five F&O indices; the Option Runner Lab scans RUNNER_LIVE_INDEXES only. Covers the index universe, lot-size fallback, the no-futures path, strike
// selection and the one-lot sizing for the expensive indices, and the telemetry lines naming every index.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { LAB_LIVE_INDEXES, collectLabOpportunities, pickLabStrike } from "./collector.ts";
import { spotWithFuturesVolume } from "./bars.ts";
import { labFallbackLotSize, labRiskOverride, RUNNER_LIVE_INDEXES } from "./profiles.ts";
import { barReadinessLine } from "./present.ts";
import { lastLabBarReadiness, type LabBarReadiness } from "./scanStatus.ts";
import { buildLabAnalysis, atmRow } from "./premium.ts";
import { evaluateTradeRisk } from "../services/risk/riskService.ts";
import { mockSnapshotTradeInputs as mockSnapshot } from "../testFixtures/mockSnapshotTradeInputs.ts";
import type { Candle, IndexId, Snapshot } from "../types.ts";

const M = new Date("2026-10-05T07:00:00Z"); // 12:30 IST

describe("lab index universe and lot sizes", () => {
  it("scans all five F&O indices", () => {
    assert.deepEqual(LAB_LIVE_INDEXES, ["nifty", "banknifty", "finnifty", "midcpnifty", "sensex"]);
  });

  it("the option runner scans NIFTY, BANKNIFTY and FINNIFTY only (SENSEX and MIDCPNIFTY refuted in IS)", () => {
    assert.deepEqual(RUNNER_LIVE_INDEXES, ["nifty", "banknifty", "finnifty"]);
  });

  it("falls back to the exchange lots when contract metadata has none", () => {
    assert.equal(labFallbackLotSize("nifty", "2026-12-29"), 65);
    assert.equal(labFallbackLotSize("banknifty", "2026-12-29"), 30);
    assert.equal(labFallbackLotSize("finnifty", "2026-12-29"), 60);
    assert.equal(labFallbackLotSize("midcpnifty", "2026-12-29"), 120);
    assert.equal(labFallbackLotSize("sensex", "2026-12-29"), 20, "SENSEX Dec-2026 expiry");
    assert.equal(labFallbackLotSize("sensex", "2027-01-28"), 25, "SENSEX Jan-2027 onward");
    assert.equal(labFallbackLotSize("crudeoil", "2026-12-29"), null, "commodities have no index lot fallback");
  });
});

describe("lane volume without futures", () => {
  const spot: Candle[] = [{ timestamp: "2026-12-08T09:15:00+05:30", open: 100, high: 101, low: 99, close: 100, volume: null }];

  it("drops to spot-only bars when there is no futures series or the series has no volume", () => {
    assert.equal(spotWithFuturesVolume(spot, null)[0]!.volume, null);
    const zero = [{ ...spot[0]!, volume: 0 }];
    assert.equal(spotWithFuturesVolume(spot, zero)[0]!.volume, null);
  });

  it("copies futures volume onto the spot bars when it is present", () => {
    const futures = [{ ...spot[0]!, volume: 1200 }];
    assert.equal(spotWithFuturesVolume(spot, futures)[0]!.volume, 1200);
  });
});

describe("strike selection and one-lot sizing on the new indices", () => {
  for (const index of ["finnifty", "sensex"] as IndexId[]) {
    it(`${index}: the strike is an ATM-or-OTM pick on the chain, and the fallback lot lets it size`, () => {
      const snap = mockSnapshot(index, M);
      const atm = atmRow(snap.chain, snap.spot)!;
      const row = pickLabStrike(snap, "lab-candle-5m", "LONG", M);
      assert.ok(row, "a strike is picked");
      assert.ok(row!.strike >= atm.strike, "a LONG takes the ATM or higher CE strikes");

      const plan = buildLabAnalysis(snap, { profile: "lab-candle-5m", direction: "LONG", strike: row!.strike, optionType: "CE" }, M).plan;
      assert.ok(plan, "the lab builds a plan for the picked strike");
      const noLot = evaluateTradeRisk(plan!, { ...snap, lotSize: null } as Snapshot, {}, labRiskOverride("lab-candle-5m"), M);
      assert.ok(noLot.reasons.includes("UNKNOWN_LOT_SIZE"), "without a lot the sizing refuses");
      const withLot = evaluateTradeRisk(plan!, { ...snap, lotSize: labFallbackLotSize(index, snap.expiry) } as Snapshot, {}, labRiskOverride("lab-candle-5m"), M);
      assert.ok(!withLot.reasons.includes("UNKNOWN_LOT_SIZE"), "with the fallback lot the sizing runs");
    });
  }
});

describe("five-index telemetry", () => {
  it("names every index with its 5m readiness", () => {
    const row = (index: string, timeframe: string): LabBarReadiness => ({ index, timeframe, bars: 1, firstBar: "09:15", blocker: null, latest: null });
    const rows = LAB_LIVE_INDEXES.map((i) => row(i.toUpperCase(), "5m"));
    const line = barReadinessLine(rows);
    for (const name of ["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "SENSEX"]) assert.match(line, new RegExp(`${name} 5m ✓`));
  });

  it("a collection cycle records one 5m candle row per index, plus an option runner row for each runner index", async () => {
    await collectLabOpportunities({
      now: () => M,
      candles: async () => [],
      snapshot: async () => {
        throw new Error("no snapshot: no bars, no signal");
      },
      provenanceOk: () => true,
      existing: () => [],
      save: () => {},
    });
    const rows = lastLabBarReadiness();
    assert.equal(rows.length, 8, "five candle rows and three runner rows: the option runner scans RUNNER_LIVE_INDEXES only");
    assert.ok(rows.some((r) => r.index === "SENSEX" && r.timeframe === "5m"));
    assert.ok(rows.some((r) => r.index === "FINNIFTY" && r.timeframe === "5m"));
    const runnerRows = rows.filter((r) => r.lane === "lab-options-runner").map((r) => r.index).sort();
    assert.deepEqual(runnerRows, ["BANKNIFTY", "FINNIFTY", "NIFTY"]);
  });
});
