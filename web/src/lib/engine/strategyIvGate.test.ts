import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { bearishSnapshotWithSpread } from "../services/phase3A4MultiLegIntegrity.test.ts";
import { analyze } from "./strategy.ts";
import type { Snapshot } from "../types.ts";

const NOW = new Date("2026-11-20T10:30:00+05:30");
const withIv = (ivPercentile: number | null): Snapshot => ({ ...bearishSnapshotWithSpread(), ivPercentile });

describe("strategy IV gate", () => {
  it("fails closed when IV percentile is missing: no strategy is built, missing_iv_data is recorded", () => {
    const a = analyze(withIv(null), NOW);
    assert.equal(a.status, "NO TRADE");
    assert.equal(a.plan, null);
    assert.equal(a.candidates.length, 0, "nothing is built on a silent default IV");
    assert.ok(a.blockers.some((b) => b.includes("missing_iv_data")), a.blockers.join(" | "));
  });

  it("skips debit structures when IV percentile is above 75, and says so", () => {
    const a = analyze(withIv(85), NOW);
    assert.ok(a.candidates.every((c) => !/Long (Call|Put)|Spread/.test(c.strategy)), a.candidates.map((c) => c.strategy).join(", "));
    assert.ok(a.blockers.some((b) => b.includes("debit strategies skipped")), a.blockers.join(" | "));
  });

  it("never builds a single-leg long option above IV percentile 55, and says so", () => {
    const a = analyze(withIv(60), NOW);
    assert.ok(a.candidates.every((c) => !/^Long (Call|Put)$/.test(c.strategy)), a.candidates.map((c) => c.strategy).join(", "));
    assert.ok(a.blockers.some((b) => b.includes("single-leg long options skipped")), a.blockers.join(" | "));
  });

  it("does not build any debit structure with IV percentile at 75 or below being a skip reason", () => {
    const a = analyze(withIv(50), NOW);
    assert.ok(!a.blockers.some((b) => b.includes("debit strategies skipped")));
  });
});

describe("strategy leg spread gate", () => {
  // Spread on the mid: (ask - bid) / ((bid + ask) / 2). A quote 0.8 to 1.2 of LTP is a 40% spread on any basis.
  const withQuotes = (f: (ltp: number) => { bid: number; ask: number }): Snapshot => {
    const s = withIv(50);
    const apply = (q: Snapshot["chain"][number]["call"]) => (q.ltp ? { ...q, ...f(q.ltp) } : q);
    return { ...s, chain: s.chain.map((r) => ({ ...r, call: apply(r.call), put: apply(r.put) })) };
  };

  it("rejects a leg whose bid-ask is wider than 5% of mid", () => {
    const a = analyze(withQuotes((ltp) => ({ bid: ltp * 0.8, ask: ltp * 1.2 })), NOW);
    assert.equal(a.plan, null);
    assert.ok(a.blockers.some((b) => b.includes("Bid-ask spread too wide")), a.blockers.join(" | "));
  });

  it("treats a zero bid as no two-sided quote", () => {
    const a = analyze(withQuotes((ltp) => ({ bid: 0, ask: ltp })), NOW);
    assert.equal(a.plan, null);
    assert.ok(a.blockers.some((b) => b.includes("No two-sided quote")), a.blockers.join(" | "));
  });
});
