// The ₹5,000 daily breaker must count the operator's real-money losses, not just the paper book.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { dailyRisk } from "./guardState.ts";
import { actionVerdict } from "../recommendations/actionVerdict.ts";
import type { PaperTrade } from "../paperTypes.ts";

const NOW = new Date("2026-12-11T06:30:00.000Z"); // 12:00 IST

describe("dailyRisk with manual real-money losses", () => {
  it("leaves the full ₹5,000 headroom when both books are flat", () => {
    const r = dailyRisk([], NOW, 0);
    assert.equal(r?.lockedOut, false);
    assert.equal(r?.headroomRs, 5000);
  });

  it("subtracts a manual loss from the headroom", () => {
    assert.equal(dailyRisk([], NOW, -3200)?.headroomRs, 1800);
  });

  it("trips the lockout when manual losses alone reach ₹5,000", () => {
    const r = dailyRisk([], NOW, -5000);
    assert.equal(r?.lockedOut, true, "a real-money loss must lock the day out");
    assert.equal(r?.headroomRs, 0);
  });

  it("does not trip one rupee short of the limit", () => {
    assert.equal(dailyRisk([], NOW, -4999)?.lockedOut, false);
  });

  it("a manual win restores headroom", () => {
    assert.equal(dailyRisk([], NOW, 1500)?.headroomRs, 6500);
  });

  it("defaults to the paper book alone when no manual figure is given", () => {
    assert.equal(dailyRisk([], NOW)?.headroomRs, 5000);
  });

  it("ignores a non-finite manual figure rather than poisoning the breaker", () => {
    assert.equal(dailyRisk([], NOW, Number.NaN)?.headroomRs, 5000);
  });

  it("adds a manual loss on top of a paper loss", () => {
    const paper: PaperTrade[] = [{
      status: "CLOSED", exitTimestamp: "2026-12-11T05:00:00.000Z", realizedPnL: -2000, riskAmount: 2000,
    } as unknown as PaperTrade];
    assert.equal(dailyRisk(paper, NOW, -3000)?.lockedOut, true, "₹2,000 paper + ₹3,000 real reaches the limit");
  });
});

describe("the verdict follows the breaker", () => {
  const input = {
    lane: "EXEC_V1" as const, underlying: "NIFTY", conviction: "A+", fill: "Prime" as const,
    ltp: 100, maxEntry: 120,
  };

  it("flips to BLOCKED once a real-money loss has tripped the lockout", () => {
    const lockedOut = dailyRisk([], NOW, -5000)?.lockedOut ?? null;
    const v = actionVerdict({ ...input, lockedOut });
    assert.equal(v.state, "BLOCKED");
    assert.equal(v.headline, "🔴 DO NOT BUY · BLOCKED");
    assert.equal(v.buy, false);
    assert.equal(v.sendTelegram, false);
  });

  it("is not BLOCKED by the breaker while headroom remains", () => {
    const lockedOut = dailyRisk([], NOW, -1000)?.lockedOut ?? null;
    assert.notEqual(actionVerdict({ ...input, lockedOut }).state, "BLOCKED");
  });
});
