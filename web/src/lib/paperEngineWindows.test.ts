// exec-v1.2 exits (15:10 square-off, 14:30 expiry-day force exit) and the engine's entry-window gate.
// Each trade keeps the filter version it opened under: v1.1 trades keep the 15:15 square-off and no expiry force exit.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PaperTradingEngine, intradayTimeExit } from "./paperEngine.ts";
import { mockSnapshotTradeInputs as mockSnapshot } from "./testFixtures/mockSnapshotTradeInputs.ts";
import { liveDepthFor } from "./testFixtures/liveDepth.ts";
import { analyze } from "./engine/strategy.ts";
import { COLLECTOR_FILTER_VERSION, EXEC_V1_2_FILTER_VERSION } from "./services/executionFilters.ts";

const DAY = "2026-12-14";
const ist = (hhmm: string, day = DAY) => new Date(`${day}T${hhmm}:00+05:30`);

// An exec-v1 trade entered at 14:00 or 14:50: close enough to the cutoffs that the 45-minute theta exit cannot fire first.
const trade = (entry: string, filterVersion: string, expiry = "2026-12-24") => ({
  index: "nifty", entryTimestamp: ist(entry).toISOString(), strategyProfile: null, expiry, filterVersion,
});

describe("exec-v1.2 exits", () => {
  it("squares off the exec lane at 15:10, one minute later than the 15:09 hold", () => {
    assert.equal(intradayTimeExit(trade("14:50", EXEC_V1_2_FILTER_VERSION), ist("15:09")), null);
    assert.equal(intradayTimeExit(trade("14:50", EXEC_V1_2_FILTER_VERSION), ist("15:10")), "EOD_SQUARE_OFF");
  });

  it("keeps the 15:15 square-off for a trade opened under exec-v1.1", () => {
    assert.equal(intradayTimeExit(trade("14:50", COLLECTOR_FILTER_VERSION), ist("15:10")), null);
    assert.equal(intradayTimeExit(trade("14:50", COLLECTOR_FILTER_VERSION), ist("15:15")), "EOD_SQUARE_OFF");
  });

  it("force-exits an exec-v1.2 position at 14:30 IST on its expiry day", () => {
    const expiringToday = "2026-12-14";
    assert.equal(intradayTimeExit(trade("14:00", EXEC_V1_2_FILTER_VERSION, expiringToday), ist("14:29")), null);
    assert.equal(intradayTimeExit(trade("14:00", EXEC_V1_2_FILTER_VERSION, expiringToday), ist("14:30")), "EXPIRY_SQUAREOFF");
  });

  it("does not force-exit on expiry day for a trade opened under exec-v1.1, and does not force-exit off expiry day", () => {
    assert.equal(intradayTimeExit(trade("14:00", COLLECTOR_FILTER_VERSION, "2026-12-14"), ist("14:30")), null);
    assert.equal(intradayTimeExit(trade("14:00", EXEC_V1_2_FILTER_VERSION, "2026-12-24"), ist("14:30")), null);
  });
});

describe("engine entry window, exec-v1.2", () => {
  // 2026-10-05 is a Monday; the mock chain is live-labelled and the engine works in IST from the timestamps below.
  const M = new Date("2026-10-05T07:00:00Z"); // 12:30 IST
  const CAP = 500_000;
  const liveTradeAnalysis = (t: Date = M) => {
    const a = analyze(mockSnapshot("nifty", t), t, { accountCapital: CAP });
    a.snapshot.sources.market = { ...a.snapshot.sources.market, source: "LIVE" };
    a.snapshot.sources.optionChain = { ...a.snapshot.sources.optionChain, source: "LIVE" };
    a.status = "TRADE";
    return a;
  };

  it("refuses a new exec entry at 14:20 IST with PAST_LAST_ENTRY, and names the lane", () => {
    const at = new Date("2026-10-05T08:50:00Z"); // 14:20 IST
    const a = liveTradeAnalysis(at);
    const engine = new PaperTradingEngine({ accountCapital: CAP }, { allowMock: false, depthSource: liveDepthFor(a, at.getTime()), filterVersion: EXEC_V1_2_FILTER_VERSION });
    const r = engine.processRecommendation(a, at);
    assert.equal(r.created, false);
    assert.match(r.reason, /^PAST_LAST_ENTRY: exec-v1 /);
  });

  it("opens the same signal at 12:30 IST under exec-v1.2, and stamps the trade with that filter version", () => {
    const a = liveTradeAnalysis();
    const engine = new PaperTradingEngine({ accountCapital: CAP }, { allowMock: false, depthSource: liveDepthFor(a, M.getTime()), filterVersion: EXEC_V1_2_FILTER_VERSION });
    const r = engine.processRecommendation(a, M);
    assert.equal(r.created, true, r.reason);
    assert.equal(r.trade!.filterVersion, EXEC_V1_2_FILTER_VERSION);
  });

  it("opens the 14:20 signal under exec-v1.1, which has no entry window", () => {
    const at = new Date("2026-10-05T08:50:00Z");
    const a = liveTradeAnalysis(at);
    const engine = new PaperTradingEngine({ accountCapital: CAP }, { allowMock: false, depthSource: liveDepthFor(a, at.getTime()), filterVersion: COLLECTOR_FILTER_VERSION });
    const r = engine.processRecommendation(a, at);
    assert.equal(r.created, true, r.reason);
    assert.equal(r.trade!.filterVersion, COLLECTOR_FILTER_VERSION);
  });
});
