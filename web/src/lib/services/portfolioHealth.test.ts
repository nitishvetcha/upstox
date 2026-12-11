// Portfolio health rating: HOLD only on complete, healthy data; TRIM on pledge or a broken trend with stretched valuation.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ema200Of, eventNear, scoreHolding } from "./portfolioHealth.ts";

const healthy = { ltp: 500, ema200: 450, pe: 18, sectorPe: 22, pb: 3, sectorPb: 4, pledgePct: 2, eventNear: false };

describe("scoreHolding", () => {
  it("HOLD when price is above EMA200, valuation is at or below the sector median, pledge is low, no event", () => {
    assert.equal(scoreHolding(healthy).rating, "HOLD");
  });

  it("WATCH when the valuation is above the sector median (either P/E or P/B)", () => {
    assert.equal(scoreHolding({ ...healthy, pe: 30 }).rating, "WATCH");
    assert.equal(scoreHolding({ ...healthy, pb: 5 }).rating, "WATCH");
  });

  it("WATCH when a corporate event is within the window", () => {
    const r = scoreHolding({ ...healthy, eventNear: true });
    assert.equal(r.rating, "WATCH");
    assert.ok(r.reasons.some((x) => x.includes("corporate event")));
  });

  it("TRIM when the pledge is above 15%, even with a good trend", () => {
    assert.equal(scoreHolding({ ...healthy, pledgePct: 16 }).rating, "TRIM");
    assert.equal(scoreHolding({ ...healthy, pledgePct: 15 }).rating, "HOLD", "exactly 15% is within the limit");
  });

  it("TRIM when below EMA200 with stretched valuation; below EMA200 alone is WATCH", () => {
    assert.equal(scoreHolding({ ...healthy, ltp: 400, pe: 30 }).rating, "TRIM");
    assert.equal(scoreHolding({ ...healthy, ltp: 400 }).rating, "WATCH");
  });

  it("missing input is WATCH, never HOLD (fail closed)", () => {
    const r = scoreHolding({ ...healthy, pledgePct: null });
    assert.equal(r.rating, "WATCH");
    assert.ok(r.reasons.some((x) => x.includes("missing") && x.includes("pledge")));
    assert.equal(scoreHolding({ ...healthy, sectorPb: null }).rating, "WATCH");
  });
});

describe("ema200Of", () => {
  it("is null with fewer than 200 closes", () => {
    assert.equal(ema200Of(Array.from({ length: 199 }, () => 100)), null);
  });

  it("is the EMA of the closes once there are 200 (flat prices give the flat value)", () => {
    assert.equal(ema200Of(Array.from({ length: 220 }, () => 100)), 100);
  });
});

describe("eventNear (trading sessions either side)", () => {
  it("counts a same-day event and events within three trading sessions, skipping weekends", () => {
    // 2026-12-10 is Thursday. Sessions after it: Fri 11 (1), Mon 14 (2), Tue 15 (3), Wed 16 (4).
    assert.equal(eventNear(["2026-12-10"], "2026-12-10"), true);
    assert.equal(eventNear(["2026-12-15"], "2026-12-10"), true, "Tue 15 is the third session after Thu 10");
    assert.equal(eventNear(["2026-12-16"], "2026-12-10"), false, "Wed 16 is the fourth session");
    // Before Thu 10: Wed 9 (1), Tue 8 (2), Mon 7 (3).
    assert.equal(eventNear(["2026-12-07"], "2026-12-10"), true, "Mon 7 is the third session before");
    assert.equal(eventNear(["2026-12-04"], "2026-12-10"), false);
  });
});
