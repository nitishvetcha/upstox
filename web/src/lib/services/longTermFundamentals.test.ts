import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { clearFundamentalsCache, FUNDAMENTALS_TTL_MS, getFundamentals, num, parseActions, parseBalance, parseCashFlow, parseHoldings, parseIncome, parseKeyRatios, PARTIAL_TTL_MS, type FetchFn } from "./longTermFundamentals.ts";

describe("fundamentals parsers", () => {
  it("parses key ratios, stripping % suffixes", () => {
    const r = parseKeyRatios({ status: "success", data: [{ name: "P/E", company_value: "20.15", sector_value: "12.46" }, { name: "ROE", company_value: "8.94%", sector_value: "16.46%" }] });
    assert.deepEqual(r, { "P/E": { company: 20.15, sector: 12.46 }, ROE: { company: 8.94, sector: 16.46 } });
  });

  it("parses income statement growth, with change absent on the oldest period", () => {
    const r = parseIncome({ status: "success", data: { income_statement: [
      { category: "revenue", history: [{ value: 1086181, period: "Mar 2026", change: "+10.53%" }, { value: 889569, period: "Mar 2023" }] },
      { category: "net_profit", history: [{ value: 80787, period: "Mar 2025", change: "-2.1%" }] },
    ] } });
    assert.equal(r!.revenue![0]!.change, 10.53);
    assert.equal(r!.revenue![1]!.change, null);
    assert.equal(r!.netProfit![0]!.change, -2.1);
  });

  it("derives liabilities as a share of assets", () => {
    assert.deepEqual(parseBalance({ data: { history: [{ period: "Mar 2025", total_asset: 1950121, total_liability: 940495 }] } }), [{ period: "Mar 2025", ratio: 0.4823 }]);
  });

  it("parses operating cash flow, holdings and corporate actions", () => {
    assert.equal(parseCashFlow({ data: { cash_flow: [{ category: "operating", history: [{ value: 178703, period: "Mar 2025", change: "+12.54%" }] }] } })![0]!.value, 178703);
    assert.deepEqual(parseHoldings({ data: [{ category: "promoters", history: [{ period: "Mar 2026", value: 50 }] }] }), { promoters: [{ period: "Mar 2026", value: 50 }] });
    assert.deepEqual(parseActions({ data: [{ name: "Dividend", expiry_date: "14 Aug 2025", amount: 5.5, ratio: null }] }), [{ name: "Dividend", expiryDate: "14 Aug 2025", amount: 5.5, ratio: null }]);
  });

  it("returns null for malformed bodies instead of throwing", () => {
    assert.equal(parseKeyRatios({ status: "error" }), null);
    assert.equal(parseIncome("nope"), null);
    assert.equal(num("n/a"), null);
  });
});

describe("fundamentals cache (24h per ISIN)", () => {
  // The network gate refuses Upstox calls unless the provider is "upstox"; enable it only for these tests.
  let savedProvider: string | undefined;
  before(() => { savedProvider = process.env.MARKET_DATA_PROVIDER; process.env.MARKET_DATA_PROVIDER = "upstox"; });
  after(() => { if (savedProvider === undefined) delete process.env.MARKET_DATA_PROVIDER; else process.env.MARKET_DATA_PROVIDER = savedProvider; });

  const body = (x: unknown) => new Response(JSON.stringify(x), { status: 200, headers: { "content-type": "application/json" } });
  // One valid body per endpoint, as Upstox serves them (an empty payload would count as partial).
  const validBody = (url: string): unknown => {
    if (url.includes("key-ratios")) return { status: "success", data: [{ name: "P/E", company_value: "20", sector_value: "25" }] };
    if (url.includes("income-statement")) return { status: "success", data: { income_statement: [{ category: "revenue", history: [{ value: 1, period: "Mar 2026" }] }] } };
    if (url.includes("balance-sheet")) return { status: "success", data: { history: [{ period: "Mar 2026", total_asset: 10, total_liability: 5 }] } };
    if (url.includes("cash-flow")) return { status: "success", data: { cash_flow: [{ category: "operating", history: [{ value: 1, period: "Mar 2026" }] }] } };
    if (url.includes("share-holdings")) return { status: "success", data: [{ category: "promoters", history: [{ period: "Mar 2026", value: 50 }] }] };
    return { status: "success", data: [{ name: "Dividend", expiry_date: "14 Aug 2025" }] };
  };
  const okFetch = (calls: { n: number }): FetchFn => async (url) => {
    calls.n++;
    return body(validBody(url));
  };
  const t0 = new Date("2026-12-01T05:00:00Z");

  it("serves a complete bundle from cache for 24 hours without a second upstream call", async () => {
    clearFundamentalsCache();
    const calls = { n: 0 };
    await getFundamentals("INE_A", "tok", okFetch(calls), t0);
    const first = calls.n;
    assert.equal(first, 6, "six endpoints fetched once");
    await getFundamentals("INE_A", "tok", okFetch(calls), new Date(t0.getTime() + FUNDAMENTALS_TTL_MS - 1000));
    assert.equal(calls.n, first);
    await getFundamentals("INE_A", "tok", okFetch(calls), new Date(t0.getTime() + FUNDAMENTALS_TTL_MS + 1000));
    assert.equal(calls.n, first + 6);
  });

  it("does not hold a partial result for a day: it is retried after an hour", async () => {
    clearFundamentalsCache();
    const calls = { n: 0 };
    const failing: FetchFn = async (url) => {
      calls.n++;
      return url.includes("cash-flow") ? new Response("boom", { status: 500 }) : body(validBody(url));
    };
    const first = await getFundamentals("INE_B", "tok", failing, t0);
    assert.deepEqual(first.errors, ["cash-flow: /v2/fundamentals/INE_B/cash-flow HTTP 500"]);
    await getFundamentals("INE_B", "tok", failing, new Date(t0.getTime() + PARTIAL_TTL_MS - 1000));
    assert.equal(calls.n, 6);
    await getFundamentals("INE_B", "tok", failing, new Date(t0.getTime() + PARTIAL_TTL_MS + 1000));
    assert.equal(calls.n, 12);
  });
});
