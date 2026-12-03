import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { opportunityStatusForTrade } from "./paperOpportunitySync.ts";

describe("opportunityStatusForTrade", () => {
  it("keeps a 45-minute theta exit as TIME_EXIT_45M", () => {
    assert.equal(opportunityStatusForTrade({ status: "CLOSED", exitReason: "TIME_EXIT_45M" }), "TIME_EXIT_45M");
  });

  it("maps an end-of-day square-off to EOD_EXIT", () => {
    assert.equal(opportunityStatusForTrade({ status: "CLOSED", exitReason: "EOD_SQUARE_OFF" }), "EOD_EXIT");
    assert.equal(opportunityStatusForTrade({ status: "CLOSED", exitReason: "CANCELLED" }), "EOD_EXIT");
  });

  it("keeps target, stop and expiry mappings", () => {
    assert.equal(opportunityStatusForTrade({ status: "TARGET_HIT", exitReason: "TARGET" }), "TARGET1_HIT");
    assert.equal(opportunityStatusForTrade({ status: "STOPPED_OUT", exitReason: "STOP_LOSS" }), "STOP_HIT");
    assert.equal(opportunityStatusForTrade({ status: "EXPIRED", exitReason: "EXPIRY" }), "EXPIRED");
  });

  it("returns undefined for an open trade", () => {
    assert.equal(opportunityStatusForTrade({ status: "OPEN", exitReason: null }), undefined);
  });
});

describe("opportunityStatusForTrade manual close", () => {
  it("keeps an operator's manual close as MANUAL_CLOSE, not EOD_EXIT", () => {
    assert.equal(opportunityStatusForTrade({ status: "CLOSED", exitReason: "MANUAL_CLOSE" }), "MANUAL_CLOSE");
  });
});
