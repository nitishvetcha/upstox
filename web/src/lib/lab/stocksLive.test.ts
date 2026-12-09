import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Candle } from "../types.ts";
import type { PaperTrade } from "../paperTypes.ts";
import type { PaperOpportunity } from "../services/paperOpportunityStore.ts";
import { FETCH_CONCURRENCY, niftySpotSideOf, runLabStocksCycle, type LabStocksDeps, type LabStocksLedger } from "./stocksLive.ts";
import { LAB_STOCK_LIVE, LAB_STOCK_UNIVERSE } from "./stockUniverse.ts";
import { breakoutBars, istStamp, PRIOR_SESSION } from "./testFixtures/stockBreakout.ts";
import { STOCK_MAX_OPEN } from "./stocks.ts";

const NOW = new Date(Date.parse(istStamp(10 * 60 + 22))); // the 10:15 breakout bar closes at 10:20
const UNIVERSE = [{ symbol: "TESTCO", instrumentKey: "NSE_EQ|TEST" }];

function fakeLedger(opts: { open?: number; created?: boolean } = {}) {
  const calls: unknown[] = [];
  const openTrades = Array.from({ length: opts.open ?? 0 }, (_, i) => ({
    id: `t${i}`, strategy: "Lab Stocks Intraday", status: "OPEN", symbol: `OLD${i}`, index: `OLD${i}`,
    legs: [{ instrumentKey: `NSE_EQ|OLD${i}` }],
  })) as unknown as PaperTrade[];
  const ledger: LabStocksLedger = {
    trades: () => openTrades,
    openLabStockTrade: (input) => {
      calls.push(input);
      const created = opts.created ?? true;
      return { created, trade: created ? ({ id: "trade-1" } as unknown as PaperTrade) : null, reason: created ? "PAPER_TRADE_OPENED" : "NOPE" };
    },
    evaluateOpenLabStockTrades: () => [],
  };
  return { ledger, calls };
}

type Overrides = Partial<LabStocksDeps>;
function deps(overrides: Overrides & { ledger: LabStocksLedger }) {
  const saved: PaperOpportunity[] = [];
  const bars = breakoutBars();
  const base: LabStocksDeps & { saved: PaperOpportunity[] } = {
    now: NOW,
    universe: UNIVERSE,
    bars: async () => bars,
    priorSession: async () => PRIOR_SESSION,
    niftyBars: async () => bars,
    makeOpportunity: (setup, symbol) => ({ id: `opp-${symbol}`, symbol, grade: setup.grade } as unknown as PaperOpportunity),
    saveOpportunity: (opp) => saved.push(opp),
    saved,
    ...overrides,
  } as LabStocksDeps & { saved: PaperOpportunity[] };
  return base;
}

const rateLimited = () => Object.assign(new Error("Rate limited after retry"), { status: 429, code: "UPSTOX_RATE_LIMITED" });

describe("runLabStocksCycle: entries", () => {
  it("opens an A+ setup and saves its record with the trade attached", async () => {
    const { ledger, calls } = fakeLedger();
    const d = deps({ ledger });
    const result = await runLabStocksCycle(d);
    assert.deepEqual(result.opened, ["TESTCO"]);
    assert.equal(calls.length, 1);
    assert.equal(d.saved.length, 1);
    assert.equal((d.saved[0] as unknown as { openedPaperTradeId: string }).openedPaperTradeId, "trade-1");
  });

  it("never opens a sixth position: at the cap it returns before scanning", async () => {
    const { ledger, calls } = fakeLedger({ open: STOCK_MAX_OPEN });
    const result = await runLabStocksCycle(deps({ ledger }));
    assert.deepEqual(result.opened, []);
    assert.equal(calls.length, 0);
  });

  it("saves no opportunity when the ledger refuses the trade", async () => {
    const { ledger } = fakeLedger({ created: false });
    const d = deps({ ledger });
    const result = await runLabStocksCycle(d);
    assert.deepEqual(result.opened, []);
    assert.equal(d.saved.length, 0, "an opportunity is never left OPEN without its position");
  });

  it("takes no entry on a stale bar (more than six minutes after its close)", async () => {
    const { ledger, calls } = fakeLedger();
    await runLabStocksCycle(deps({ ledger, now: new Date(Date.parse(istStamp(10 * 60 + 40))) }));
    assert.equal(calls.length, 0);
  });

  it("NIFTY with no volume falls back to its spot trend: the same long setup opens as on the VWAP path", async () => {
    const withVwap = await runLabStocksCycle(deps({ ledger: fakeLedger().ledger, niftyBars: async () => niftyTrend(1, 1000) }));
    const { ledger } = fakeLedger();
    const result = await runLabStocksCycle(deps({ ledger, niftyBars: async () => niftyTrend(1, null) }));
    assert.ok(withVwap.opened.length > 0, "the VWAP path opens the long setup");
    assert.deepEqual(result.opened, withVwap.opened, "the spot fallback reaches the same LONG side");
  });
});

// NIFTY bars that rise or fall steadily from the open, so the spot side and the 15m trend are unambiguous.
function niftyTrend(direction: 1 | -1, volume: number | null, count = 40): Candle[] {
  return Array.from({ length: count }, (_, k) => {
    const o = 100 + direction * 0.1 * k;
    const c = o + direction * 0.1;
    return { timestamp: istStamp(9 * 60 + 15 + 5 * k), open: o, high: Math.max(o, c) + 0.05, low: Math.min(o, c) - 0.05, close: c, volume };
  });
}

describe("niftySpotSideOf", () => {
  it("reads the spot side of the session open, confirmed by the 15m EMA 20", () => {
    assert.equal(niftySpotSideOf(niftyTrend(1, null)), "LONG");
    assert.equal(niftySpotSideOf(niftyTrend(-1, null)), "SHORT");
    assert.equal(niftySpotSideOf([]), null);
  });
});

describe("runLabStocksCycle: Upstox load", () => {
  it("scans only the 14-name live list by default, never the wider 50-name universe", () => {
    assert.ok(LAB_STOCK_LIVE.length <= 15, `live list ${LAB_STOCK_LIVE.length}`);
    assert.ok(LAB_STOCK_LIVE.length < LAB_STOCK_UNIVERSE.length);
    const liveKeys = new Set(LAB_STOCK_LIVE.map((u) => u.instrumentKey));
    assert.ok(LAB_STOCK_LIVE.every((u) => LAB_STOCK_UNIVERSE.some((x) => x.instrumentKey === u.instrumentKey)));
    assert.equal(liveKeys.size, LAB_STOCK_LIVE.length);
  });

  it("requests at most one candle series per live name, with at most FETCH_CONCURRENCY in flight", async () => {
    const { ledger } = fakeLedger();
    let inFlight = 0, maxInFlight = 0;
    const requested: string[] = [];
    const bars = async (key: string) => {
      requested.push(key);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 2));
      inFlight--;
      return breakoutBars();
    };
    await runLabStocksCycle(deps({ ledger, universe: undefined, bars }));
    assert.equal(new Set(requested).size, requested.length, "no duplicate requests in a cycle");
    assert.ok(requested.length <= LAB_STOCK_LIVE.length, `${requested.length} requests`);
    assert.ok(maxInFlight <= FETCH_CONCURRENCY, `max in flight ${maxInFlight}`);
    assert.equal(FETCH_CONCURRENCY, 3);
  });

  it("stops the stock lane on the first 429: nothing further is requested and no entry is taken", async () => {
    const { ledger, calls } = fakeLedger();
    const requested: string[] = [];
    const bars = async (key: string) => {
      requested.push(key);
      throw rateLimited();
    };
    const result = await runLabStocksCycle(deps({ ledger, universe: LAB_STOCK_LIVE.slice(0, 9), bars }));
    assert.equal(result.rateLimited, true);
    assert.ok(requested.length <= FETCH_CONCURRENCY, `${requested.length} requests after a 429`);
    assert.deepEqual(result.opened, []);
    assert.equal(calls.length, 0);
  });

  it("a 429 on the prior-session seed stops the lane too, instead of scanning unseeded", async () => {
    const { ledger, calls } = fakeLedger();
    const result = await runLabStocksCycle(deps({ ledger, priorSession: async () => { throw rateLimited(); } }));
    assert.equal(result.rateLimited, true);
    assert.equal(calls.length, 0);
  });

  it("a non-rate-limit error on one name does not stop the others", async () => {
    const { ledger } = fakeLedger();
    const bars = async (key: string) => {
      if (key === "NSE_EQ|BAD") throw new Error("bad instrument");
      return breakoutBars();
    };
    const universe = [{ symbol: "BAD", instrumentKey: "NSE_EQ|BAD" }, { symbol: "TESTCO", instrumentKey: "NSE_EQ|TEST" }];
    const result = await runLabStocksCycle(deps({ ledger, universe, bars }));
    assert.equal(result.rateLimited, false);
    assert.deepEqual(result.opened, ["TESTCO"]);
    assert.ok(result.errors.some((e) => e.startsWith("BAD")));
  });
});
