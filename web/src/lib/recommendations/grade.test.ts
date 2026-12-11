// Fill grade boundaries: Prime 1.2% / 5000 ms, Standard = exec-v1.2 entry gates (2.5% / 30000 ms), anything else Rejected.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { gradeCandidate, gradeReason, GRADE_THRESHOLDS } from "./grade.ts";

const c = (entry_spread_pct: number | null, entry_quote_age_ms: number | null) => ({ entry_spread_pct, entry_quote_age_ms });

describe("thresholds", () => {
  it("Standard takes the exec-v1.2 entry gates, not restated values", () => {
    assert.equal(GRADE_THRESHOLDS.standard.spreadPct, 2.5);
    assert.equal(GRADE_THRESHOLDS.standard.quoteAgeMs, 30_000);
  });
});

describe("spread boundary at 1.2%", () => {
  it("1.19 is Prime", () => assert.equal(gradeCandidate(c(1.19, 1000)), "Prime"));
  it("1.2 is Prime (inclusive)", () => assert.equal(gradeCandidate(c(1.2, 1000)), "Prime"));
  it("1.21 is Standard", () => assert.equal(gradeCandidate(c(1.21, 1000)), "Standard"));
});

describe("quote age boundary at 5000 ms", () => {
  it("4999 is Prime", () => assert.equal(gradeCandidate(c(0.5, 4999)), "Prime"));
  it("5000 is Prime (inclusive)", () => assert.equal(gradeCandidate(c(0.5, 5000)), "Prime"));
  it("5001 is Standard", () => assert.equal(gradeCandidate(c(0.5, 5001)), "Standard"));
});

describe("exec gate boundaries for Standard", () => {
  it("spread 2.5 is Standard", () => assert.equal(gradeCandidate(c(2.5, 1000)), "Standard"));
  it("spread 2.51 is Rejected", () => assert.equal(gradeCandidate(c(2.51, 1000)), "Rejected"));
  it("quote age 30000 is Standard", () => assert.equal(gradeCandidate(c(0.5, 30_000)), "Standard"));
  it("quote age 30001 is Rejected", () => assert.equal(gradeCandidate(c(0.5, 30_001)), "Rejected"));
});

describe("fail closed on missing telemetry", () => {
  for (const [name, input] of [
    ["null spread", c(null, 1000)],
    ["null quote age", c(0.5, null)],
    ["both null", c(null, null)],
    ["NaN spread", c(Number.NaN, 1000)],
    ["negative quote age", c(0.5, -1)],
    ["undefined spread", { entry_spread_pct: undefined, entry_quote_age_ms: 1000 }],
  ] as const) {
    it(`${name} is Rejected with MISSING_TELEMETRY`, () => {
      assert.equal(gradeCandidate(input), "Rejected");
      assert.equal(gradeReason(input), "MISSING_TELEMETRY");
    });
  }
});

describe("reasons", () => {
  it("names the breached gate", () => {
    assert.equal(gradeReason(c(2.6, 1000)), "Rejected: spread 2.6% above 2.5%");
    assert.equal(gradeReason(c(0.5, 31_000)), "Rejected: quote age 31000 ms above 30000 ms");
  });
  it("names both breaches when both fail", () => {
    assert.equal(gradeReason(c(3, 31_000)), "Rejected: spread 3% above 2.5% and quote age 31000 ms above 30000 ms");
  });
});

describe("invariants over a grid", () => {
  const spreads = [0, 1.2, 1.21, 2.5, 2.51, 5];
  const ages = [0, 4999, 5000, 5001, 30_000, 30_001];
  it("never Prime when any Prime threshold is breached; never above Standard when an exec gate is breached", () => {
    for (const s of spreads) for (const q of ages) {
      const g = gradeCandidate(c(s, q));
      if (s > GRADE_THRESHOLDS.prime.spreadPct || q > GRADE_THRESHOLDS.prime.quoteAgeMs) assert.notEqual(g, "Prime", `${s}/${q}`);
      if (s > GRADE_THRESHOLDS.standard.spreadPct || q > GRADE_THRESHOLDS.standard.quoteAgeMs) assert.equal(g, "Rejected", `${s}/${q}`);
    }
  });
});
