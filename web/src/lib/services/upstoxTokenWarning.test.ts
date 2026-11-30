import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { anyMarketOpen, upstoxTokenWarning } from "./upstoxTokenWarning.ts";

describe("upstox token warning", () => {
  it("warns for missing, expired, invalid or unknown tokens during market hours", () => {
    for (const s of ["MISSING", "EXPIRED", "INVALID", "UNKNOWN", "VERIFICATION_FAILED"]) {
      assert.match(upstoxTokenWarning(s, true) ?? "", /market hours/, s);
    }
  });

  it("stays silent for a usable token, or outside market hours", () => {
    assert.equal(upstoxTokenWarning("CONFIGURED_UNVERIFIED", true), null);
    assert.equal(upstoxTokenWarning("VERIFIED_CONNECTED", true), null);
    assert.equal(upstoxTokenWarning("MISSING", false), null);
  });

  it("treats 10:00 IST on a weekday as market open", () => {
    // 2099-01-05 is a Monday; 04:30Z = 10:00 IST.
    assert.equal(anyMarketOpen(new Date("2099-01-05T04:30:00.000Z")), true);
    // 02:00 IST is outside NSE and MCX sessions.
    assert.equal(anyMarketOpen(new Date("2099-01-04T20:30:00.000Z")), false);
  });
});
