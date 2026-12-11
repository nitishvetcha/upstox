import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { depthQuoteGate, MAX_FUTURE_SKEW_MS } from "./depthQuote.ts";

const NOW = Date.parse("2026-12-11T06:00:00Z");

describe("depth quote gate (WebSocket book, feed currentTs)", () => {
  it("passes a two-sided book with a feed stamp, aged from that stamp", () => {
    const g = depthQuoteGate({ bid: 100, ask: 102, depthFeedTs: NOW - 1500 }, NOW);
    assert.deepEqual(g, { ok: true, quoteAgeMs: 1500, spreadPct: 1.98, freshnessFlag: null });
  });

  it("rejects a book with no feed timestamp, never aging it from another clock", () => {
    assert.deepEqual(depthQuoteGate({ bid: 100, ask: 102, depthFeedTs: null }, NOW), { ok: false, reason: "MISSING_QUOTE_TS" });
  });

  it("rejects when there is no book, no subscription, or a one-sided or crossed book", () => {
    assert.deepEqual(depthQuoteGate(null, NOW), { ok: false, reason: "NO_DEPTH_QUOTE" });
    assert.deepEqual(depthQuoteGate({ bid: null, ask: 102, depthFeedTs: NOW }, NOW), { ok: false, reason: "NO_DEPTH_QUOTE" });
    assert.deepEqual(depthQuoteGate({ bid: 102, ask: 100, depthFeedTs: NOW }, NOW), { ok: false, reason: "NO_DEPTH_QUOTE" });
    assert.deepEqual(depthQuoteGate({ bid: 0, ask: 2, depthFeedTs: NOW }, NOW), { ok: false, reason: "NO_DEPTH_QUOTE" });
  });

  it("rejects a feed stamp from the future beyond the clock-skew allowance", () => {
    assert.deepEqual(depthQuoteGate({ bid: 100, ask: 102, depthFeedTs: NOW + MAX_FUTURE_SKEW_MS + 1 }, NOW), { ok: false, reason: "FUTURE_QUOTE_TS" });
    const small = depthQuoteGate({ bid: 100, ask: 102, depthFeedTs: NOW + 500 }, NOW);
    assert.equal(small.ok, true);
    if (small.ok) assert.equal(small.quoteAgeMs, 0);
  });

  it("refuses a book older than 30 seconds as STALE_QUOTE, and never ages it into a pass", () => {
    assert.deepEqual(depthQuoteGate({ bid: 100, ask: 102, depthFeedTs: NOW - 30_000 }, NOW), { ok: true, quoteAgeMs: 30_000, spreadPct: 1.98, freshnessFlag: "LOW_FRESHNESS" });
    assert.deepEqual(depthQuoteGate({ bid: 100, ask: 102, depthFeedTs: NOW - 30_001 }, NOW), { ok: false, reason: "STALE_QUOTE" });
    assert.deepEqual(depthQuoteGate({ bid: 100, ask: 102, depthFeedTs: NOW - 45_000 }, NOW), { ok: false, reason: "STALE_QUOTE" });
  });

  it("flags a book older than 5 seconds as LOW_FRESHNESS, and leaves a fresh book unflagged", () => {
    const low = depthQuoteGate({ bid: 100, ask: 102, depthFeedTs: NOW - 5_001 }, NOW);
    assert.equal(low.ok && low.freshnessFlag, "LOW_FRESHNESS");
    const fresh = depthQuoteGate({ bid: 100, ask: 102, depthFeedTs: NOW - 5_000 }, NOW);
    assert.equal(fresh.ok && fresh.freshnessFlag, null);
  });
});
