// Fixture replay: each fixture pins the exact grade and reason. Invariants hold across every fixture.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gradeCandidate, gradeReason, GRADE_THRESHOLDS, type FillInput } from "../../src/lib/recommendations/grade.ts";

interface Fixture { input: FillInput; expectedGrade: "Prime" | "Standard" | "Rejected"; expectedReason: string }
const fixtures: Fixture[] = JSON.parse(readFileSync(new URL("./fixtures/fill-grade.json", import.meta.url), "utf8"));

describe("fixture replay", () => {
  for (const f of fixtures) {
    it(`${JSON.stringify(f.input)} -> ${f.expectedGrade}`, () => {
      assert.equal(gradeCandidate(f.input), f.expectedGrade);
      assert.equal(gradeReason(f.input), f.expectedReason);
    });
  }
});

describe("invariants", () => {
  it("never Prime when spread > 1.2% or quote age > 5000 ms", () => {
    for (const f of fixtures) {
      const s = f.input.entry_spread_pct, q = f.input.entry_quote_age_ms;
      if (s == null || q == null) continue;
      if (s > GRADE_THRESHOLDS.prime.spreadPct || q > GRADE_THRESHOLDS.prime.quoteAgeMs) assert.notEqual(f.expectedGrade, "Prime");
    }
  });
  it("never graded above Rejected when any input is null", () => {
    for (const f of fixtures.filter((x) => x.input.entry_spread_pct == null || x.input.entry_quote_age_ms == null)) {
      assert.equal(gradeCandidate(f.input), "Rejected");
      assert.equal(f.expectedReason, "MISSING_TELEMETRY");
    }
  });
});
