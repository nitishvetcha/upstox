// Live daily context: the prior 3 sessions' high and low, ATR(14), fetched once per index per IST day and cached in memory.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Candle, UnderlyingId } from "../types.ts";
import { dailyContextFromDays } from "./bars.ts";
import { cachedDailyContext, refreshDailyContext } from "./dailyContext.ts";
import { lastDailyContextRows } from "./scanStatus.ts";
import { getUnderlyingInstrument } from "../services/instrumentRegistry.ts";

const NOW = new Date("2026-12-08T10:00:00+05:30");

// Twenty completed sessions (highs 101..120, lows 99..118, closes 100..119) plus today's partial bar, which must be ignored.
const DAYS: Candle[] = Array.from({ length: 20 }, (_, k) => ({
  timestamp: `2026-11-${String(10 + k).padStart(2, "0")}T00:00:00+05:30`, open: 100 + k, high: 101 + k, low: 99 + k, close: 100 + k, volume: null,
}));
const TODAY_BAR: Candle = { timestamp: "2026-12-08T00:00:00+05:30", open: 200, high: 500, low: 1, close: 210, volume: null };

describe("dailyContextFromDays", () => {
  it("needs 15 sessions, then gives the prior 3 sessions' high and low and a 14-session ATR", () => {
    const days = DAYS.map((c) => ({ high: c.high, low: c.low, close: c.close }));
    assert.equal(dailyContextFromDays(days.slice(0, 14)), null, "14 sessions are too few for the ATR");
    const ctx = dailyContextFromDays(days)!;
    assert.equal(ctx.priorHigh, 120, "the highest high of the last 3 sessions (120)");
    assert.equal(ctx.priorLow, 116, "the lowest low of the last 3 sessions (116)");
    assert.equal(ctx.atr14, 2, "each day's true range is 2 points");
  });
});

describe("refreshDailyContext", () => {
  it("fetches once per index per IST day, drops today's partial bar, and serves the cache after", async () => {
    let calls = 0;
    const source = { getDailyCandles: async () => { calls++; return [...DAYS, TODAY_BAR]; } };
    const first = await refreshDailyContext(source, "nifty" as UnderlyingId, "NSE_INDEX|Nifty 50", NOW);
    assert.equal(first?.priorHigh, 120, "today's bar (high 500) is not a prior session");
    assert.equal(cachedDailyContext("nifty" as UnderlyingId, NOW)?.atr14, 2);
    await refreshDailyContext(source, "nifty" as UnderlyingId, "NSE_INDEX|Nifty 50", new Date("2026-12-08T11:30:00+05:30"));
    assert.equal(calls, 1, "a second cycle the same day does not fetch again");
  });

  it("gives no context when the feed fails, and does not retry for 15 minutes", async () => {
    let calls = 0;
    const source = { getDailyCandles: async () => { calls++; throw new Error("upstox down"); } };
    const index = "sensex" as UnderlyingId;
    assert.equal(await refreshDailyContext(source, index, "BSE_INDEX|SENSEX", NOW), null);
    assert.equal(cachedDailyContext(index, NOW), null, "the failed day is not served as context");
    await refreshDailyContext(source, index, "BSE_INDEX|SENSEX", new Date(NOW.getTime() + 5 * 60_000));
    assert.equal(calls, 1, "no retry inside 15 minutes");
    await refreshDailyContext(source, index, "BSE_INDEX|SENSEX", new Date(NOW.getTime() + 16 * 60_000));
    assert.equal(calls, 2, "retries once the 15 minutes have passed");
  });

  it("gives no context from a provider without daily history", async () => {
    const ctx = await refreshDailyContext({}, "midcpnifty" as UnderlyingId, "NSE_INDEX|NIFTY MID SELECT", NOW);
    assert.equal(ctx, null);
  });
});

// Each test below uses its own IST date: the cache is per index per day, so reusing a day would hit earlier entries.
describe("refreshDailyContext across the five live indices", () => {
  const INDEXES = ["nifty", "banknifty", "finnifty", "midcpnifty", "sensex"] as const;
  const KEYS = ["NSE_INDEX|Nifty 50", "NSE_INDEX|Nifty Bank", "NSE_INDEX|Nifty Fin Service", "NSE_INDEX|NIFTY MID SELECT", "BSE_INDEX|SENSEX"];

  it("resolves each index's instrument key, asks for 40 days ending today, and parses the bars", async () => {
    const requested: Array<{ key: string; from: string; to: string }> = [];
    const source = { getDailyCandles: async (key: string, from: string, to: string) => { requested.push({ key, from, to }); return [...DAYS]; } };
    const day = new Date("2026-12-09T10:00:00+05:30");
    for (const index of INDEXES) {
      const key = getUnderlyingInstrument(index)?.underlyingKey ?? "";
      const ctx = await refreshDailyContext(source, index as UnderlyingId, key, day);
      assert.equal(ctx?.priorHigh, 120, `${index} parses the prior 3 sessions`);
      assert.equal(cachedDailyContext(index as UnderlyingId, day)?.atr14, 2, `${index} is served from cache`);
    }
    assert.deepEqual(requested.map((r) => r.key), KEYS);
    for (const r of requested) assert.deepEqual([r.from, r.to], ["2026-10-30", "2026-12-09"], "40 calendar days back to today");
    assert.equal(lastDailyContextRows().filter((r) => r.state === "LOADED").length, 5);
  });

  it("treats an empty response as a failed attempt: no context, status EMPTY, retry after 15 minutes", async () => {
    let calls = 0;
    const source = { getDailyCandles: async () => { calls++; return []; } };
    const day = new Date("2026-12-10T10:00:00+05:30");
    const index = "finnifty" as UnderlyingId;
    assert.equal(await refreshDailyContext(source, index, "NSE_INDEX|Nifty Fin Service", day), null);
    assert.equal(cachedDailyContext(index, day), null);
    assert.equal(lastDailyContextRows().find((r) => r.index === "FINNIFTY")?.state, "EMPTY");
    await refreshDailyContext(source, index, "NSE_INDEX|Nifty Fin Service", new Date(day.getTime() + 5 * 60_000));
    assert.equal(calls, 1, "no retry inside 15 minutes");
    await refreshDailyContext(source, index, "NSE_INDEX|Nifty Fin Service", new Date(day.getTime() + 16 * 60_000));
    assert.equal(calls, 2, "retries after 15 minutes");
  });

  it("drops malformed bars and loads from the valid ones", async () => {
    const bad: Candle[] = [
      { timestamp: "2026-11-05T00:00:00+05:30", open: 1, high: Number.NaN, low: 1, close: 1, volume: null },
      { timestamp: "", open: 1, high: 2, low: 1, close: 1, volume: null },
    ];
    const source = { getDailyCandles: async () => [...bad, ...DAYS] };
    const day = new Date("2026-12-11T10:00:00+05:30");
    const ctx = await refreshDailyContext(source, "nifty" as UnderlyingId, "NSE_INDEX|Nifty 50", day);
    assert.equal(ctx?.priorHigh, 120);
    assert.equal(lastDailyContextRows().find((r) => r.index === "NIFTY")?.bars, 20, "only the 20 valid completed sessions count");
  });
});
