// Positional-Momentum-V1 (15-30 Days): lane status flag, the NIFTY 200-DMA regime gate, and pick selection.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  laneStatus, swingRegime, positionalPicks, LANE_STATUS_BADGE, TELEGRAM_HEADER,
  POSITIONAL_LANE_NAME, RETIRED_SWING_LANE, POSITIONAL_MAX_PICKS, REGIME_SMA,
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
    assert.equal(POSITIONAL_LANE_NAME, "Positional-Momentum-V1 (15–30 Days)");
    assert.match(RETIRED_SWING_LANE, /retired/);
    assert.equal(LANE_STATUS_BADGE.VALIDATING, "⚪ VALIDATING — PAPER ONLY");
    assert.equal(LANE_STATUS_BADGE.ACTIVE, "🟢 ACTIVE · 15–30 DAY SWING");
    assert.equal(TELEGRAM_HEADER.VALIDATING, "⚪ POSITIONAL SWING · VALIDATING (15–30 DAYS)");
    assert.equal(TELEGRAM_HEADER.ACTIVE, "🟢 POSITIONAL SWING · BUY (15–30 DAYS)");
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
});

describe("positionalPicks", () => {
  const rows = [screenStock(buyStock("A")), screenStock(buyStock("B"))];

  it("returns BUY rows with a 15-30 day plan when the regime is active", () => {
    const picks = positionalPicks(rows, "ACTIVE");
    assert.equal(picks.length, 2);
    assert.ok(picks[0]!.score >= 75);
    assert.ok(picks[0]!.stop < picks[0]!.entryLow, "the 2.5x ATR stop sits below the entry zone");
    assert.ok(picks[0]!.target > picks[0]!.entryHigh);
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
