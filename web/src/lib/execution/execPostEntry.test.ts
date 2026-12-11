import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  beFloorArmed, breakevenSlippage, entryTrigger, hardPremiumStopHit, premiumStopPrice, profitLockHit, t1Reachability, timeStopHit,
  underlyingInvalidHit, underlyingInvalidLevel,
} from "./execPostEntry.ts";

describe("entryTrigger", () => {
  it("uses the opening-range high for a CE and the low for a PE", () => {
    const technical = { openingRangeHigh: 24530, openingRangeLow: 24410 };
    assert.deepEqual(entryTrigger("CE", technical, 24500), { price: 24530, fallback: false });
    assert.deepEqual(entryTrigger("PE", technical, 24500), { price: 24410, fallback: false });
  });

  it("falls back to spot and flags it when the range is missing", () => {
    assert.deepEqual(entryTrigger("CE", { openingRangeHigh: null, openingRangeLow: null }, 24500), { price: 24500, fallback: true });
    assert.deepEqual(entryTrigger("PE", null, 24500), { price: 24500, fallback: true });
  });

  it("returns null when neither the range nor spot is usable", () => {
    assert.equal(entryTrigger("CE", null, null), null);
    assert.equal(entryTrigger("CE", { openingRangeHigh: 0 }, Number.NaN), null);
  });
});

describe("underlyingInvalidLevel (Layer 1)", () => {
  it("takes the tighter of trigger and VWAP for a CE when the ATR floor does not bind", () => {
    // trigger 24500 > vwap 24480, floor = 0.3 × 40 = 12, entry − floor = 24508: the trigger is the tighter level.
    assert.equal(underlyingInvalidLevel({ direction: "LONG", trigger: 24500, vwap: 24480, entrySpot: 24520, atr: 40 }), 24500);
  });

  it("keeps a CE level at least 0.3 ATR below the entry spot when the floor binds", () => {
    // trigger 24530 and vwap 24520 would sit above the entry 24510; the floor pulls the level to 24510 − 12 = 24498.
    assert.equal(underlyingInvalidLevel({ direction: "LONG", trigger: 24530, vwap: 24520, entrySpot: 24510, atr: 40 }), 24498);
  });

  it("mirrors both rules for a PE", () => {
    // Tighter for a PE is the lower of trigger and VWAP. Floor binds: max(24470, 24490 + 12 = 24502) = 24502.
    assert.equal(underlyingInvalidLevel({ direction: "SHORT", trigger: 24470, vwap: 24480, entrySpot: 24490, atr: 40 }), 24502);
    // Trigger and VWAP are both above the entry + floor (24512): the lower one, 24550, is the level.
    assert.equal(underlyingInvalidLevel({ direction: "SHORT", trigger: 24560, vwap: 24550, entrySpot: 24500, atr: 40 }), 24550);
  });

  it("returns null when any input is missing or ATR is not positive", () => {
    assert.equal(underlyingInvalidLevel({ direction: "LONG", trigger: null, vwap: 1, entrySpot: 1, atr: 1 }), null);
    assert.equal(underlyingInvalidLevel({ direction: "LONG", trigger: 1, vwap: null, entrySpot: 1, atr: 1 }), null);
    assert.equal(underlyingInvalidLevel({ direction: "LONG", trigger: 1, vwap: 1, entrySpot: 1, atr: 0 }), null);
  });
});

describe("underlyingInvalidHit", () => {
  it("fires only on a close strictly through the level", () => {
    assert.equal(underlyingInvalidHit("LONG", 24500, 24499.9), true);
    assert.equal(underlyingInvalidHit("LONG", 24500, 24500), false);
    assert.equal(underlyingInvalidHit("SHORT", 24500, 24500.1), true);
    assert.equal(underlyingInvalidHit("SHORT", 24500, 24500), false);
  });
});

describe("premiumStopPrice (delta conversion)", () => {
  it("converts the underlying distance to premium with delta and adds the 2% buffer", () => {
    // 150 − 0.5 × |24520 − 24500| = 140; × 1.02 = 142.8
    assert.equal(premiumStopPrice({ premiumNow: 150, delta: 0.5, spotNow: 24520, level: 24500 }), 142.8);
  });

  it("floors the premium at zero and returns null for missing inputs", () => {
    assert.equal(premiumStopPrice({ premiumNow: 10, delta: 0.9, spotNow: 24600, level: 24500 }), 0);
    assert.equal(premiumStopPrice({ premiumNow: 150, delta: null, spotNow: 24520, level: 24500 }), null);
    assert.equal(premiumStopPrice({ premiumNow: null, delta: 0.5, spotNow: 24520, level: 24500 }), null);
  });
});

describe("hardPremiumStopHit (Layer 2)", () => {
  it("non-expiry: fires at 18.1% adverse, not at 17.9%", () => {
    assert.equal(hardPremiumStopHit({ entryPrice: 100, currentPrice: 82.1, expiryToday: false }), false);
    assert.equal(hardPremiumStopHit({ entryPrice: 100, currentPrice: 81.9, expiryToday: false }), true);
  });

  it("expiry day: fires at 15% adverse, not at 14.9%", () => {
    assert.equal(hardPremiumStopHit({ entryPrice: 100, currentPrice: 85.1, expiryToday: true }), false);
    assert.equal(hardPremiumStopHit({ entryPrice: 100, currentPrice: 84.9, expiryToday: true }), true);
  });

  it("fails closed: no entry price, no current price, or a zero entry never fires", () => {
    assert.equal(hardPremiumStopHit({ entryPrice: 0, currentPrice: 0, expiryToday: false }), false);
    assert.equal(hardPremiumStopHit({ entryPrice: 100, currentPrice: null, expiryToday: false }), false);
    assert.equal(hardPremiumStopHit({ entryPrice: -100, currentPrice: 1, expiryToday: false }), false);
  });
});

describe("breakevenSlippage (Layer 3)", () => {
  it("uses the static fraction below 20 samples", () => {
    assert.deepEqual(breakevenSlippage(new Array(19).fill(200), 0.01), { fraction: 0.01, mode: "static" });
  });

  it("uses the 75th percentile (nearest rank) from 20 samples", () => {
    // 14 × 50 bps then 6 × 200 bps: the 15th of 20 sorted values is 200 bps.
    const samples = [...new Array(14).fill(50), ...new Array(6).fill(200)];
    assert.deepEqual(breakevenSlippage(samples, 0.01), { fraction: 0.02, mode: "p75" });
  });

  it("reads the nearest rank, not the maximum: 16 × 10 bps and 4 × 15 bps give 10 bps", () => {
    const samples = [...new Array(16).fill(10), ...new Array(4).fill(15)];
    assert.deepEqual(breakevenSlippage(samples, 0.01), { fraction: 0.001, mode: "p75" });
  });
});

describe("profitLockHit (Layer 3 giveback)", () => {
  it("13:59 IST: a 44% giveback holds (45% threshold)", () => {
    assert.equal(profitLockHit({ peakNetR: 1, netR: 0.56, istMinute: 13 * 60 + 59 }), false);
  });

  it("14:00 IST: a 36% giveback exits (35% threshold)", () => {
    assert.equal(profitLockHit({ peakNetR: 1, netR: 0.64, istMinute: 14 * 60 }), true);
  });

  it("does not arm below +0.9R peak", () => {
    assert.equal(profitLockHit({ peakNetR: 0.85, netR: 0.1, istMinute: 14 * 60 + 30 }), false);
  });
});

describe("timeStopHit and t1Reachability (TIME_STOP)", () => {
  const base = { netR: 0.1, reachability: 0.2, beFloorActive: false };

  it("fires at 45 minutes, not 44", () => {
    assert.equal(timeStopHit({ ...base, elapsedMs: 45 * 60_000 }), true);
    assert.equal(timeStopHit({ ...base, elapsedMs: 44 * 60_000 }), false);
  });

  it("fires below +0.3R, not at it", () => {
    assert.equal(timeStopHit({ ...base, elapsedMs: 50 * 60_000, netR: 0.29 }), true);
    assert.equal(timeStopHit({ ...base, elapsedMs: 50 * 60_000, netR: 0.3 }), false);
  });

  it("fires when reachability is below 0.4, not at it", () => {
    assert.equal(timeStopHit({ ...base, elapsedMs: 50 * 60_000, reachability: 0.39 }), true);
    assert.equal(timeStopHit({ ...base, elapsedMs: 50 * 60_000, reachability: 0.4 }), false);
  });

  it("never fires once the breakeven floor is armed, or with a missing input", () => {
    assert.equal(timeStopHit({ ...base, elapsedMs: 50 * 60_000, beFloorActive: true }), false);
    assert.equal(timeStopHit({ ...base, elapsedMs: 50 * 60_000, reachability: null }), false);
    assert.equal(timeStopHit({ ...base, elapsedMs: 50 * 60_000, netR: null }), false);
  });

  it("reachability = expected remaining move ÷ move T1 still needs", () => {
    // ATR 3, 190 min left: expected = 3 × sqrt(190/5) = 18.49; needs (160 − 100)/0.5 = 120 underlying points.
    const r = t1Reachability({ atr: 3, minutesLeft: 190, target1: 160, currentPrice: 100, delta: 0.5 });
    assert.ok(r !== null && Math.abs(r - 18.49 / 120) < 0.001, `reachability ${r}`);
  });

  it("is null when T1 is already reached, delta is too small, or ATR is missing", () => {
    assert.equal(t1Reachability({ atr: 3, minutesLeft: 190, target1: 160, currentPrice: 170, delta: 0.5 }), null);
    assert.equal(t1Reachability({ atr: 3, minutesLeft: 190, target1: 160, currentPrice: 100, delta: 0.01 }), null);
    assert.equal(t1Reachability({ atr: null, minutesLeft: 190, target1: 160, currentPrice: 100, delta: 0.5 }), null);
  });
});
