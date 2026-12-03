import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { hasRequiredLiveQuality } from "./liveOpportunityCollector.ts";

describe("hasRequiredLiveQuality", () => {
  it("passes an index when only the soft sources (news, breadth) are UNAVAILABLE", () => {
    assert.equal(hasRequiredLiveQuality({ market: "LIVE", optionChain: "LIVE", technical: "LIVE", news: "UNAVAILABLE", breadth: "UNAVAILABLE" }), true);
  });

  it("still rejects an index whose hard feed is not LIVE", () => {
    assert.equal(hasRequiredLiveQuality({ market: "LIVE", optionChain: "STALE", technical: "LIVE", news: "LIVE", breadth: "LIVE" }), false);
    assert.equal(hasRequiredLiveQuality({ market: "LIVE", optionChain: "LIVE", technical: "UNAVAILABLE", news: "LIVE", breadth: "LIVE" }), false);
  });

  it("does not let a soft source MOCK or STALE pass", () => {
    assert.equal(hasRequiredLiveQuality({ market: "LIVE", optionChain: "LIVE", technical: "LIVE", news: "MOCK", breadth: "LIVE" }), false);
    assert.equal(hasRequiredLiveQuality({ market: "LIVE", optionChain: "LIVE", technical: "LIVE", news: "LIVE", breadth: "STALE" }), false);
  });

  it("rejects an empty quality map", () => {
    assert.equal(hasRequiredLiveQuality({}), false);
  });
});
