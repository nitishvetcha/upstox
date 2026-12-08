import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Candle } from "../types.ts";
import { istMinute, resampleSessions } from "./bars.ts";
import { scanCandle5m as scanCandleWithDaily } from "./candle5m.ts";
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

// The opening range (09:15-09:25 bars) plus a warm-up that drifts up to 100.4 by 09:55, so the 15m trend (htf.ts) has three
// closed buckets before a 10:00 signal. Every warm-up close stays under the 100.5 opening-range high.
const OR_BARS = [
  bar(OPEN, 100, 100.5, 99.5, 100, 1000),
  bar(OPEN + 5, 100, 100.2, 98.8, 99, 1000),
  bar(OPEN + 10, 99.1, 100.4, 99, 100.2, 1000),
];
const WARM_UP = [100.2, 100.25, 100.3, 100.3, 100.35, 100.4].map((c, k) => bar(OPEN + 15 + k * 5, c - 0.05, c + 0.1, c - 0.1, c, 1000));
const BREAK_START = OPEN + 15 + WARM_UP.length * 5; // 10:00

// Oscillating closes with a slow net rise: RSI stays under the exhaustion cap and the 15m EMA points up (the htf filter).
const drift = (i: number) => 100 + 0.03 * i + (i % 2 === 0 ? 0.1 : -0.1);

// The fixtures' opening range is 1.7 points wide (98.8 to 100.5): 0.68x this daily ATR, inside the 0.35x-1.20x band.
const OR_DAILY = { priorHigh: 0, priorLow: 1e9, atr14: 2.5 };
const scanCandle5m = (session: Candle[]) => scanCandleWithDaily(session, OR_DAILY);

describe("scanCandle5m", () => {
  it("needs the opening range between 0.35x and 1.20x the daily ATR(14), and no signal without that context", () => {
    const session = [...OR_BARS, ...WARM_UP, bar(BREAK_START, 100.3, 101.6, 100.2, 101.4, 2000), bar(BREAK_START + 5, 100.6, 101.4, 100.5, 101.2, 2000)];
    const orRange = 100.5 - 98.8;
    const withAtr = (atr14: number) => scanCandleWithDaily(session, { priorHigh: 0, priorLow: 1e9, atr14 }).filter((s) => s.kind === "OR_BREAKOUT");
    assert.equal(withAtr(2.5).length, 1, "0.68x the ATR is inside the band");
    assert.deepEqual(withAtr(orRange / 1.25), [], "1.25x the ATR is above the 1.20x ceiling");
    assert.deepEqual(withAtr(orRange / 0.3), [], "0.3x the ATR is below the 0.35x floor");
    assert.deepEqual(scanCandleWithDaily(session, null), [], "no daily context: the width cannot be checked");
  });

  it("fires one long on the first pullback to the opening-range high after the breakout, never on the breakout bar", () => {
    // Opening range high 100.5. The 10:00 bar closes at 101.4 on 2x volume: it arms the long. The 10:05 bar pulls back to the
    // range edge (low 100.5, inside 0.25 ATR of it), then closes bullish above it on volume. The stop sits at the pullback low.
    const breakOut = bar(BREAK_START, 100.3, 101.6, 100.2, 101.4, 2000);
    const pullback = bar(BREAK_START + 5, 100.6, 101.4, 100.5, 101.2, 2000);
    assert.deepEqual(scanCandle5m([...OR_BARS, ...WARM_UP, breakOut]).filter((s) => s.kind === "OR_BREAKOUT"), [], "the breakout bar alone does not fire");
    const [sig] = scanCandle5m([...OR_BARS, ...WARM_UP, breakOut, pullback]);
    assert.equal(sig?.kind, "OR_BREAKOUT");
    assert.equal(sig?.direction, "LONG");
    assert.equal(sig?.stop, 100.5, "structural stop at the pullback low");
    assert.equal(sig?.signalTime, pullback.timestamp);
    assert.equal(profileOf({ strategyProfile: sig?.profile }), "lab-candle-5m");
  });

  it("lapses the breakout when no pullback comes within six bars", () => {
    const breakOut = bar(BREAK_START, 100.3, 101.6, 100.2, 101.4, 2000);
    const runaway = Array.from({ length: 7 }, (_, k) => bar(BREAK_START + 5 + k * 5, 101.6 + k * 0.1, 101.9 + k * 0.1, 101.5 + k * 0.1, 101.8 + k * 0.1, 2000));
    assert.equal(scanCandle5m([...OR_BARS, ...WARM_UP, breakOut, ...runaway]).filter((s) => s.kind === "OR_BREAKOUT").length, 0);
  });

  it("rejects an opening-range breakout that is already extended past the anti-chase distance", () => {
    // Same shape, but the close sits 3 points above the range: beyond 1.5 ATR of the boundary.
    const session = [...OR_BARS, ...WARM_UP, bar(BREAK_START, 101.5, 104.2, 101.4, 103.5, 2000)];
    assert.equal(scanCandle5m(session).filter((s) => s.kind === "OR_BREAKOUT").length, 0);
  });

  it("opens no new 5-minute entry at or after 13:30 IST, but still fires a pullback one bar before the cutoff", () => {
    const pulledBackAt = (breakMinute: number) => [
      ...OR_BARS, ...WARM_UP, bar(breakMinute, 100.3, 101.6, 100.2, 101.4, 2000), bar(breakMinute + 5, 100.6, 101.4, 100.5, 101.2, 2000),
    ];
    assert.equal(scanCandle5m(pulledBackAt(13 * 60 + 20)).filter((s) => s.kind === "OR_BREAKOUT").length, 1);
    assert.deepEqual(scanCandle5m(pulledBackAt(13 * 60 + 30)).filter((s) => s.kind === "OR_BREAKOUT"), []);
  });

  it("does not block a 09:30-10:00 long while the 15m trend is still warming up", () => {
    // Only the opening range and one warm-up bar: fewer than three 15m buckets have closed, so htfPasses lets the setup through.
    const session = [...OR_BARS, WARM_UP[0]!, bar(OPEN + 30, 100.3, 101.6, 100.2, 101.4, 2000), bar(OPEN + 35, 100.5, 101.4, 100.5, 101.3, 2000)];
    assert.ok(scanCandle5m(session).some((s) => s.direction === "LONG" && istMinute(s.signalTime) < 10 * 60), "a 09:30-10:00 long fires");
  });

  it("never fires the removed VWAP engulfing pattern, even on a textbook engulfing bar with 2x volume", () => {
    const session: Candle[] = [];
    for (let i = 0; i < 18; i++) session.push(bar(OPEN + i * 5, 100, 101, 99, drift(i), 100));
    session.push(bar(OPEN + 90, 100.5, 101, 99, 100, 100));
    session.push(bar(OPEN + 95, 99.9, 100.9, 99.5, 100.8, 200));
    assert.equal(scanCandle5m(session).filter((s) => s.patternName === "VWAP_ENGULFING_5M").length, 0);
  });

  it("takes only A+ (score >= 85) between 10:00 and 11:00 IST: every signal in that hour clears the bar", () => {
    const session = [...OR_BARS, ...WARM_UP, bar(BREAK_START, 100.3, 101.6, 100.2, 101.4, 2000), bar(BREAK_START + 5, 100.6, 101.4, 100.5, 101.2, 2000)];
    for (const s of scanCandle5m(session)) {
      if (istMinute(s.signalTime) >= 10 * 60 && istMinute(s.signalTime) < 11 * 60) assert.ok((s.score ?? 0) >= 85, `score ${s.score}`);
    }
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

  it("time-exits the candle profile at 25 minutes and the trend-pullback profile at 45 minutes", () => {
    const flat = (n: number, step: number) => after(Array.from({ length: n }, () => [100.5, 99.5, 100.3] as [number, number, number]), step);
    const candle = simulateLabSignal(signal("lab-candle-5m"), flat(6, 5), 5, true);
    assert.equal(candle?.exitReason, "TIME_EXIT_25M");
    assert.equal(candle?.minutesHeld, 25);
    const pullback = simulateLabSignal(signal("lab-scalp-2m"), flat(9, 5), 5, true);
    assert.equal(pullback?.exitReason, "TIME_EXIT_45M");
    assert.equal(pullback?.minutesHeld, 45);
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
    assert.equal(intradayTimeExit(lab("lab-scalp-2m"), at(44)), null, "pullback: 44 minutes is still inside the hold");
    assert.equal(intradayTimeExit(lab("lab-scalp-2m"), at(45)), "TIME_EXIT_45M");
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
    // Five-minute closes: the opening range tops out near 100.35, quiet buckets carry the 15m trend through 09:55 (htf.ts), then a
    // 0.8-point break to 100.8 at 10:00 on 2x volume. The 1-minute bars move evenly inside each bucket; the stop at ~99.95 is never touched.
    // The breakout bucket (10:00) arms the long; the 10:05 bucket pulls back to the range edge (low ~100.3) and the 10:10 bucket
    // closes above the breakout high, so the entry is the first pullback confirmation (10:10), not the breakout.
    const buckets: [number, number][] = [
      [100, 100], [100, 100.3], [100.3, 100], [100, 100.3], [100.3, 100],
      [100, 100.2], [100.2, 100.1], [100.1, 100.2], [100.2, 100.1],
      [100.1, 100.8],
      [100.8, 100.45],
      [100.45, 101.0],
      ...Array.from({ length: 9 }, (): [number, number] => [101.0, 101.0]),
    ];
    const bars: Candle[] = [];
    buckets.forEach(([open, close], b) => {
      let prev = open;
      for (let k = 0; k < 5; k++) {
        const c = open + ((close - open) * (k + 1)) / 5;
        bars.push(bar(OPEN + b * 5 + k, prev, Math.max(prev, c) + 0.05, Math.min(prev, c) - 0.05, c, b === 9 || b === 11 ? 200 : 100));
        prev = c;
      }
    });
    // Fifteen flat sessions before the test day give the candle lane its daily ATR (0.5 points: the 0.4-point opening range fits).
    // Flat bars never break the range, so they add no trades.
    const priorDays: Candle[] = Array.from({ length: 15 }, (_, d) => Array.from({ length: 30 }, (_, k) => {
      const m = OPEN + k;
      const day = `2026-11-${String(10 + d).padStart(2, "0")}`;
      return { timestamp: `${day}T${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}:00+05:30`, open: 100, high: 100.25, low: 99.75, close: 100, volume: 100 };
    })).flat();
    const results = replayLabProfile("lab-candle-5m", [...priorDays, ...bars], true);
    // The ORB armed on the breakout bucket takes the move: its first pullback (10:10) is the entry, and the inside-bar break
    // on the same bucket is skipped. One open trade per underlying per profile.
    assert.equal(results.length, 1);
    assert.equal(results[0]?.kind, "OR_BREAKOUT");
  });
});
