// "Perfect" needs both A+ conviction and Prime fill. Neither alone qualifies.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { filterCandidates, type GradedCandidate } from "./candidates.ts";

const base = { symbol: "NIFTY", strike: 1, optionType: "CE" as const, lane: "exec-v1.2" as const, entry: 1, stop: 1, t1: 1, entry_spread_pct: 0.5, entry_quote_age_ms: 100, fillReason: "" };
const list: GradedCandidate[] = [
  { ...base, id: "a", grade: "A+", fillGrade: "Prime" },
  { ...base, id: "b", grade: "A+", fillGrade: "Standard" },
  { ...base, id: "c", grade: "A", fillGrade: "Prime" },
  { ...base, id: "d", grade: "A", fillGrade: "Standard" },
];

describe("filterCandidates", () => {
  it("perfect keeps only A+ and Prime", () => {
    assert.deepEqual(filterCandidates(list, { perfect: true }).map((c) => c.id), ["a"]);
  });
  it("fillGrade filters on the fill grade alone", () => {
    assert.deepEqual(filterCandidates(list, { fillGrade: "Prime" }).map((c) => c.id), ["a", "c"]);
  });
  it("no filter returns everything", () => {
    assert.equal(filterCandidates(list, {}).length, 4);
  });
});
