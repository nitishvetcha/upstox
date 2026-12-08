import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Candle } from "../types.ts";
import {
  replayStockIntraday, scanStockBar, sizeStock, stepStockPosition, stockChargeBreakdown, STOCK_MAX_OPEN, type StockBar, type StockPosition,
} from "./stocks.ts";
import { niftySideOf } from "./stocksLive.ts";
import { breakoutBars, istStamp } from "./testFixtures/stockBreakout.ts";

const long = (over: Partial<StockPosition> = {}): StockPosition => ({
  direction: "LONG", entry: 100, stop: 99, target: 102.2, riskPerShare: 1, atr: 0.5, peak: 100, stopKind: "INITIAL", ...over,
});
const bar = (ts: string, open: number, high: number, low: number, close: number): StockBar => ({ timestamp: ts, open, high, low, close });

describe("sizeStock", () => {
  it("caps the stop at 1.2% of price and keeps qty x stop within ₹5,000", () => {
    // ATR 2 on a 100 stock: the 1.2% cap (1.20) binds before the 1.0x ATR (2.00).
    const s = sizeStock(100, 2)!;
    assert.equal(s.riskPerShare, 1.2);
    assert.ok(s.quantity * s.riskPerShare <= 5_000, `risk ${s.quantity * s.riskPerShare}`);
    assert.equal(s.quantity, 4166);
  });

  it("uses the 1.0x ATR stop when it is inside the cap, and stops at the lab capital notional", () => {
    // ATR 0.2 on 1000: stop 0.2 (0.02%), risk cap would allow 25,000 shares; notional caps at 500 shares.
    const s = sizeStock(1000, 0.2)!;
    assert.equal(s.riskPerShare, 0.2);
    assert.equal(s.quantity, 500);
    assert.equal(sizeStock(1_000_000, 5), null, "one share already exceeds the lab capital");
  });
});

describe("scanStockBar", () => {
  it("fires a long breakout inside the 09:30-11:15 window with ATR stop and 2.2R target", () => {
    const bars = breakoutBars();
    const setup = scanStockBar(bars, bars.length - 1, () => true);
    assert.ok(setup, "a setup");
    assert.equal(setup.direction, "LONG");
    assert.ok(setup.score >= 75 && (setup.grade === "A" || setup.grade === "A+"), `score ${setup.score}`);
    assert.equal(setup.stop, Math.round((setup.entry - setup.atr) * 100) / 100);
    assert.ok(Math.abs(setup.target - (setup.entry + 2.2 * setup.riskPerShare)) < 0.02, `target ${setup.target}`);
    assert.ok(setup.quantity * setup.riskPerShare <= 5_000);
  });

  it("stays silent when NIFTY is not aligned on the same side of its VWAP", () => {
    const bars = breakoutBars();
    assert.equal(scanStockBar(bars, bars.length - 1, () => false), null);
  });

  it("stays silent outside the entry windows (11:15-13:30 IST)", () => {
    const bars = breakoutBars(9 * 60 + 45); // breakout at 11:35
    assert.equal(scanStockBar(bars, bars.length - 1, () => true), null);
  });

  it("stays silent below 1.8x relative volume", () => {
    const bars = breakoutBars();
    bars[bars.length - 1] = { ...bars[bars.length - 1]!, volume: 1500 };
    assert.equal(scanStockBar(bars, bars.length - 1, () => true), null);
  });
});

describe("stepStockPosition", () => {
  it("hits the 2.2R target and fills at the bar open when it gapped past the target", () => {
    const { exit } = stepStockPosition(long(), bar(istStamp(10 * 60), 102.5, 102.6, 102.4, 102.5));
    assert.deepEqual(exit, { reason: "TARGET", price: 102.5 });
  });

  it("moves the stop to entry at +1R, then trails 0.8x ATR behind the peak from +1.5R", () => {
    const at1R = stepStockPosition(long(), bar(istStamp(10 * 60), 100, 101, 100.2, 100.8));
    assert.equal(at1R.position.stop, 100, "breakeven");
    assert.equal(at1R.position.stopKind, "BREAKEVEN");
    const at15R = stepStockPosition(at1R.position, bar(istStamp(10 * 60 + 5), 100.8, 101.5, 100.9, 101.4));
    assert.equal(at15R.position.stop, 101.1, "peak 101.5 less 0.8 x 0.5 ATR");
    assert.equal(at15R.position.stopKind, "TRAIL");
    assert.equal(at15R.exit, null);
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

  it("never holds more than STOCK_MAX_OPEN positions at once across symbols", () => {
    const barsBySymbol = new Map<string, Candle[]>();
    for (let s = 0; s < 7; s++) barsBySymbol.set(`SYM${s}`, breakoutBars());
    const trades = replayStockIntraday(barsBySymbol);
    assert.ok(trades.length > 0, "trades replayed");
    for (const t of trades) {
      const concurrent = trades.filter((o) => o.signalTime <= t.signalTime && o.exitTime > t.signalTime).length;
      assert.ok(concurrent <= STOCK_MAX_OPEN, `${concurrent} open at ${t.signalTime}`);
    }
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
