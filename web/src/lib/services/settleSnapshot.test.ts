import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { settleSnapshot } from "./settleSnapshot.ts";

describe("settleSnapshot", () => {
  it("returns the value when the load succeeds", async () => {
    assert.equal(await settleSnapshot(async () => "nifty-snap"), "nifty-snap");
  });

  it("returns null when one NSE quote fails, so the other sections survive", async () => {
    assert.equal(await settleSnapshot(async () => { throw new Error("quote down"); }), null);
  });
});
