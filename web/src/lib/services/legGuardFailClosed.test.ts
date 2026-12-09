// Fail-closed options path: the hero, /opportunities and the options APIs all go through evaluateVerifiedOptions,
// and the engine no longer treats an unverified LIVE chain as verified.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { evaluateOptionsOpportunity } from "../engine/opportunityEngine.ts";
import { evaluateVerifiedOptions, verifiedOptionItems, checkPlanLegs } from "./optionLegGuard.ts";
import { mockSnapshotTradeInputs, withVerifiedChain } from "../testFixtures/mockSnapshotTradeInputs.ts";

const NOW = new Date("2026-10-30T10:30:00+05:30");

describe("fail-closed options path", () => {
  it("an unverified chain yields no candidate through the verified evaluator", () => {
    const unverified = mockSnapshotTradeInputs("nifty", NOW);
    assert.equal(unverified.optionPriceVerification, undefined, "fixture must start unverified");
    const res = evaluateVerifiedOptions(unverified, "NIFTY", NOW);
    assert.equal(res.topOpportunities.length, 0, "every leg fails closed without price verification");
  });

  it("a verified chain keeps candidates whose legs all pass the guard", () => {
    const verified = withVerifiedChain(mockSnapshotTradeInputs("nifty", NOW), NOW);
    const raw = evaluateOptionsOpportunity(verified, "NIFTY", NOW);
    const kept = evaluateVerifiedOptions(verified, "NIFTY", NOW);
    assert.ok(kept.topOpportunities.length > 0, "verified fixture still yields candidates");
    assert.ok(kept.topOpportunities.length <= raw.topOpportunities.length);
    for (const c of kept.topOpportunities) {
      const legs = c.legs?.length
        ? c.legs.map((l) => ({ side: l.side, type: l.type, strike: l.strike }))
        : [{ side: "BUY" as const, type: c.optionType, strike: c.strike }];
      assert.equal(checkPlanLegs(verified, legs).blockers.length, 0, `${c.strike}${c.optionType} must pass the leg guard`);
    }
  });

  it("verifiedOptionItems drops a single leg that is not verified and keeps the rest", () => {
    const verified = withVerifiedChain(mockSnapshotTradeInputs("nifty", NOW), NOW);
    const atm = verified.chain.reduce((best, r) => (Math.abs(r.strike - verified.spot) < Math.abs(best.strike - verified.spot) ? r : best));
    const items = [
      { strike: atm.strike, optionType: "CE" as const },
      { strike: 99999, optionType: "CE" as const }, // not in the chain at all
    ];
    const kept = verifiedOptionItems(verified, items);
    assert.ok(kept.some((i) => i.strike === atm.strike), "verified in-window leg is kept");
    assert.ok(!kept.some((i) => i.strike === 99999), "a leg outside the chain is dropped");
  });

  it("a chain labelled LIVE without price verification cannot grade actionable", () => {
    const labelled = mockSnapshotTradeInputs("nifty", NOW);
    const live = {
      ...labelled,
      sources: { ...labelled.sources, optionChain: { source: "LIVE" as const, provider: "UPSTOX" as const, fetchedAt: NOW.toISOString(), lastTradeTime: NOW.toISOString() } },
    };
    const res = evaluateOptionsOpportunity(live, "NIFTY", NOW);
    for (const c of res.topOpportunities) {
      assert.ok(c.grade === "REJECT" || c.grade === "C", `${c.strike}${c.optionType} must not be actionable without verification (got ${c.grade})`);
    }
  });
});
