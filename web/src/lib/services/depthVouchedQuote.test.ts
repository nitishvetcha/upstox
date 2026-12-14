// The depth-vouch gate: when Upstox omits lastTradeTime, the contract's own two-sided book may stand in for the
// missing print. This is a trust boundary, so every rejection path is asserted, not just the happy one.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  depthVouchedFresh, DEPTH_VOUCH_MAX_FETCH_AGE_MS, DEPTH_VOUCH_MAX_SPREAD_PCT,
} from "./optionPriceVerification.ts";

const NOW = new Date("2026-12-14T05:00:00.000Z"); // 10:30 IST
const fetchedAgo = (ms: number) => new Date(NOW.getTime() - ms).toISOString();

// 100 / 101.5 is a 1.49% spread of mid: inside the 2.5% allowance.
const live = {
  ltp: 100.5, bid: 100, ask: 101.5, lastTradeTime: null as string | null, quoteResponseTime: fetchedAgo(1_000),
};

describe("depthVouchedFresh", () => {
  it("vouches for a live two-sided book with a positive LTP and a recent fetch", () => {
    assert.equal(depthVouchedFresh(live, NOW), true);
  });

  it("does not apply when a real exchange print is present", () => {
    assert.equal(depthVouchedFresh({ ...live, lastTradeTime: NOW.toISOString() }, NOW), false,
      "a contract with a print must be aged from the print, never from the fetch time");
  });

  it("refuses a zero or one-sided book", () => {
    assert.equal(depthVouchedFresh({ ...live, bid: 0 }, NOW), false, "zero bid");
    assert.equal(depthVouchedFresh({ ...live, ask: 0 }, NOW), false, "zero ask");
    assert.equal(depthVouchedFresh({ ...live, bid: null }, NOW), false, "no bid");
    assert.equal(depthVouchedFresh({ ...live, ask: null }, NOW), false, "no ask");
    assert.equal(depthVouchedFresh({ ...live, bid: 102, ask: 101 }, NOW), false, "crossed book");
  });

  it("refuses a non-positive LTP", () => {
    assert.equal(depthVouchedFresh({ ...live, ltp: 0 }, NOW), false);
    assert.equal(depthVouchedFresh({ ...live, ltp: null }, NOW), false);
  });

  it(`refuses a spread wider than ${DEPTH_VOUCH_MAX_SPREAD_PCT}% of mid`, () => {
    // 100 / 110 is 9.5% of mid.
    assert.equal(depthVouchedFresh({ ...live, bid: 100, ask: 110 }, NOW), false);
    // 100 / 103 is 2.96%: just outside. 100 / 102 is 1.98%: just inside.
    assert.equal(depthVouchedFresh({ ...live, bid: 100, ask: 103 }, NOW), false, "just outside must fail closed");
    assert.equal(depthVouchedFresh({ ...live, bid: 100, ask: 102 }, NOW), true, "just inside is allowed");
  });

  it(`refuses a fetch older than ${DEPTH_VOUCH_MAX_FETCH_AGE_MS / 1000}s, or one from the future`, () => {
    assert.equal(depthVouchedFresh({ ...live, quoteResponseTime: fetchedAgo(DEPTH_VOUCH_MAX_FETCH_AGE_MS - 1) }, NOW), true);
    assert.equal(depthVouchedFresh({ ...live, quoteResponseTime: fetchedAgo(DEPTH_VOUCH_MAX_FETCH_AGE_MS + 1) }, NOW), false);
    assert.equal(depthVouchedFresh({ ...live, quoteResponseTime: fetchedAgo(-60_000) }, NOW), false, "a future fetch is a clock fault");
  });

  it("refuses a missing or unparseable fetch timestamp", () => {
    assert.equal(depthVouchedFresh({ ...live, quoteResponseTime: null }, NOW), false);
    assert.equal(depthVouchedFresh({ ...live, quoteResponseTime: "not-a-date" }, NOW), false);
  });
});
