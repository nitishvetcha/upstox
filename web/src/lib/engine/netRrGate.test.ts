import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MIN_ACTIONABLE_NET_RR, applyNetRrGate } from "./opportunityEngine.ts";

// Both net risk/reward gates (single leg and spread) call applyNetRrGate, so these cases cover both.
describe("net risk/reward gate (Grade C watch-only below 1.5x)", () => {
  it("downgrades an A candidate with net risk/reward 1.4 to C and names the threshold", () => {
    const gate = applyNetRrGate("A", 1.4);
    assert.equal(gate.grade, "C");
    assert.match(gate.reason ?? "", /1\.4x, below 1\.5x: watch-only/);
  });

  it("downgrades a NaN net risk/reward to C: a broken number is never actionable", () => {
    const gate = applyNetRrGate("A+", Number.NaN);
    assert.equal(gate.grade, "C");
    assert.match(gate.reason ?? "", /unavailable: watch-only/);
  });

  it("downgrades a missing net risk/reward to C", () => {
    const gate = applyNetRrGate("B", null);
    assert.equal(gate.grade, "C");
    assert.match(gate.reason ?? "", /unavailable: watch-only/);
  });

  it("keeps 1.5x and above at their grade with no reason", () => {
    assert.equal(MIN_ACTIONABLE_NET_RR, 1.5);
    assert.deepEqual(applyNetRrGate("A", 1.5), { grade: "A", reason: null });
    assert.deepEqual(applyNetRrGate("B", 1.6), { grade: "B", reason: null });
  });

  it("never revives a REJECT, whatever the net risk/reward", () => {
    assert.deepEqual(applyNetRrGate("REJECT", 2), { grade: "REJECT", reason: null });
    assert.deepEqual(applyNetRrGate("REJECT", 1.4), { grade: "REJECT", reason: null });
    assert.deepEqual(applyNetRrGate("REJECT", Number.NaN), { grade: "REJECT", reason: null });
  });
});
