// QVM score: the momentum maths, the 0-100 composite, the badge gates and the 30-day positional plan.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  qvmScore, volAdjustedMomentum, swingPlan, MOM_SKIP_SESSIONS, MOM_12M_SESSIONS,
  PLEDGE_LIMIT_PCT, QVM_BADGE_LABEL, SWING_EXIT_RULE, SWING_HORIZON_LABEL,
} from "./qvmScore.ts";

// A rising series long enough to score: 400 sessions of drift plus deterministic noise. The noise matters —
// a perfectly smooth curve has zero variance, which the scorer correctly refuses as stale data.
const rising = (perDay = 0.001, n = 400, start = 100) =>
  Array.from({ length: n }, (_, i) => start * (1 + perDay) ** i * (1 + 0.012 * Math.sin(i * 1.7)));

const strong = {
  closes: rising(),
  ltp: 150, ema200: 120, atr: 3,
  pe: 18, sectorPe: 25, pb: 2, sectorPb: 3,
  roePct: 22, debtToEquity: 0.2, pledgePct: 0,
};

describe("volAdjustedMomentum", () => {
  it("is null when there is not enough history", () => {
    assert.equal(volAdjustedMomentum(rising(0.001, MOM_12M_SESSIONS + MOM_SKIP_SESSIONS - 1)), null);
  });

  it("is positive for a rising series and negative for a falling one", () => {
    const up = volAdjustedMomentum(rising(0.001));
    const down = volAdjustedMomentum(rising(-0.001));
    assert.ok(up !== null && up > 0, `expected positive, got ${up}`);
    assert.ok(down !== null && down < 0, `expected negative, got ${down}`);
  });

  it("refuses to score a series holding an unadjusted split", () => {
    const c = rising();
    c[300] = c[300]! / 2; // a 50% one-day drop is a split, not a move
    assert.equal(volAdjustedMomentum(c), null);
  });

  it("is null for a flat series, which is stale data rather than a low-risk winner", () => {
    assert.equal(volAdjustedMomentum(Array.from({ length: 400 }, () => 100)), null);
  });
});

describe("qvmScore", () => {
  it("scores a strong name high and badges it BUY, with a swing plan attached", () => {
    const r = qvmScore(strong);
    assert.ok(r.score !== null && r.score >= 70, `expected >= 70, got ${r.score}`);
    assert.equal(r.badge, "BUY");
    assert.ok(r.swing, "a BUY carries the 15-30 day plan");
    assert.match(r.rationale, /QVM \d+\/100/);
  });

  it("badges AVOID when the promoter pledge is above the limit, whatever the score", () => {
    const r = qvmScore({ ...strong, pledgePct: PLEDGE_LIMIT_PCT + 1 });
    assert.equal(r.badge, "AVOID");
    assert.equal(r.swing, null, "no plan is offered on an AVOID");
    assert.match(r.rationale, /pledge 16% above 15%/);
  });

  it("badges AVOID when the price is below EMA200 with a stretched valuation", () => {
    const r = qvmScore({ ...strong, ltp: 100, ema200: 120, pe: 40, sectorPe: 25 });
    assert.equal(r.badge, "AVOID");
  });

  it("never goes green on incomplete data: missing value and quality cap it at HOLD", () => {
    const r = qvmScore({ ...strong, pe: null, sectorPe: null, pb: null, sectorPb: null, roePct: null, debtToEquity: null, pledgePct: null });
    assert.equal(r.badge, "HOLD");
    assert.match(r.rationale, /incomplete data, capped at HOLD/);
  });

  it("returns no score at all when momentum cannot be computed", () => {
    const r = qvmScore({ ...strong, closes: [100, 101, 102] });
    assert.equal(r.score, null);
    assert.equal(r.badge, "HOLD");
    assert.equal(r.swing, null);
  });

  it("is deterministic: the same input scores the same twice", () => {
    assert.equal(qvmScore(strong).score, qvmScore(strong).score);
  });
});

describe("swingPlan", () => {
  it("carries the 30-day rebalance exit and no price stop or target", () => {
    const p = swingPlan(200, 4);
    assert.equal(p.horizonLabel, "Horizon: 30 Calendar Days (20 Sessions)");
    assert.equal(p.exitRule, "Exit: 30-Day Rebalance (20 Sessions) or NIFTY < 200-DMA Regime Exit");
    assert.equal(SWING_HORIZON_LABEL, p.horizonLabel);
    assert.equal(SWING_EXIT_RULE, p.exitRule);
    // The 2.5x ATR trail cut In-Sample Net PF from 1.59 to 0.99, so no price stop is published at all.
    assert.ok(!("stop" in p) && !("target" in p), "no price stop or target may be surfaced");
  });

  it("brackets the entry zone around the live price", () => {
    const p = swingPlan(200, 4);
    assert.ok(p.entryLow < 200 && p.entryHigh > 200);
  });
});

describe("badge labels", () => {
  it("uses the Univest-style wording", () => {
    assert.equal(QVM_BADGE_LABEL.BUY, "🟢 BUY / ACCUMULATE");
    assert.equal(QVM_BADGE_LABEL.HOLD, "🟡 HOLD / WATCH");
    assert.equal(QVM_BADGE_LABEL.AVOID, "🔴 AVOID / EXIT");
  });
});
