import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { allocationDrift, holdingPeriod } from "./holdingPeriod.ts";

describe("holding period (12-month LTCG line)", () => {
  it("is long-term from the 12-month anniversary, not before", () => {
    assert.deepEqual(holdingPeriod("2024-06-10", "2025-06-10"), { term: "LTCG", ltcgFrom: "2025-06-10", daysToLtcg: 0 });
    assert.equal(holdingPeriod("2024-06-10", "2025-06-09").term, "STCG");
  });

  it("clamps a leap-day purchase to the last day of February", () => {
    assert.equal(holdingPeriod("2024-02-29", "2025-02-28").ltcgFrom, "2025-02-28");
    assert.equal(holdingPeriod("2024-02-29", "2025-02-28").term, "LTCG");
  });

  it("counts days to LTCG while short-term", () => {
    const h = holdingPeriod("2025-01-15", "2025-06-01");
    assert.equal(h.term, "STCG");
    assert.equal(h.ltcgFrom, "2026-01-15");
    assert.equal(h.daysToLtcg, 228);
  });

  it("fails closed to STCG on a malformed date", () => {
    assert.deepEqual(holdingPeriod("15/01/2024", "2026-01-01"), { term: "STCG", ltcgFrom: null, daysToLtcg: null });
    assert.equal(holdingPeriod("2024-01-15", "not-a-date").term, "STCG");
  });
});

describe("allocation drift warning (more than 5 points either way)", () => {
  it("warns on drift above 5 points", () => {
    assert.deepEqual(allocationDrift(28, 22), { driftPts: 6, warning: "drift +6 pts from 22% target" });
  });

  it("warns on drift below −5 points", () => {
    assert.equal(allocationDrift(16.9, 22).warning, "drift -5.1 pts from 22% target");
  });

  it("is silent at exactly 5 points and inside the band", () => {
    assert.equal(allocationDrift(27, 22).warning, null, "exactly 5 is not more than 5");
    assert.equal(allocationDrift(25, 22).warning, null);
  });
});
