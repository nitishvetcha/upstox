import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { entryAction, horizonDisplay, stopLevels, whyBullets, zonePosition } from "./longTermExplain.ts";

const zone = { low: 1489, high: 1542 };

describe("entry plan in plain English", () => {
  it("more than 5% above the buy zone: wait for the dip", () => {
    assert.equal(entryAction(1790, zone), "Wait for dip to ₹1,489 – ₹1,542");
  });
  it("inside the buy zone: accumulate now", () => {
    assert.equal(entryAction(1500, zone), "In Buy Zone — accumulate now");
  });
  it("just above the zone: start small", () => {
    assert.match(entryAction(1560, zone), /start small/);
  });
  it("below the zone: confirm structure first", () => {
    assert.match(entryAction(1400, zone), /Below Buy Zone/);
  });
  it("no zone: says why", () => {
    assert.match(entryAction(1500, null), /Buy zone unavailable/);
  });
  it("header position reads as a percentage from the zone", () => {
    assert.equal(zonePosition(1790, zone), "16% above Buy Zone");
    assert.equal(zonePosition(1500, zone), "inside Buy Zone");
  });
});

describe("stop levels are labelled, not conflated", () => {
  it("keeps the 2×ATR current-price stop and the 200 DMA floor as separate values", () => {
    const s = stopLevels(1790, 40, 1600);
    assert.equal(s.volatilityStop, 1710);
    assert.equal(s.structuralFloor, 1600);
    assert.match(s.volatilityLabel, /2×ATR/);
    assert.match(s.structuralLabel, /200 DMA/);
    assert.equal(s.format(null), "—");
  });
});

describe("why this rating", () => {
  const base = {
    technicals: { ltp: 1790, sma50: 1700, sma200: 1600, high52w: 1900, low52w: 1200, atr14: 40 },
    valuation: { pe: 73.4, sectorPe: 23.8, pb: null, sectorPb: null, verdict: "x" },
    subscores: { fundamentals: 20, valuation: 0, technicals: 30 },
    horizon: { code: "SHORT_POSITIONAL" as const, label: "1–3 Months (Short Positional)", reasons: [] },
    plan: {} as never,
  };
  it("names the expensive valuation with both numbers", () => {
    assert.equal(whyBullets(base)[0], "Expensive vs. sector (P/E 73.4 vs 23.8)");
  });
  it("gives at most three reasons, covering fundamentals and trend", () => {
    const b = whyBullets(base);
    assert.equal(b.length, 3);
    assert.match(b[1]!, /Weak fundamentals \(20\/48/);
    assert.match(b[2]!, /above the 200-day average/);
  });
  it("says so when fundamentals are missing", () => {
    const b = whyBullets({ ...base, subscores: { fundamentals: null, valuation: null, technicals: 30 }, valuation: { ...base.valuation, pe: null } });
    assert.match(b[0]!, /Fundamentals not available/);
  });
  it("turns the label into a short horizon line", () => {
    assert.equal(horizonDisplay("1–3 Months (Short Positional)"), "1–3 Months · Short Positional");
  });
});
