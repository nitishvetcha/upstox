// Positional-Momentum-V1 (30 Days): lane status flag, the NIFTY 200-DMA + 50-DMA regime gate, pick selection.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  laneStatus, swingRegime, positionalPicks, LANE_STATUS_BADGE, TELEGRAM_HEADER,
  POSITIONAL_LANE_NAME, RETIRED_SWING_LANE, POSITIONAL_MAX_PICKS, REGIME_SMA, REGIME_FAST_SMA,
} from "./positionalSwingLane.ts";
import { screenStock, type ScreenerStock } from "./marketScreener.ts";

const series = (perDay: number, n = 400, start = 100) =>
  Array.from({ length: n }, (_, i) => start * (1 + perDay) ** i * (1 + 0.012 * Math.sin(i * 1.7)));

function buyStock(symbol: string): ScreenerStock {
  const closes = series(0.001);
  closes[closes.length - 1] = Math.max(...closes) * 1.05;
  return {
    symbol, closes, volumes: closes.map(() => 100_000),
    ltp: closes[closes.length - 1]!, ema200: 90, atr: 3,
    pe: 18, sectorPe: 25, pb: 2, sectorPb: 3, roePct: 22, debtToEquity: 0.2, pledgePct: 0,
  };
}

describe("laneStatus", () => {
  it("is VALIDATING unless the operator sets the flag to exactly 1", () => {
    assert.equal(laneStatus(undefined), "VALIDATING");
    assert.equal(laneStatus(""), "VALIDATING");
    assert.equal(laneStatus("0"), "VALIDATING");
    assert.equal(laneStatus("true"), "VALIDATING", "only 1 promotes the lane");
    assert.equal(laneStatus("1"), "ACTIVE");
    assert.equal(laneStatus(" 1 "), "ACTIVE");
  });

  it("names the lane separately from the retired short swing", () => {
    assert.equal(POSITIONAL_LANE_NAME, "Positional-Momentum-V1 (30 Days)");
    assert.match(RETIRED_SWING_LANE, /retired/);
    assert.equal(LANE_STATUS_BADGE.VALIDATING, "⚪ OOS FAILED — RESEARCH ONLY (₹0)");
    assert.equal(LANE_STATUS_BADGE.ACTIVE, "🟢 ACTIVE · 30 DAY SWING");
    assert.equal(TELEGRAM_HEADER.VALIDATING, "⚪ POSITIONAL SWING · OOS FAILED — RESEARCH ONLY (₹0)");
    assert.equal(TELEGRAM_HEADER.ACTIVE, "🟢 POSITIONAL SWING · BUY (30 DAYS)");
  });
});

describe("swingRegime", () => {
  it("is ACTIVE above the 200-DMA and CASH_PROTECTION below it", () => {
    assert.equal(swingRegime(series(0.001, 300)), "ACTIVE");
    assert.equal(swingRegime(series(-0.001, 300)), "CASH_PROTECTION");
  });

  it("is UNKNOWN on short history, so it fails closed", () => {
    assert.equal(swingRegime(series(0.001, REGIME_SMA - 1)), "UNKNOWN");
    assert.equal(swingRegime([]), "UNKNOWN");
  });

  it("is UNKNOWN when a close in the window is missing or zero", () => {
    const c = series(0.001, 300);
    c[250] = 0;
    assert.equal(swingRegime(c), "UNKNOWN");
  });

  // Variant B: the winning In-Sample gate needs the close above BOTH averages, so a long uptrend that has
  // rolled over in the last few weeks must read CASH_PROTECTION even while it is still above its 200-DMA.
  it("is CASH_PROTECTION above the 200-DMA but below the 50-DMA", () => {
    const c = series(0.001, 300);
    const sma200 = c.slice(-REGIME_SMA).reduce((a, b) => a + b, 0) / REGIME_SMA;
    // Flatten the last 50 bars well above the 200-DMA, then drop the final close just under their mean.
    const high = sma200 * 1.2;
    for (let i = c.length - REGIME_FAST_SMA; i < c.length; i++) c[i] = high;
    c[c.length - 1] = high * 0.98;
    const last = c[c.length - 1]!;
    const sma50 = c.slice(-REGIME_FAST_SMA).reduce((a, b) => a + b, 0) / REGIME_FAST_SMA;
    assert.ok(last > sma200, "fixture must still sit above the 200-DMA");
    assert.ok(last < sma50, "fixture must sit below the 50-DMA");
    assert.equal(swingRegime(c), "CASH_PROTECTION");
  });
});

describe("positionalPicks", () => {
  const rows = [screenStock(buyStock("A")), screenStock(buyStock("B"))];

  it("returns BUY rows with a 30-day plan when the regime is active", () => {
    const picks = positionalPicks(rows, "ACTIVE");
    assert.equal(picks.length, 2);
    assert.ok(picks[0]!.score >= 75);
    assert.ok(picks[0]!.entryLow < picks[0]!.entryHigh);
    assert.match(picks[0]!.exitRule, /30-Day Rebalance \(20 Sessions\)/);
    assert.match(picks[0]!.exitRule, /NIFTY < 200-DMA Regime Exit/);
  });

  it("opens nothing in cash protection or when the regime is unknown", () => {
    assert.deepEqual(positionalPicks(rows, "CASH_PROTECTION"), []);
    assert.deepEqual(positionalPicks(rows, "UNKNOWN"), []);
  });

  it("never returns more than the pick cap", () => {
    const many = Array.from({ length: POSITIONAL_MAX_PICKS + 3 }, (_, i) => screenStock(buyStock(`S${i}`)));
    assert.equal(positionalPicks(many, "ACTIVE").length, POSITIONAL_MAX_PICKS);
  });

  it("skips a row that is not a BUY", () => {
    const pledged = screenStock({ ...buyStock("P"), pledgePct: 40 });
    assert.deepEqual(positionalPicks([pledged], "ACTIVE"), []);
  });
});
