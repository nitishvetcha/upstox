import assert from "node:assert/strict";
import { test } from "node:test";
import { PAPER_TRADE_STATUSES } from "../paperTypes.ts";
import { TRADE_STATUS_SYNC } from "./paperOpportunitySync.ts";

test("every paper trade status has an explicit opportunity mapping", () => {
  for (const status of PAPER_TRADE_STATUSES) {
    assert.ok(status in TRADE_STATUS_SYNC, `${status} has no opportunity mapping`);
  }
  assert.equal(Object.keys(TRADE_STATUS_SYNC).length, PAPER_TRADE_STATUSES.length);
});

test("settled, unverified, cancelled and pending trades map to the intended opportunity state", () => {
  assert.deepEqual(TRADE_STATUS_SYNC.SETTLED_VERIFIED, { to: "EXPIRED" });
  assert.deepEqual(TRADE_STATUS_SYNC.SETTLEMENT_UNVERIFIED, { to: "EOD_UNPRICED" });
  assert.deepEqual(TRADE_STATUS_SYNC.CANCELLED, { to: "INVALIDATED" });
  assert.deepEqual(TRADE_STATUS_SYNC.REJECTED, { to: "INVALIDATED" });
  assert.equal(TRADE_STATUS_SYNC.PENDING, "WAIT");
});
