import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isPickCompleted } from "./savedPickFilter.ts";

// Saved at 16:00 IST (10:30Z) on Tue 24 Nov 2026; the list is re-read at 20:00 and 23:31 IST the same day.
const gold = { instrument: "GOLDM 2026-12-05 CE 150000", instrumentType: "COMMODITY_OPTION", savedAt: "2026-11-24T10:30:00.000Z" };

describe("MCX saved picks stay active until 23:30 IST", () => {
  it("is still active at 20:00 IST on the day it was saved", () => {
    assert.equal(isPickCompleted(gold, new Date("2026-11-24T14:30:00.000Z")), false);
  });

  it("completes at 23:30 IST on the day it was saved", () => {
    assert.equal(isPickCompleted(gold, new Date("2026-11-24T17:59:00.000Z")), false, "23:29 IST");
    assert.equal(isPickCompleted(gold, new Date("2026-11-24T18:00:00.000Z")), true, "23:30 IST");
  });

  it("is completed on a later day", () => {
    assert.equal(isPickCompleted(gold, new Date("2026-11-25T03:00:00.000Z")), true);
  });

  it("does not apply the MCX rule to an NSE pick", () => {
    const nifty = { instrument: "NIFTY 24200 CE", instrumentType: "INDEX_OPTION", savedAt: "2026-11-24T04:30:00.000Z", note: "intraday" };
    assert.equal(isPickCompleted(nifty, new Date("2026-11-24T10:05:00.000Z")), true, "NSE intraday pick completes at 15:30 IST");
  });
});
