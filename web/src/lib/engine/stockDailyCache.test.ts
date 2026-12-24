import { it } from "node:test";
import assert from "node:assert/strict";
import { loadInstrumentDailyCandles } from "./stockOpportunityEngine.ts";
import { clearUpstoxCache } from "../services/cache.ts";

const now = new Date("2026-12-24T06:00:00Z");
const bar = { candles: [["2026-12-23T00:00:00+05:30", 100, 101, 99, 100, 1000, 0]] };

it("a second scan of 200 stocks downloads nothing again", async () => {
  clearUpstoxCache();
  let calls = 0;
  const fetcher = async () => { calls++; return bar; };
  const scan = async () => { for (let i = 0; i < 200; i++) await loadInstrumentDailyCandles(`TEST_CACHE|${i}`, "t", now, fetcher); };
  await scan();
  const first = calls;
  assert.ok(first >= 200);
  await scan();
  assert.equal(calls, first);
});
