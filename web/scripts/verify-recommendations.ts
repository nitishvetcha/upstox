// Mechanical conformance check of the fill grade against the fixtures. It does not validate the strategy statistically.
// Run: node --experimental-strip-types scripts/verify-recommendations.ts   (exit 1 on any violation)
import { readFileSync } from "node:fs";
import { gradeCandidate, gradeReason, GRADE_THRESHOLDS, type FillInput } from "../src/lib/recommendations/grade.ts";

interface Fixture { input: FillInput; expectedGrade: string; expectedReason: string }
const fixtures: Fixture[] = JSON.parse(readFileSync(new URL("../tests/strategy-conformance/fixtures/fill-grade.json", import.meta.url), "utf8"));

const violations: { index: number; expected: string; got: string; reason: string; problem: string }[] = [];
let conformant = 0;
fixtures.forEach((f, index) => {
  const got = gradeCandidate(f.input);
  const reason = gradeReason(f.input);
  const s = f.input.entry_spread_pct, q = f.input.entry_quote_age_ms;
  const breached = s != null && q != null && (s > GRADE_THRESHOLDS.prime.spreadPct || q > GRADE_THRESHOLDS.prime.quoteAgeMs);
  const problems: string[] = [];
  if (got !== f.expectedGrade || reason !== f.expectedReason) problems.push("grade or reason differs from fixture");
  if (got === "Prime" && breached) problems.push("Prime despite a breached Prime threshold");
  if (problems.length === 0) conformant++;
  else violations.push({ index, expected: f.expectedGrade, got, reason, problem: problems.join("; ") });
});

const report = {
  status: "mechanical-only",
  statisticalValidation: "blocked until >= 30 trades with populated telemetry",
  source: "fixtures",
  checked: fixtures.length,
  conformant,
  violations,
};
console.log(JSON.stringify(report, null, 2));
process.exit(violations.length > 0 ? 1 : 0);
