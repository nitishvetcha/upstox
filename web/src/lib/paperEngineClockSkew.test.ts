// Clock-skew watch: refusals on future-stamped books stay fail-closed, and the third within 120 s is logged.
import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { PaperTradingEngine, type DepthSource } from "./paperEngine.ts";
import { mockSnapshotTradeInputs as mockSnapshot } from "./testFixtures/mockSnapshotTradeInputs.ts";
import { liveDepthFor } from "./testFixtures/liveDepth.ts";
import { analyze } from "./engine/strategy.ts";

const M = new Date("2026-10-05T07:00:00Z"); // 12:30 IST
const CAP = 500_000;

function liveTradeAnalysis() {
  const a = analyze(mockSnapshot("nifty", M), M, { accountCapital: CAP });
  a.snapshot.sources.market = { ...a.snapshot.sources.market, source: "LIVE" };
  a.snapshot.sources.optionChain = { ...a.snapshot.sources.optionChain, source: "LIVE" };
  a.status = "TRADE";
  return a;
}

// A book stamped at whatever stampMs holds when the engine reads it; the test moves stampMs between attempts.
function stampedAt(state: { stampMs: number }, a: ReturnType<typeof liveTradeAnalysis>): DepthSource {
  const fresh = liveDepthFor(a, state.stampMs);
  return { subscribe: fresh.subscribe, get: (key) => ({ ...(fresh.get(key) ?? { bid: null, ask: null, depthFeedTs: null }), depthFeedTs: state.stampMs }) };
}

describe("clock-skew watch", () => {
  it("logs CLOCK_SKEW_SUSPECTED on the third consecutive future-stamped refusal, not before", () => {
    const warn = mock.method(console, "warn", () => {});
    try {
      const a = liveTradeAnalysis();
      const state = { stampMs: M.getTime() + 60_000 }; // the feed is a minute ahead of the decision time
      const engine = new PaperTradingEngine({ accountCapital: CAP }, { allowMock: false, depthSource: stampedAt(state, a) });
      for (let i = 0; i < 2; i++) {
        const r = engine.processRecommendation(a, M);
        assert.match(r.reason, /FUTURE_QUOTE_TS$/, "fail-closed on every attempt");
      }
      assert.equal(warn.mock.callCount(), 0, "two refusals are not yet a pattern");
      const third = engine.processRecommendation(a, M);
      assert.match(third.reason, /FUTURE_QUOTE_TS$/);
      assert.equal(warn.mock.callCount(), 1);
      const line = String(warn.mock.calls[0]!.arguments[0]);
      assert.match(line, /CLOCK_SKEW_SUSPECTED/);
      assert.match(line, /"serverClock"/);
      assert.match(line, new RegExp(`"lastFeedTs":"${new Date(M.getTime() + 60_000).toISOString().replace(/\./g, "\\.")}"`));
    } finally {
      warn.mock.restore();
    }
  });

  it("resets the count on any entry that passes the depth gate", () => {
    const warn = mock.method(console, "warn", () => {});
    try {
      const a = liveTradeAnalysis();
      const state = { stampMs: M.getTime() + 60_000 };
      const engine = new PaperTradingEngine({ accountCapital: CAP }, { allowMock: false, depthSource: stampedAt(state, a) });
      engine.processRecommendation(a, M);
      engine.processRecommendation(a, M);
      state.stampMs = M.getTime(); // the feed clock comes back in line
      assert.equal(engine.processRecommendation(a, M).created, true, "a fresh book opens");
      state.stampMs = M.getTime() + 60_000;
      engine.processRecommendation(a, M);
      engine.processRecommendation(a, M);
      assert.equal(warn.mock.callCount(), 0, "the count restarted after the good entry");
    } finally {
      warn.mock.restore();
    }
  });
});
