import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { fetchOptionLtps, withLiveLtp } from "./liveOptionLtp.ts";
import type { OptionsOpportunityResult } from "../engine/opportunityEngine.ts";

const ORIGINAL_PROVIDER = process.env.MARKET_DATA_PROVIDER;

function jsonFetch(body: unknown, status = 200): typeof fetch {
  return (async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })) as typeof fetch;
}

describe("fetchOptionLtps", () => {
  it("reads last price, best bid/ask and last trade time keyed by instrument token, from an uncached request", async () => {
    process.env.MARKET_DATA_PROVIDER = "upstox";
    try {
      const body = { status: "success", data: { "MCX_FO:CRUDEOIL26DEC5800CE": {
        instrument_token: "MCX_FO|42001", last_price: 118.5, last_trade_time: "1765354800000",
        depth: { buy: [{ price: 118.2 }], sell: [{ price: 0 }, { price: 118.8 }] },
      } } };
      let init: RequestInit | undefined;
      const r = await fetchOptionLtps("tok", ["MCX_FO|42001"], (async (_u: unknown, i?: RequestInit) => { init = i; return jsonFetch(body)(""); }) as typeof fetch);
      assert.equal(r.error, null);
      assert.deepEqual(r.quotes.get("MCX_FO|42001"), { ltp: 118.5, bid: 118.2, ask: 118.8, lastTradeTime: new Date(1765354800000).toISOString() });
      assert.equal(init?.cache, "no-store");
    } finally {
      process.env.MARKET_DATA_PROVIDER = ORIGINAL_PROVIDER ?? "";
    }
  });

  it("returns an error instead of throwing on an HTTP failure", async () => {
    process.env.MARKET_DATA_PROVIDER = "upstox";
    try {
      const r = await fetchOptionLtps("tok", ["NSE_FO|42001"], jsonFetch({}, 500));
      assert.equal(r.quotes.size, 0);
      assert.match(r.error ?? "", /HTTP 500/);
    } finally {
      process.env.MARKET_DATA_PROVIDER = ORIGINAL_PROVIDER ?? "";
    }
  });

  it("makes no request and reports the block when the provider is not upstox", async () => {
    const previous = process.env.MARKET_DATA_PROVIDER;
    process.env.MARKET_DATA_PROVIDER = "mock";
    let called = false;
    try {
      const r = await fetchOptionLtps("tok", ["NSE_FO|42001"], (async () => { called = true; return new Response("{}"); }) as typeof fetch);
      assert.equal(called, false);
      assert.match(r.error ?? "", /Live quote unavailable/);
    } finally {
      process.env.MARKET_DATA_PROVIDER = previous ?? "";
    }
  });
});

describe("withLiveLtp", () => {
  it("sets the live quote on matching candidates without mutating the cached input", () => {
    const candidate = { instrumentKey: "NSE_FO|42001", ltp: 100 } as unknown as OptionsOpportunityResult["topOpportunities"][number];
    const other = { instrumentKey: "NSE_FO|99999", ltp: 50 } as unknown as OptionsOpportunityResult["topOpportunities"][number];
    const input = { topOpportunities: [candidate, other] } as unknown as OptionsOpportunityResult;
    const out = withLiveLtp(input, new Map([["NSE_FO|42001", { ltp: 118.5, bid: 118, ask: 119, lastTradeTime: null }]]), "2026-12-03T09:20:00.000Z");
    assert.equal(out.topOpportunities[0]!.liveLtp, 118.5);
    assert.equal(out.topOpportunities[0]!.liveBid, 118);
    assert.equal(out.topOpportunities[0]!.liveAsk, 119);
    assert.equal(out.topOpportunities[0]!.liveLtpAt, "2026-12-03T09:20:00.000Z");
    assert.equal(out.topOpportunities[1]!.liveLtp, undefined);
    assert.equal(input.topOpportunities[0]!.liveLtp, undefined);
    assert.equal(out.topOpportunities[0]!.ltp, 100);
  });
});
