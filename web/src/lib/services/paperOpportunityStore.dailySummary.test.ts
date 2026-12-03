import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildDailySummary, isPricedExit, type PaperOpportunity } from "./paperOpportunityStore.ts";

const DAY = "2026-12-03";

function opp(status: string, realizedR: number | null): PaperOpportunity {
  return {
    id: `${status}-${realizedR}`,
    createdAt: `${DAY}T04:00:00.000Z`,
    status,
    realizedR,
    mfeR: null,
    maeR: null,
  } as unknown as PaperOpportunity;
}

describe("buildDailySummary priced exits", () => {
  it("counts a 45-minute theta exit as a win or a loss by realized R, like EOD_EXIT", () => {
    const summary = buildDailySummary(
      [opp("TIME_EXIT_45M", 1.2), opp("TIME_EXIT_45M", -0.8)],
      DAY,
    );
    assert.equal(summary.wins, 1);
    assert.equal(summary.losses, 1);
    assert.equal(summary.completedTrades, 2);
    assert.ok(Math.abs((summary.averageR ?? NaN) - 0.2) < 1e-9, "average R includes both exits");
  });

  it("still counts EOD_EXIT by realized R", () => {
    const summary = buildDailySummary([opp("EOD_EXIT", 0.5), opp("EOD_EXIT", -0.4)], DAY);
    assert.equal(summary.wins, 1);
    assert.equal(summary.losses, 1);
  });

  it("excludes unpriced exits from win/loss", () => {
    const summary = buildDailySummary([opp("EOD_UNPRICED", null)], DAY);
    assert.equal(summary.wins, 0);
    assert.equal(summary.losses, 0);
    assert.equal(summary.completedTrades, 0);
  });

  it("isPricedExit covers exactly the two priced exit statuses", () => {
    assert.equal(isPricedExit("EOD_EXIT"), true);
    assert.equal(isPricedExit("TIME_EXIT_45M"), true);
    assert.equal(isPricedExit("EOD_UNPRICED"), false);
    assert.equal(isPricedExit("TARGET1_HIT"), false);
  });
});
