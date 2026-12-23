import { it } from "node:test";
import assert from "node:assert/strict";
import { firstPerContractDay, type PaperOpportunity } from "./paperOpportunityStore.ts";

const o = (id: string, createdAt: string, over = {}) =>
  ({ id, createdAt, underlying: "FINNIFTY", symbol: null, strike: 28100, optionType: "PE", expiry: "2026-12-29", ...over }) as PaperOpportunity;

it("keeps the first signal per contract, lane and IST day, whatever the input order", () => {
  const list = [
    o("late", "2026-12-23T06:00:00.000Z"), o("first", "2026-12-23T05:00:00.000Z"),
    o("other-strike", "2026-12-23T05:00:00.000Z", { strike: 28200 }),
    o("other-lane", "2026-12-23T05:00:00.000Z", { strategyProfile: "lab-options-runner" }),
    o("next-ist-day", "2026-12-23T19:00:00.000Z"),
  ];
  assert.deepEqual(firstPerContractDay(list).map((x) => x.id).sort(), ["first", "next-ist-day", "other-lane", "other-strike"]);
  assert.equal(list.length, 5);
});
