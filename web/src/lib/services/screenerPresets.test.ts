// Screener presets: each predicate, and the fail-closed rule when data is missing.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { matchesPreset, type PresetData } from "./screenerPresets.ts";

const flat = (n: number, v = 100) => Array.from({ length: n }, () => v);
const base = (over: Partial<PresetData> = {}): PresetData => ({ closes: flat(260), volumes: flat(260, 1000), roePct: 20, debtToEquity: 0.2, ...over });

describe("screener presets", () => {
  it("ALL matches everything", () => {
    assert.equal(matchesPreset("ALL", base({ closes: [] , volumes: [] })), true);
  });

  it("Fundamentally Strong: low debt AND high ROE; missing either is no", () => {
    assert.equal(matchesPreset("FUNDAMENTALLY_STRONG", base()), true);
    assert.equal(matchesPreset("FUNDAMENTALLY_STRONG", base({ debtToEquity: 0.9 })), false);
    assert.equal(matchesPreset("FUNDAMENTALLY_STRONG", base({ roePct: 10 })), false);
    assert.equal(matchesPreset("FUNDAMENTALLY_STRONG", base({ roePct: null })), false, "missing ROE: not strong");
  });

  it("Daily Breakout: today's close above the prior 20 sessions' high; too little history is no", () => {
    const closes = [...flat(259, 100), 105];
    assert.equal(matchesPreset("DAILY_BREAKOUT", base({ closes })), true);
    assert.equal(matchesPreset("DAILY_BREAKOUT", base({ closes: [...flat(259, 100), 100] })), false);
    assert.equal(matchesPreset("DAILY_BREAKOUT", base({ closes: flat(10) })), false);
  });

  it("Volume Shocker: today's volume at least 2x the 20-session base and a higher close; no volume data is no", () => {
    const volumes = [...flat(259, 1000), 2000];
    const closes = [...flat(259, 100), 101];
    assert.equal(matchesPreset("VOLUME_SHOCKER", base({ volumes, closes })), true);
    assert.equal(matchesPreset("VOLUME_SHOCKER", base({ volumes: [...flat(259, 1000), 1900], closes })), false);
    assert.equal(matchesPreset("VOLUME_SHOCKER", base({ volumes: [] })), false, "missing volume never matches");
  });

  it("Golden Crossover: 50-day average at or above the 200-day; fewer than 200 closes is no", () => {
    const rising = Array.from({ length: 260 }, (_, i) => 100 + i);
    assert.equal(matchesPreset("GOLDEN_CROSSOVER", base({ closes: rising })), true);
    const falling = Array.from({ length: 260 }, (_, i) => 360 - i);
    assert.equal(matchesPreset("GOLDEN_CROSSOVER", base({ closes: falling })), false);
    assert.equal(matchesPreset("GOLDEN_CROSSOVER", base({ closes: flat(150) })), false);
  });

  it("Oversold: RSI(14) at or below 30; a steady fall qualifies, a flat series does not", () => {
    const falling = Array.from({ length: 40 }, (_, i) => 200 - i * 2);
    assert.equal(matchesPreset("OVERSOLD", base({ closes: falling, volumes: flat(40) })), true);
    assert.equal(matchesPreset("OVERSOLD", base({ closes: flat(40), volumes: flat(40) })), false);
    assert.equal(matchesPreset("OVERSOLD", base({ closes: [100, 101] , volumes: [1, 1] })), false, "not enough data for RSI");
  });

  it("Momentum Leaders: a rising series with real variance qualifies, a falling one does not", () => {
    // Drift plus deterministic noise: a perfectly smooth curve has zero volatility and is refused as stale.
    const trend = (perDay: number) =>
      Array.from({ length: 400 }, (_, i) => 100 * (1 + perDay) ** i * (1 + 0.012 * Math.sin(i * 1.7)));
    assert.equal(matchesPreset("MOMENTUM_LEADERS", base({ closes: trend(0.0015), volumes: flat(400) })), true);
    assert.equal(matchesPreset("MOMENTUM_LEADERS", base({ closes: trend(-0.0015), volumes: flat(400) })), false);
  });

  it("Momentum Leaders fails closed on short history and on a flat series", () => {
    assert.equal(matchesPreset("MOMENTUM_LEADERS", base({ closes: flat(100), volumes: flat(100) })), false);
    assert.equal(matchesPreset("MOMENTUM_LEADERS", base({ closes: flat(400), volumes: flat(400) })), false);
  });
});
