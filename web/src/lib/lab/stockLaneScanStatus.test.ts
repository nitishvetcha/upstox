// The Stocks Intraday lane records every cycle: what it scanned and which gate rejected each stock, or why it did not scan.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runLabStocksCycle, type LabStocksDeps } from "./stocksLive.ts";
import { lastStockLaneScan } from "./scanStatus.ts";
import { stockLaneStatusText } from "./present.ts";

const ledger = {
  trades: () => [],
  openLabStockTrade: () => ({ created: false, trade: null, reason: "" }),
  evaluateOpenLabStockTrades: () => [],
};
const base = (overrides: Partial<LabStocksDeps>): LabStocksDeps => ({
  now: new Date("2026-11-04T04:30:00Z"),
  universe: [],
  bars: async () => [],
  priorSession: async () => ({ closes: [] } as never),
  niftyBars: async () => [],
  ledger: ledger as never,
  makeOpportunity: () => { throw new Error("not used"); },
  saveOpportunity: () => {},
  ...overrides,
});

describe("stocks lane scan status", () => {
  it("records a completed cycle with its gate counts and scanned count", async () => {
    await runLabStocksCycle(base({}));
    const s = lastStockLaneScan();
    assert.ok(s);
    assert.equal(s.blocked, null);
    assert.equal(s.scanned, 0);
    assert.equal(s.candidates, 0);
    assert.equal(s.gates?.volume, undefined, "gate keys follow stocks.ts");
    assert.ok(s.gates && "rvol" in s.gates && "nifty" in s.gates);
  });

  it("records why the cycle did not scan when NIFTY bars are unavailable", async () => {
    await runLabStocksCycle(base({ niftyBars: async () => { throw new Error("feed down"); } }));
    const s = lastStockLaneScan();
    assert.equal(s?.gates, null);
    assert.match(s?.blocked ?? "", /NIFTY bars unavailable/);
    assert.match(stockLaneStatusText(s), /did not run: NIFTY bars unavailable/);
  });

  it("formats the rejections of a scan, and says none when nothing was rejected", () => {
    const text = stockLaneStatusText({ at: "2026-11-04T04:30:00.000Z", scanned: 74, candidates: 0, gates: { rvol: 12, score: 3, trend: 0 }, blocked: null });
    assert.equal(text, "Stocks Intraday scan 10:00 IST: 74 stocks · 0 candidates · rejects: RVOL 12 · Score 3");
    const quiet = stockLaneStatusText({ at: "2026-11-04T04:30:00.000Z", scanned: 5, candidates: 0, gates: { rvol: 0 }, blocked: null });
    assert.match(quiet, /rejects: none$/);
  });
});
