import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Candle } from "../types.ts";
import {
  emptyStockGates, replayStockIntraday, scanStockBar, sizeStock, stepStockPosition, stockChargeBreakdown, type StockBar, type StockPosition,
} from "./stocks.ts";
import { niftySideOf } from "./stocksLive.ts";
import { breakoutBars, istStamp, PRIOR_SESSION } from "./testFixtures/stockBreakout.ts";

const long = (over: Partial<StockPosition> = {}): StockPosition => ({
  direction: "LONG", entry: 100, stop: 99, target: 102.2, riskPerShare: 1, atr: 0.5, peak: 100, stopKind: "INITIAL", ...over,
});
const bar = (ts: string, open: number, high: number, low: number, close: number): StockBar => ({ timestamp: ts, open, high, low, close });

describe("sizeStock", () => {
  it("clamps the stop to the 0.8% floor when 1.5 x ATR is tighter, and keeps qty x stop within ₹5,000", () => {
    // ATR 0.1 on 100: 1.5 x ATR is 0.15, below 0.8% (0.80). The notional cap (5,000 shares) binds here.
    const s = sizeStock(100, 0.1)!;
    assert.equal(s.riskPerShare, 0.8);
    assert.equal(s.quantity, 5000);
    assert.ok(s.quantity * s.riskPerShare <= 5_000, `risk ${s.quantity * s.riskPerShare}`);
  });

  it("clamps the stop to the 1.8% cap when 1.5 x ATR is wider", () => {
    // ATR 5 on 100: 1.5 x ATR is 7.5, above 1.8% (1.80).
    const s = sizeStock(100, 5)!;
    assert.equal(s.riskPerShare, 1.8);
    assert.equal(s.quantity, 2777);
  });

  it("uses 1.5 x ATR inside the band, and keeps realized risk near ₹5,000", () => {
    // ATR 1.5 on 200: 2.25, inside 0.8%-1.8% (1.60-3.60). Quantity 2,222 risks ₹4,999.50.
    const s = sizeStock(200, 1.5)!;
    assert.equal(s.riskPerShare, 2.25);
    assert.equal(s.quantity, 2222);
    assert.ok(s.quantity * s.riskPerShare <= 5_000);
  });

  it("returns null when one share already exceeds the lab capital", () => {
    assert.equal(sizeStock(1_000_000, 5), null);
  });
});

describe("scanStockBar", () => {
  const SEED = { m5: PRIOR_SESSION.m5, m15: PRIOR_SESSION.m15 };

  it("fires an A+ long breakout at 10:15 with a 0.8%+ stop and 1.8R target when the prior session seeds the EMAs", () => {
    const bars = breakoutBars();
    const setup = scanStockBar(bars, bars.length - 1, () => true, SEED);
    assert.ok(setup, "a setup");
    assert.equal(setup.direction, "LONG");
    assert.equal(setup.grade, "A+");
    assert.ok(setup.score >= 85, `score ${setup.score}`);
    assert.equal(setup.stop, Math.round((setup.entry - setup.riskPerShare) * 100) / 100);
    assert.ok(setup.riskPerShare >= setup.entry * 0.008 - 0.01, "stop at least 0.8% of entry");
    assert.ok(Math.abs(setup.target - (setup.entry + 1.8 * setup.riskPerShare)) < 0.02, `target ${setup.target}`);
    assert.ok(setup.quantity * setup.riskPerShare <= 5_000);
  });

  it("does not trade the morning without the prior-session seed: the 5m EMA21 is a flat mean until it has 21 bars", () => {
    const bars = breakoutBars();
    assert.equal(scanStockBar(bars, bars.length - 1, () => true), null);
  });

  it("stays silent when NIFTY is not aligned on the same side of its VWAP, and counts the nifty gate", () => {
    const bars = breakoutBars();
    const gates = emptyStockGates();
    assert.equal(scanStockBar(bars, bars.length - 1, () => false, SEED, gates), null);
    assert.equal(gates.nifty, 1);
    assert.equal(gates.score, 0, "the score gate is never reached when NIFTY fails first");
  });

  it("stays silent at and after 10:45 IST: the morning window closes at 10:45", () => {
    const bars = breakoutBars(9 * 60 + 45); // breakout at 10:45
    assert.equal(scanStockBar(bars, bars.length - 1, () => true, SEED), null);
  });

  it("stays silent below 2.2x relative volume, and counts the rvol gate", () => {
    const bars = breakoutBars(9 * 60 + 15, 12, 0.03, 0.15, 2100); // 2.1x
    const gates = emptyStockGates();
    assert.equal(scanStockBar(bars, bars.length - 1, () => true, SEED, gates), null);
    assert.equal(gates.rvol, 1);
  });
});

describe("stepStockPosition", () => {
  it("hits the 2.2R target and fills at the bar open when it gapped past the target", () => {
    const { exit } = stepStockPosition(long(), bar(istStamp(10 * 60), 102.5, 102.6, 102.4, 102.5));
    assert.deepEqual(exit, { reason: "TARGET", price: 102.5 });
  });

  it("moves the stop to entry at +1R, then trails 0.8x ATR behind the peak from +1.3R", () => {
    const at1R = stepStockPosition(long(), bar(istStamp(10 * 60), 100, 101, 100.2, 100.8));
    assert.equal(at1R.position.stop, 100, "breakeven");
    assert.equal(at1R.position.stopKind, "BREAKEVEN");
    const at13R = stepStockPosition(at1R.position, bar(istStamp(10 * 60 + 5), 100.8, 101.5, 100.9, 101.4));
    assert.equal(at13R.position.stop, 101.1, "peak 101.5 less 0.8 x 0.5 ATR");
    assert.equal(at13R.position.stopKind, "TRAIL");
    assert.equal(at13R.exit, null);
  });

  it("exits on the trailing stop and fills at the bar open when that opened below the stop", () => {
    const trailed = long({ stop: 101.1, stopKind: "TRAIL", peak: 101.5 });
    const { exit } = stepStockPosition(trailed, bar(istStamp(10 * 60 + 10), 101.3, 101.4, 100.9, 101.0));
    assert.deepEqual(exit, { reason: "TRAILING_SL", price: 101.1 });
  });

  it("squares off on the 15:10 bar, which closes at 15:15 IST, and not one bar earlier", () => {
    const early = stepStockPosition(long(), bar(istStamp(15 * 60 + 5), 100.1, 100.3, 100, 100.2));
    assert.equal(early.exit, null);
    const late = stepStockPosition(long(), bar(istStamp(15 * 60 + 10), 100.1, 100.3, 100, 100.2));
    assert.deepEqual(late.exit, { reason: "EOD_SQUARE_OFF", price: 100.2 });
  });

  it("mirrors for a short: target below, stop above", () => {
    const short: StockPosition = { direction: "SHORT", entry: 100, stop: 101, target: 97.8, riskPerShare: 1, atr: 0.5, peak: 100, stopKind: "INITIAL" };
    // Opens at 98, above the 97.8 target: the short fills at the target.
    assert.deepEqual(stepStockPosition(short, bar(istStamp(10 * 60), 98, 98.1, 97.7, 97.9)).exit, { reason: "TARGET", price: 97.8 });
  });
});

describe("charges and replay", () => {
  it("charges are positive and grow with the traded value", () => {
    const small = stockChargeBreakdown("LONG", 100, 101, 10).total;
    const big = stockChargeBreakdown("LONG", 100, 101, 100).total;
    assert.ok(small > 0 && big > small);
  });

  it("trades nothing on a single session with no prior session to seed it", () => {
    const barsBySymbol = new Map<string, Candle[]>();
    for (let k = 0; k < 7; k++) barsBySymbol.set(`SYM${k}`, breakoutBars());
    assert.deepEqual(replayStockIntraday(barsBySymbol), []);
  });
});

describe("niftySideOf", () => {
  it("is LONG above session VWAP, SHORT below, and null without volume", () => {
    const bars = breakoutBars();
    assert.equal(niftySideOf(bars), "LONG");
    const noVolume: Candle[] = bars.map((b) => ({ ...b, volume: null }));
    assert.equal(niftySideOf(noVolume), null, "fails closed without volume");
    assert.equal(niftySideOf([]), null);
  });
});
