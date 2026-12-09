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

// A balanced RANGE chain: equal OI at support 25000 and resistance 25500, so the iron condor wings exist and carry credit.
// Wing width is ceil(ATR 150 / step 50) x 50 = 150, so the long wings sit at 25650 and 24850.
const rangeSnapshot = (ivPercentile: number): Snapshot => {
  const b = bearishSnapshotWithSpread();
  const tpl = b.chain[0];
  const quote = (q: typeof tpl.call, ltp: number, oi: number) => ({ ...q, ltp, bid: ltp * 0.99, ask: ltp * 1.01, oi, chgOi: null });
  const chain = [];
  for (let k = 24700; k <= 25800; k += 50) {
    const callLtp = Math.max(2, 60 - (k - 25500) / 10);
    const putLtp = Math.max(2, 60 - (25000 - k) / 10);
    chain.push({
      ...tpl,
      strike: k,
      call: quote(tpl.call, callLtp, k === 25500 ? 500_000 : 50_000),
      put: quote(tpl.put, putLtp, k === 25000 ? 500_000 : 50_000),
    });
  }
  return {
    ...b,
    chain,
    ivPercentile,
    prevClose: 25260,
    spot: 25260,
    breadth: { ...b.breadth, advances: 25, declines: 25, advanceDeclineRatio: 1, advancePercent: 50, declinePercent: 50, breadthPercent: 0, signal: 0, classification: "NEUTRAL" },
    news: { score: 0, bullishPct: 33, neutralPct: 34, bearishPct: 33, eventRisk: null },
    indicators: { ...b.indicators!, ema9: 25200, ema21: 25050, ema50: 25100, ema200: 25500, rsi: 50, macdHist: 0, pdh: 25450, pdl: 25100, orHigh: 25300, orLow: 25200 },
  } as Snapshot;
};

describe("strategy RANGE and high-IV paths", () => {
  it("builds an iron condor in a RANGE regime at IV percentile 65 (credit spread, not a naked buy)", () => {
    const a = analyze(rangeSnapshot(65), NOW);
    assert.ok(a.candidates.some((c) => c.strategy === "Iron Condor"), a.candidates.map((c) => c.strategy).join(", ") || a.blockers.join(" | "));
    assert.ok(a.candidates.every((c) => !/^Long (Call|Put)$/.test(c.strategy)), "no single-leg long at IVP 65");
  });

  it("at IV percentile 90 (HIGH VOLATILITY) builds no naked long option and no debit spread", () => {
    const a = analyze(rangeSnapshot(90), NOW);
    assert.equal(a.candidates.length, 0, a.candidates.map((c) => c.strategy).join(", "));
    assert.equal(a.plan, null);
    assert.ok(a.blockers.some((b) => b.includes("debit strategies skipped")), a.blockers.join(" | "));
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
