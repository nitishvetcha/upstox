// Boot-burst resilience for the option-contract lookup: one retry on a malformed 200, a readable prefix on the error,
// and the day's contracts pinned in the cache so a burst of other keys cannot evict them.
import { describe, it, beforeEach, afterEach } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { fetchOptionContracts } from "./upstoxMarket.ts";
import { UpstoxError } from "./errors.ts";
import { cached, clearUpstoxCache, MAX_ENTRIES } from "./cache.ts";

const saved = process.env.MARKET_DATA_PROVIDER;
const CONTRACT = { instrument_key: "NSE_FO|CONTRACT_1", underlying_key: "NSE_INDEX|Nifty 50", expiry: "2026-12-30", strike_price: 24500, instrument_type: "CE", lot_size: 65 };
const OK_BODY = JSON.stringify({ status: "success", data: [CONTRACT] });

beforeEach(() => {
  process.env.MARKET_DATA_PROVIDER = "upstox";
  clearUpstoxCache();
});

afterEach(() => {
  if (saved === undefined) delete process.env.MARKET_DATA_PROVIDER;
  else process.env.MARKET_DATA_PROVIDER = saved;
  clearUpstoxCache();
});

function quietLogs(t: TestContext) {
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "warn", () => {});
}

describe("option contract lookup under boot burst", () => {
  it("a malformed 200 is retried once and the second answer is used", async (t) => {
    quietLogs(t);
    let calls = 0;
    t.mock.method(globalThis, "fetch", async () => {
      calls++;
      return new Response(calls === 1 ? '{"status":"partial"}' : OK_BODY, { status: 200 });
    });

    const data = await fetchOptionContracts("tok", "NSE_INDEX|Nifty 50", "nifty");

    assert.equal(calls, 2);
    assert.deepEqual(data, [CONTRACT]);
  });

  it("a malformed response that persists names its prefix in the error", async (t) => {
    quietLogs(t);
    t.mock.method(globalThis, "fetch", async () => new Response('{"status":"partial","detail":"x"}', { status: 200 }));

    await assert.rejects(
      fetchOptionContracts("tok", "NSE_INDEX|Nifty 50", "nifty"),
      (e: unknown) => e instanceof UpstoxError && e.reason === "UPSTOX_BAD_RESPONSE" && e.message.startsWith('malformed response: {"status":"partial"'),
    );
  });
});

describe("cache pinning", () => {
  it("a pinned entry survives a burst of other keys until it expires", async () => {
    let loads = 0;
    const load = async () => { loads++; return "contracts"; };
    await cached("contracts:NIFTY:2026-12-14", 60_000, load, { pinned: true });
    for (let i = 0; i < MAX_ENTRIES * 2; i++) await cached(`candle-${i}`, 60_000, async () => i);

    await cached("contracts:NIFTY:2026-12-14", 60_000, load, { pinned: true });

    assert.equal(loads, 1, "the pinned lookup must not be fetched again");
  });

  it("an unpinned entry is still evicted by the same burst", async () => {
    let loads = 0;
    const load = async () => { loads++; return "quote"; };
    await cached("quote:NIFTY", 60_000, load);
    for (let i = 0; i < MAX_ENTRIES * 2; i++) await cached(`candle-${i}`, 60_000, async () => i);

    await cached("quote:NIFTY", 60_000, load);

    assert.equal(loads, 2);
  });
});
