import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { MAX_TRACKED_QUOTES, quoteManager } from "./streamingQuoteManager.ts";

const key = (name: string) => `NSE_FO|DEPTH-TEST-${name}-${Math.random().toString(36).slice(2)}`;

describe("quote manager: depth feed timestamp", () => {
  it("stamps a book with the feed time of the tick that carried it", () => {
    const k = key("stamp");
    const q = quoteManager.ingestTick({ instrumentKey: k, ltp: 100, bid: 99, ask: 101, feedTs: 1_700_000_000_000 });
    assert.equal(q.depthFeedTs, 1_700_000_000_000);
  });

  it("keeps the old book and its old stamp when a later tick has no book (LTP only)", () => {
    const k = key("carry");
    quoteManager.ingestTick({ instrumentKey: k, ltp: 100, bid: 99, ask: 101, feedTs: 1_000 });
    const q = quoteManager.ingestTick({ instrumentKey: k, ltp: 100.5, feedTs: 2_000 });
    assert.equal(q.bid, 99, "the book is carried");
    assert.equal(q.depthFeedTs, 1_000, "the carried book keeps its own, older stamp");
  });

  it("refreshes the stamp only when a new book arrives", () => {
    const k = key("refresh");
    quoteManager.ingestTick({ instrumentKey: k, ltp: 100, bid: 99, ask: 101, feedTs: 1_000 });
    const q = quoteManager.ingestTick({ instrumentKey: k, ltp: 100, bid: 99.5, ask: 101, feedTs: 3_000 });
    assert.equal(q.depthFeedTs, 3_000);
  });

  it("leaves the stamp null when the book's frame had no currentTs, and never fills it from elsewhere", () => {
    const k = key("nots");
    const q = quoteManager.ingestTick({ instrumentKey: k, ltp: 100, bid: 99, ask: 101 });
    assert.equal(q.depthFeedTs, null);
    const later = quoteManager.ingestTick({ instrumentKey: k, ltp: 100, bid: 99, ask: 101, feedTs: null });
    assert.equal(later.depthFeedTs, null);
  });

  it("tracks enough keys for a full option chain (cap raised from 500)", () => {
    assert.equal(MAX_TRACKED_QUOTES, 2000);
  });
});
