import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isWorkingLabSetup } from "./present.ts";
import type { PaperOpportunity } from "../services/paperOpportunityStore.ts";

const TODAY = "2026-12-08";
const base = {
  status: "OPEN",
  openedPaperTradeId: "trade-1",
  createdAt: "2026-12-08T04:00:00.000Z", // 09:30 IST, 8 Dec
} as unknown as PaperOpportunity;

describe("isWorkingLabSetup (the /opportunities filter)", () => {
  it("keeps today's OPEN setup with a linked open paper trade", () => {
    assert.equal(isWorkingLabSetup(base, TODAY), true);
  });

  it("hides a watch setup that never linked a trade", () => {
    assert.equal(isWorkingLabSetup({ ...base, openedPaperTradeId: null }, TODAY), false);
  });

  it("hides a setup whose trade has closed and a prior-day setup", () => {
    assert.equal(isWorkingLabSetup({ ...base, status: "STOP_HIT" }, TODAY), false);
    assert.equal(isWorkingLabSetup({ ...base, createdAt: "2026-12-07T10:00:00.000Z" }, TODAY), false);
  });
});
