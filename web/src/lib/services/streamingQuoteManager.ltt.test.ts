// A tick without an exchange time must not look fresh: ltt is stored as 0, and the average latency does not count it.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { quoteManager } from "./streamingQuoteManager.ts";

const key = (name: string) => `NSE_FO|LTT-TEST-${name}-${Math.random().toString(36).slice(2)}`;

describe("quote manager: exchange time is never invented", () => {
  it("stores ltt 0 and zero latency for a tick with no exchange time, rather than the wall clock", () => {
    const q = quoteManager.ingestTick({ instrumentKey: key("none"), ltp: 100 });
    assert.equal(q.ltt, 0);
    assert.equal(q.latencyMs, 0);
  });

  it("keeps a real exchange time as given", () => {
    const at = Date.now() - 2_000;
    const q = quoteManager.ingestTick({ instrumentKey: key("real"), ltp: 100, ltt: at });
    assert.equal(q.ltt, at);
    assert.ok(q.latencyMs >= 2_000);
  });
});
