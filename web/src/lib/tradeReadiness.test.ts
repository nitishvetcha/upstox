import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { tradeReadiness, type ReadinessInput } from "./tradeReadiness.ts";

const GOOD: ReadinessInput = {
  marketOpen: true, tokenVerified: true, streamStreaming: true, dailyLossCapHit: false,
  entryBlock: null, lastScanAt: "2026-12-15T04:15:00.000Z", worstQuoteAgeSeconds: 12,
};

describe("tradeReadiness", () => {
  it("is GO when every check passes", () => {
    assert.deepEqual(tradeReadiness(GOOD).go, true);
    assert.equal(tradeReadiness(GOOD).reason, null);
  });

  it("reports the single first failing reason, in precedence order", () => {
    assert.equal(tradeReadiness({ ...GOOD, marketOpen: false, tokenVerified: false }).reason, "MARKET_CLOSED");
    assert.equal(tradeReadiness({ ...GOOD, tokenVerified: false, streamStreaming: false }).reason, "TOKEN_UNVERIFIED");
    assert.equal(tradeReadiness({ ...GOOD, streamStreaming: false }).reason, "STREAM_DOWN");
    assert.equal(tradeReadiness({ ...GOOD, dailyLossCapHit: true }).reason, "DAILY_LOSS_CAP_HIT");
  });

  it("maps the exec-v1 entry window to its reason", () => {
    assert.equal(tradeReadiness({ ...GOOD, entryBlock: "OUTSIDE_SCAN_WINDOW" }).reason, "OUTSIDE_SCAN_WINDOW");
    assert.equal(tradeReadiness({ ...GOOD, entryBlock: "PAST_LAST_ENTRY" }).reason, "PAST_LAST_ENTRY");
  });

  it("is NO-GO when no scan has run today", () => {
    assert.equal(tradeReadiness({ ...GOOD, lastScanAt: null }).reason, "NO_SCAN_YET");
  });

  it("is NO-GO for a quote older than 30 seconds, and for no live quote at all", () => {
    assert.equal(tradeReadiness({ ...GOOD, worstQuoteAgeSeconds: 31 }).reason, "STALE_QUOTES");
    assert.equal(tradeReadiness({ ...GOOD, worstQuoteAgeSeconds: 30 }).go, true);
    assert.equal(tradeReadiness({ ...GOOD, worstQuoteAgeSeconds: null }).reason, "STALE_QUOTES");
  });
});
