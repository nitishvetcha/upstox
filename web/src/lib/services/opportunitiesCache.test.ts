import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { getOpportunitiesSWR } from "./opportunitiesCache.ts";
import type { StockOpportunityResult } from "../engine/stockOpportunityEngine.ts";

type Gl = { __warmOpportunities?: unknown; __refreshingOpportunities?: unknown; __lastForcedRefreshStamp?: number; __lastForcedRunAt?: number };
const g = globalThis as unknown as Gl;

// Every snapshot is refused, so the test exercises cache, scan and error wiring without market data.
const noSnapshot = async () => { throw new Error("no snapshot in test"); };

function stockResult(kind: "intraday" | "swing", tag: string): StockOpportunityResult {
  return {
    timestamp: new Date().toISOString(), engineVersion: "t", kind, source: "UPSTOX", freshness: tag,
    universe: "NIFTY_50", stocksScanned: 0, stocksAvailable: 0, stocksRejected: 0, niftyChange: null, topOpportunities: [],
  } as unknown as StockOpportunityResult;
}

beforeEach(() => {
  delete g.__warmOpportunities;
  delete g.__refreshingOpportunities;
  delete g.__lastForcedRefreshStamp;
  delete g.__lastForcedRunAt;
});

// Lets a test run a second forced scan without waiting out the 5 s cooldown.
const clearCooldown = () => { delete g.__lastForcedRunAt; };

describe("getOpportunitiesSWR", () => {
  it("serves the cache within the fresh window without scanning again", async () => {
    let scans = 0;
    const scanStocks = async (kind: "intraday" | "swing") => { scans++; return stockResult(kind, "LIVE"); };
    await getOpportunitiesSWR({ scanStocks: scanStocks as never, getSnapshot: noSnapshot as never, refreshStamp: undefined });
    const before = scans;
    await getOpportunitiesSWR({ scanStocks: scanStocks as never, getSnapshot: noSnapshot as never });
    assert.equal(scans, before, "second call inside 20s must be served from cache");
  });

  it("a new refresh stamp bypasses the fresh window once, and a repeated stamp does not", async () => {
    let scans = 0;
    const scanStocks = async (kind: "intraday" | "swing") => { scans++; return stockResult(kind, "LIVE"); };
    const deps = { scanStocks: scanStocks as never, getSnapshot: noSnapshot as never };
    await getOpportunitiesSWR(deps);
    const afterPrime = scans;
    const stamp = Date.now() + 1000;
    await getOpportunitiesSWR({ ...deps, refreshStamp: stamp });
    assert.equal(scans, afterPrime + 2, "manual refresh runs both stock scans again");
    await getOpportunitiesSWR({ ...deps, refreshStamp: stamp });
    assert.equal(scans, afterPrime + 2, "auto-refresh carrying the same stamp stays on the cache");
  });

  it("uses the injected scanStocks dependency", async () => {
    let used = false;
    const scanStocks = async (kind: "intraday" | "swing") => { used = true; return stockResult(kind, "LIVE"); };
    await getOpportunitiesSWR({ scanStocks: scanStocks as never, getSnapshot: noSnapshot as never, refreshStamp: Date.now() + 5000 });
    assert.equal(used, true);
  });

  it("surfaces a failed stock scan and keeps the last good result visible", async () => {
    const goodIntraday = stockResult("intraday", "LIVE");
    const scanStocks = async (kind: "intraday" | "swing") => {
      if (kind === "intraday") return goodIntraday;
      return stockResult("swing", "LIVE");
    };
    await getOpportunitiesSWR({ scanStocks: scanStocks as never, getSnapshot: noSnapshot as never, refreshStamp: Date.now() + 1000 });

    const failing = async (kind: "intraday" | "swing") => {
      if (kind === "intraday") throw new Error("upstream timeout");
      return stockResult("swing", "LIVE");
    };
    clearCooldown();
    const payload = await getOpportunitiesSWR({ scanStocks: failing as never, getSnapshot: noSnapshot as never, refreshStamp: Date.now() + 2000 });
    assert.deepEqual(payload.scanErrors, ["Intraday stock scan failed: upstream timeout"]);
    assert.equal(payload.intradayResult, goodIntraday, "the last good intraday result stays visible");
    assert.equal(payload.swingResult.freshness, "LIVE", "the healthy swing scan is still used");
  });

  it("reports a failed scan with no previous result as unavailable rather than warming", async () => {
    const failing = async () => { throw new Error("boom"); };
    const payload = await getOpportunitiesSWR({ scanStocks: failing as never, getSnapshot: noSnapshot as never, refreshStamp: Date.now() + 3000 });
    assert.equal(payload.intradayResult.freshness, "UNAVAILABLE");
    assert.match(payload.intradayResult.noOpportunityReason ?? "", /Intraday scan failed: boom/);
    assert.equal(payload.scanErrors.length, 2);
  });

  it("cooldown: a second forced stamp inside 5 s is served from cache, and that stamp is consumed", async () => {
    let scans = 0;
    const scanStocks = async (kind: "intraday" | "swing") => { scans++; return stockResult(kind, "LIVE"); };
    const deps = { scanStocks: scanStocks as never, getSnapshot: noSnapshot as never };
    await getOpportunitiesSWR({ ...deps, refreshStamp: Date.now() + 1000 });
    const afterFirst = scans;
    await getOpportunitiesSWR({ ...deps, refreshStamp: Date.now() + 2000 });
    assert.equal(scans, afterFirst, "rapid second stamp must not trigger another upstream scan");
    // Once the cooldown has passed, a newer stamp is honoured again.
    clearCooldown();
    await getOpportunitiesSWR({ ...deps, refreshStamp: Date.now() + 3000 });
    assert.equal(scans, afterFirst + 2);
  });

  it("a slow scan never falls back to yesterday's result: the page gets a refreshing payload", async () => {
    const day = 24 * 3600_000;
    g.__warmOpportunities = { data: { indexOptions: [{ underlying: "NIFTY" }], scanErrors: [], now: new Date(Date.now() - day) }, updatedAt: Date.now() - day };
    const slow = () => new Promise((resolve) => setTimeout(() => resolve(stockResult("intraday", "LIVE")), 1_800));
    const payload = await getOpportunitiesSWR({ scanStocks: slow as never, getSnapshot: noSnapshot as never });
    assert.equal(payload.warming, true);
    assert.deepEqual(payload.indexOptions, []);
  });
});
