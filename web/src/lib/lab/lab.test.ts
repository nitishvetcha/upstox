import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Candle } from "../types.ts";
import { resampleSessions } from "./bars.ts";
import { scanCandle5m } from "./candle5m.ts";
import { scanScalp2m } from "./scalp2m.ts";
import { simulateLabSignal } from "./simulate.ts";
import { profileOf } from "./profiles.ts";
import { replayLabProfile, summarizeReplay } from "./backtest.ts";
import type { LabTradeResult } from "./simulate.ts";
import { intradayTimeExit } from "../paperEngine.ts";

const ts = (minute: number) => `2026-12-03T${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}:00+05:30`;
const bar = (minute: number, o: number, h: number, l: number, c: number, volume: number | null): Candle => ({ timestamp: ts(minute), open: o, high: h, low: l, close: c, volume });
const OPEN = 9 * 60 + 15;

describe("resampleSessions", () => {
  it("aligns N-minute buckets to 09:15, sums volume, and keeps null volume null", () => {
    const minutes: Candle[] = [];
    for (let m = OPEN - 1; m < OPEN + 6; m++) minutes.push(bar(m, 100, 101 + (m - OPEN) * 0.1, 99, 100.5, m === OPEN - 1 ? 9 : 10));
    minutes.push(bar(15 * 60 + 30, 1, 1, 1, 1, 1)); // outside the session
    const [session] = resampleSessions(minutes, 5);
    assert.equal(session!.length, 2);
    assert.equal(session![0]!.timestamp, ts(OPEN));
    assert.equal(session![0]!.volume, 50); // 09:15-09:19 only, the 09:14 bar is excluded
    assert.equal(session![1]!.timestamp, ts(OPEN + 5));
    const index = resampleSessions([bar(OPEN, 100, 101, 99, 100, null)], 5);
    assert.equal(index[0]![0]!.volume, null);
  });
});

describe("scanCandle5m", () => {
  it("fires one long on the first 5-minute close above the 09:15-09:30 opening range, with every chart rule passing", () => {
    // Opening range high 100.5. The 09:30 bar closes at 101.4 on 2x volume: RSI ~71, EMA9 above EMA21, close above VWAP.
    const session = [
      bar(OPEN, 100, 100.5, 99.5, 100, 1000),
      bar(OPEN + 5, 100, 100.2, 98.8, 99, 1000),
      bar(OPEN + 10, 99.1, 100.4, 99, 100.2, 1000),
      bar(OPEN + 15, 100.3, 101.6, 100.2, 101.4, 2000),
    ];
    const [sig] = scanCandle5m(session);
    assert.equal(sig?.kind, "OR_BREAKOUT");
    assert.equal(sig?.direction, "LONG");
    assert.equal(sig?.stop, 100.2);
    assert.equal(profileOf({ strategyProfile: sig?.profile }), "lab-candle-5m");
  });

  it("rejects an opening-range breakout that is already extended past the anti-chase distance", () => {
    // Same shape, but the close sits 3 points above the range: beyond 1.5 ATR of the boundary.
    const session = [
      bar(OPEN, 100, 100.5, 99.5, 100, 1000),
      bar(OPEN + 5, 100, 100.2, 98.8, 99, 1000),
      bar(OPEN + 10, 99.1, 100.4, 99, 100.2, 1000),
      bar(OPEN + 15, 101.5, 104.2, 101.4, 103.5, 2000),
    ];
    assert.equal(scanCandle5m(session).filter((s) => s.kind === "OR_BREAKOUT").length, 0);
  });

  it("opens no new 5-minute entry at or after 13:30 IST, but still fires one bar before the cutoff", () => {
    const breakoutAt = (minute: number) => [
      bar(OPEN, 100, 100.5, 99.5, 100, 1000),
      bar(OPEN + 5, 100, 100.2, 98.8, 99, 1000),
      bar(OPEN + 10, 99.1, 100.4, 99, 100.2, 1000),
      bar(minute, 100.3, 101.6, 100.2, 101.4, 2000),
    ];
    assert.equal(scanCandle5m(breakoutAt(13 * 60 + 25)).length, 1);
    assert.deepEqual(scanCandle5m(breakoutAt(13 * 60 + 30)), []);
  });

  it("fires an engulfing reclaim on price alone when no futures volume has arrived yet", () => {
    // Same bars as the VWAP engulfing test, all with no volume: VWAP is null, so EMA21 is the reach and volume is not judged.
    const session: Candle[] = [];
    for (let i = 0; i < 18; i++) session.push(bar(OPEN + i * 5, 100, 101, 99, i % 2 === 0 ? 100 : 99.8, null));
    session.push(bar(OPEN + 90, 100.5, 101, 99, 100, null));
    session.push(bar(OPEN + 95, 99.9, 100.9, 99.5, 100.8, null));
    const [sig] = scanCandle5m(session);
    assert.equal(sig?.kind, "ENGULF_VWAP");
    assert.equal(sig?.vwap, null);
    assert.ok(sig?.reasons?.includes("No VWAP (no volume yet)"));
  });

  it("fires a VWAP-rejection bullish engulfing only with at least 1.4x average volume", () => {
    // Base closes oscillate 100 / 99.8 so RSI stays below the 78 exhaustion cap after the engulfing bar.
    const build = (engulfVolume: number) => {
      const session: Candle[] = [];
      for (let i = 0; i < 18; i++) session.push(bar(OPEN + i * 5, 100, 101, 99, i % 2 === 0 ? 100 : 99.8, 100));
      session.push(bar(OPEN + 90, 100.5, 101, 99, 100, 100)); // red bar
      session.push(bar(OPEN + 95, 99.9, 100.9, 99.5, 100.8, engulfVolume)); // green engulfing bar, low under VWAP
      return session;
    };
    const [sig] = scanCandle5m(build(200));
    assert.equal(sig?.kind, "ENGULF_VWAP");
    assert.equal(sig?.direction, "LONG");
    assert.equal(sig?.stop, 99.5);
    assert.deepEqual(scanCandle5m(build(130)), [], "1.3x clears the pattern floor but not the engulfing 1.4x floor");
    assert.deepEqual(scanCandle5m(build(110)), []);
  });

  it("fires an inside-bar breakout on at least 1.3x the average volume, after a directional mother bar", () => {
    // Closes stay inside the 101 opening-range high, so only the inside-bar branch can fire.
    // Base closes alternate so RSI stays below the 78 cap; the inside bar is 0.6 wide, under 0.8 ATR.
    const build = (breakVolume: number) => {
      const session: Candle[] = [bar(OPEN, 100, 101, 99, 100, 100), bar(OPEN + 5, 100, 101, 99, 100, 100), bar(OPEN + 10, 100, 101, 99, 100, 100)];
      for (let i = 0; i < 8; i++) session.push(bar(OPEN + 15 + i * 5, 100, 100.5, 99.5, i % 2 === 0 ? 100.2 : 99.9, 100));
      session.push(bar(OPEN + 55, 99, 101.5, 98.5, 101, 100)); // mother bar: directional, body 2 of a 3-point range
      session.push(bar(OPEN + 60, 100.2, 100.5, 99.9, 100.4, 80)); // inside bar: inside the mother's range
      session.push(bar(OPEN + 65, 100.3, 100.9, 100.2, 100.8, breakVolume)); // closes above the inside high
      return session;
    };
    const [sig] = scanCandle5m(build(200));
    assert.equal(sig?.kind, "INSIDE_BAR_BREAK");
    assert.equal(sig?.patternName, "INSIDE_BAR_5M_BREAKOUT");
    assert.equal(sig?.direction, "LONG");
    assert.equal(sig?.stop, 99.9);
    assert.equal(sig?.orbHigh, 101);
    assert.deepEqual(scanCandle5m(build(125)), [], "1.25x is below the 1.3x floor");
    assert.deepEqual(scanCandle5m(build(110)), []);
  });
});

// Ten 2-minute bars that rise 0.2 a bar on average with alternating moves: EMA9 above EMA21, RSI about 67, close above VWAP.
const rising = (volume: number | null): Candle[] => {
  const out: Candle[] = [];
  let prev = 100;
  for (let i = 0; i < 10; i++) {
    const close = Math.round((prev + (i % 2 === 0 ? 0.4 : -0.2)) * 100) / 100;
    out.push(bar(OPEN + i * 2, prev, Math.max(prev, close) + 0.05, Math.min(prev, close) - 0.05, close, volume));
    prev = close;
  }
  return out;
};

describe("scanScalp2m", () => {
  it("fires one long when two strong candles close above the micro-swing high, with trend and volume confirming", () => {
    const session = [
      ...rising(100),
      bar(OPEN + 20, 100.9, 101.15, 100.85, 101.1, 100), // strong up candle
      bar(OPEN + 22, 101.1, 101.45, 101.05, 101.4, 150), // strong up candle closing above the swing high, volume 1.5x
    ];
    const [sig] = scanScalp2m(session);
    assert.equal(sig?.kind, "MICRO_SWING_BREAK");
    assert.equal(sig?.patternName, "MOMENTUM_SWING_2M");
    assert.equal(sig?.direction, "LONG");
    assert.equal(sig?.stop, 100.85);
  });

  it("fires on EMA and RSI alone when no futures volume has arrived: no VWAP test, and the volume check passes", () => {
    const session = [
      ...rising(null),
      bar(OPEN + 20, 100.9, 101.15, 100.85, 101.1, null),
      bar(OPEN + 22, 101.1, 101.45, 101.05, 101.4, null),
    ];
    const [sig] = scanScalp2m(session);
    assert.equal(sig?.kind, "MICRO_SWING_BREAK");
    assert.equal(sig?.vwap, null);
    assert.ok(sig?.reasons?.includes("No VWAP (no volume yet)"));
  });

  it("rejects the breakout when the breakout bar's volume is below 1.0x the average", () => {
    const session = [
      ...rising(100),
      bar(OPEN + 20, 100.9, 101.15, 100.85, 101.1, 100),
      bar(OPEN + 22, 101.1, 101.45, 101.05, 101.4, 90),
    ];
    assert.deepEqual(scanScalp2m(session), []);
  });

  it("opens no new 2m entry at or after 15:00 IST, but still fires on the bar before it", () => {
    const at = (a: number, b: number): Candle[] => [
      ...rising(100),
      bar(a, 100.9, 101.15, 100.85, 101.1, 100),
      bar(b, 101.1, 101.45, 101.05, 101.4, 150),
    ];
    assert.equal(scanScalp2m(at(894, 896)).length, 1); // 14:56 IST: fires
    assert.deepEqual(scanScalp2m(at(898, 900)), []); // 15:00 IST: no entry
  });

  it("rejects the breakout when the lead candle has a wick of 35% or more against it", () => {
    // Body 60% of the range, but the upper wick is 40% of it: not a strong candle, so the pair does not count.
    const session = [
      ...rising(100),
      bar(OPEN + 20, 100.9, 101.4, 100.9, 101.2, 100),
      bar(OPEN + 22, 101.2, 101.45, 101.15, 101.4, 150),
    ];
    assert.deepEqual(scanScalp2m(session), []);
  });

  it("does not fire VWAP reclaim: the pattern is switched off, so a strong reclaim on rising volume yields nothing", () => {
    // The same bars would reclaim session VWAP from below on 1.5x volume; with the pattern off they produce no signal.
    const session = [
      ...rising(100),
      bar(OPEN + 20, 101.0, 101.05, 100.35, 100.4, 100), // dips below VWAP
      bar(OPEN + 22, 100.4, 101.35, 100.35, 101.3, 150), // strong, closes back above VWAP, volume 1.5x
    ];
    assert.deepEqual(scanScalp2m(session), []);
  });
});

describe("simulateLabSignal", () => {
  const signal = (profile: "lab-candle-5m" | "lab-scalp-2m") => ({
    profile,
    date: "2026-12-03",
    direction: "LONG" as const,
    kind: "OR_BREAKOUT" as const,
    patternName: "ORB_5M_BREAKOUT" as const,
    signalTime: ts(600),
    entry: 100,
    stop: 99,
    vwap: null,
    orbHigh: null,
    orbLow: null,
  });
  const after = (bars: [number, number, number][], step: number): Candle[] =>
    [bar(600, 99.5, 100.2, 99.8, 100, 1), ...bars.map(([h, l, c], i) => bar(600 + (i + 1) * step, 100, h, l, c, 1))];

  it("exits at the 1R breakeven stop after the stop arms", () => {
    const session = after([[100.5, 99.8, 100.2], [101.2, 100.1, 101], [101, 99.9, 100.5]], 5);
    const result = simulateLabSignal(signal("lab-candle-5m"), session, 5, true);
    assert.equal(result?.exitReason, "BREAKEVEN_STOP");
    assert.equal(result?.grossR, 0);
  });

  it("arms the breakeven stop only on a bar close past +1R, not on an intrabar touch", () => {
    // The second bar touches +1.2R but closes at +0.8R, so it must not arm; the third bar dips to -0.1R and must not stop out.
    const session = after([[100.5, 99.8, 100.2], [101.2, 100.1, 100.8], [101, 99.9, 100.5]], 5);
    const result = simulateLabSignal(signal("lab-candle-5m"), session, 5, true);
    assert.equal(result?.exitReason, "EOD_SQUARE_OFF");
    assert.equal(result?.grossR, 0.5);
  });

  it("books the stop before the target when one bar touches both", () => {
    const session = after([[101.8, 98.9, 100]], 5);
    const result = simulateLabSignal(signal("lab-candle-5m"), session, 5, true);
    assert.equal(result?.exitReason, "STOP_LOSS");
    assert.equal(result?.grossR, -1);
  });

  it("hits Target 1 at +1.5R", () => {
    const session = after([[101.6, 100, 101.5]], 5);
    const result = simulateLabSignal(signal("lab-candle-5m"), session, 5, true);
    assert.equal(result?.exitReason, "TARGET");
    assert.equal(result?.grossR, 1.5);
  });

  it("time-exits the 5-minute profile at 25 minutes and the 2-minute profile at 8 minutes", () => {
    const flat = (n: number, step: number) => after(Array.from({ length: n }, () => [100.5, 99.5, 100.3] as [number, number, number]), step);
    const candle = simulateLabSignal(signal("lab-candle-5m"), flat(6, 5), 5, true);
    assert.equal(candle?.exitReason, "TIME_EXIT_25M");
    assert.equal(candle?.minutesHeld, 25);
    const scalp = simulateLabSignal(signal("lab-scalp-2m"), flat(6, 2), 2, true);
    assert.equal(scalp?.exitReason, "TIME_EXIT_8M");
    assert.equal(scalp?.minutesHeld, 8);
  });

  it("untimed mode skips the time exit, so the same flat tape runs on to the square-off", () => {
    const flat = (n: number, step: number) => after(Array.from({ length: n }, () => [100.5, 99.5, 100.3] as [number, number, number]), step);
    const candle = simulateLabSignal(signal("lab-candle-5m"), flat(6, 5), 5, false);
    assert.equal(candle?.exitReason, "EOD_SQUARE_OFF");
  });

  it("fills a stop at the bar open when the bar gaps through it, not at the stop level", () => {
    // The 10:10 bar closes at +1R and arms the breakeven stop at 100. The 10:15 bar opens at 99.5, through that stop.
    const armed = after([[100.5, 99.8, 100.2], [101.2, 100.1, 101]], 5);
    const be = simulateLabSignal(signal("lab-candle-5m"), [...armed, bar(615, 99.5, 99.8, 99.2, 99.6, 1)], 5, true);
    assert.equal(be?.exitReason, "BREAKEVEN_STOP");
    assert.equal(be?.exitPrice, 99.5, "a gap fills at the open, never at the better 100 stop level");
    assert.equal(be?.grossR, -0.5);

    // The initial stop at 99: a bar opening at 98.5 fills at 98.5, a 1.5R loss, not the 1R stop.
    const initial = simulateLabSignal(signal("lab-candle-5m"), [bar(600, 99.5, 100.2, 99.8, 100, 1), bar(605, 98.5, 98.8, 98, 98.4, 1)], 5, true);
    assert.equal(initial?.exitReason, "STOP_LOSS");
    assert.equal(initial?.exitPrice, 98.5);
    assert.equal(initial?.grossR, -1.5);
  });

  it("keeps the stop level when a bar opens above the stop and trades through it", () => {
    const armed = after([[100.5, 99.8, 100.2], [101.2, 100.1, 101]], 5);
    const dip = simulateLabSignal(signal("lab-candle-5m"), [...armed, bar(615, 100.3, 100.4, 99.6, 99.8, 1)], 5, true);
    assert.equal(dip?.exitReason, "BREAKEVEN_STOP");
    assert.equal(dip?.exitPrice, 100, "no gap, so the stop fills at its level");
    assert.equal(dip?.grossR, 0);
  });
});

describe("intradayTimeExit by profile", () => {
  const entry = "2026-12-03T10:00:00+05:30";
  const at = (minutes: number) => new Date(Date.parse(entry) + minutes * 60_000);
  it("gives lab profiles their own hold limit and keeps exec-v1 at 45 minutes", () => {
    const lab = (strategyProfile: "lab-candle-5m" | "lab-scalp-2m") => ({ index: "NIFTY", entryTimestamp: entry, strategyProfile });
    assert.equal(intradayTimeExit(lab("lab-candle-5m"), at(24)), null);
    assert.equal(intradayTimeExit(lab("lab-candle-5m"), at(25)), null, "candle is untimed: no hold limit");
    assert.equal(intradayTimeExit(lab("lab-scalp-2m"), at(8)), "TIME_EXIT_8M");
    assert.equal(intradayTimeExit({ index: "NIFTY", entryTimestamp: entry }, at(25)), null);
    assert.equal(intradayTimeExit({ index: "NIFTY", entryTimestamp: entry }, at(45)), "TIME_EXIT_45M");
  });
});

describe("replayLabProfile and summarizeReplay", () => {
  it("summarises gross R, win rate and profit factor, and leaves Net R unset", () => {
    const results = [1.5, -1, -1, 0.5].map((grossR) => ({ grossR }) as LabTradeResult);
    const s = summarizeReplay("lab-candle-5m", results);
    assert.equal(s.trades, 4);
    assert.equal(s.winRate, 0.5);
    assert.equal(s.grossR, 0);
    assert.equal(s.profitFactor, 1);
    assert.equal(s.netR, null);
  });

  it("replays an opening-range breakout on 1-minute bars through the 25-minute exit", () => {
    // Five-minute closes: the opening range tops out near 100.35, then a 0.8-point break to 100.8 on balanced prior moves
    // (RSI about 70) and 2x volume. The 1-minute bars move evenly inside each five-minute bucket; the stop at ~99.95 is never touched.
    const buckets: [number, number][] = [
      [100, 100], [100, 100.3], [100.3, 100], [100, 100.3], [100.3, 100], [100, 100.8],
      ...Array.from({ length: 5 }, (): [number, number] => [100.8, 100.8]),
    ];
    const bars: Candle[] = [];
    buckets.forEach(([open, close], b) => {
      let prev = open;
      for (let k = 0; k < 5; k++) {
        const c = open + ((close - open) * (k + 1)) / 5;
        bars.push(bar(OPEN + b * 5 + k, prev, Math.max(prev, c) + 0.05, Math.min(prev, c) - 0.05, c, b === 5 ? 200 : 100));
        prev = c;
      }
    });
    const results = replayLabProfile("lab-candle-5m", bars, true);
    assert.equal(results.length, 1);
    assert.equal(results[0]?.kind, "OR_BREAKOUT");
    assert.equal(results[0]?.direction, "LONG");
    assert.equal(results[0]?.exitReason, "TIME_EXIT_25M");
  });
});
