// Option-premium replay: expiry weekdays, the Black-Scholes premium, NSE charges, the strike choice, the stop-out path through
// simulateOptionSignal, and the NIFTY relative-strength gate.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Candle } from "../types.ts";
import { expiryOn, modelPremium, optionChargesRupees, simulateOptionSignal, strikeFor } from "./optionReplay.ts";
import { relativeStrengthOk, RS_LOOKBACK_BARS, niftyCloseByTime } from "./stocks.ts";
import type { LabSignal } from "./profiles.ts";

const bar = (hhmm: string, o: number, h: number, l: number, c: number): Candle => ({
  timestamp: `2026-12-08T${hhmm}:00+05:30`, open: o, high: h, low: l, close: c, volume: 0,
});

describe("expiryOn", () => {
  it("rolls to the next weekly expiry on or after the day: NIFTY Thursday, BANKNIFTY Wednesday", () => {
    // 2026-12-08 is a Tuesday.
    assert.equal(expiryOn("NIFTY", "2026-12-08"), "2026-12-10");
    assert.equal(expiryOn("BANKNIFTY", "2026-12-08"), "2026-12-09");
    assert.equal(expiryOn("NIFTY", "2026-12-10"), "2026-12-10", "the expiry day is its own expiry");
  });
});

describe("modelPremium", () => {
  it("a call gains value as the index rises and a put loses it", () => {
    const now = new Date("2026-12-08T10:00:00+05:30");
    const lo = modelPremium("NIFTY", 25000, 25000, "CE", now, "2026-12-10");
    const hi = modelPremium("NIFTY", 25100, 25000, "CE", now, "2026-12-10");
    assert.ok(hi > lo);
    assert.ok(modelPremium("NIFTY", 25100, 25000, "PE", now, "2026-12-10") < modelPremium("NIFTY", 25000, 25000, "PE", now, "2026-12-10"));
  });

  it("loses time value as the expiry nears, all else equal", () => {
    const early = modelPremium("NIFTY", 25000, 25000, "CE", new Date("2026-12-08T10:00:00+05:30"), "2026-12-10");
    const late = modelPremium("NIFTY", 25000, 25000, "CE", new Date("2026-12-10T09:30:00+05:30"), "2026-12-10");
    assert.ok(late < early);
  });
});

describe("strikeFor", () => {
  it("ATM is the nearest strike; 1-OTM is one step out of the money on each side", () => {
    assert.equal(strikeFor("NIFTY", 25037, "CE", "ATM"), 25050);
    assert.equal(strikeFor("NIFTY", 25037, "CE", "OTM1"), 25100);
    assert.equal(strikeFor("NIFTY", 25037, "PE", "OTM1"), 25000);
    assert.equal(strikeFor("BANKNIFTY", 52130, "PE", "ATM"), 52100);
  });
});

describe("optionChargesRupees", () => {
  it("charges more on a round trip than on a buy alone, and the STT falls only on the sell side", () => {
    const roundTrip = optionChargesRupees(100, 120, 75);
    assert.ok(roundTrip > 40, `brokerage alone is 40 rupees: got ${roundTrip}`);
    // A higher sell premium raises the STT, so the charge is larger.
    assert.ok(optionChargesRupees(100, 150, 75) > roundTrip);
  });
});

describe("simulateOptionSignal", () => {
  it("stops a long out at the premium stop when the index falls through it", () => {
    // A 5m bar at 10:00 closes at the signal price; the next bar drops the index 2% through the 25% premium stop.
    const session: Candle[] = [
      bar("10:00", 25000, 25010, 24990, 25000),
      bar("10:05", 25000, 25000, 24500, 24500),
    ];
    const signal: LabSignal = {
      profile: "lab-candle-5m", date: "2026-12-08", direction: "LONG", kind: "OR_BREAKOUT", patternName: "ORB_5M_BREAKOUT",
      signalTime: "2026-12-08T10:00:00+05:30", entry: 25000, stop: 24900, vwap: null, orbHigh: null, orbLow: null, reasons: [],
      score: 90, grade: "A+", scoreBreakdown: undefined,
    } as unknown as LabSignal;
    const trade = simulateOptionSignal(signal, session, "NIFTY", "ATM", true);
    assert.ok(trade, "a trade is opened and closed");
    assert.match(trade!.exitReason, /STOP_LOSS|TRAILING_SL|BREAKEVEN_STOP/);
    assert.ok(trade!.grossR <= -0.95, `a 25% stop is about -1R: got ${trade!.grossR}`);
    assert.ok(trade!.netR < trade!.grossR, "charges make the net R worse than the gross R");
  });
});

describe("relativeStrengthOk", () => {
  // Stock rises 2% over 60 minutes, NIFTY rises 1%: outperforms by 1%, above the 0.5% margin.
  // Five-minute bars from 10:00 IST; minute offsets are computed, so the clock rolls over correctly.
  const clock = (i: number) => { const m = 600 + i * 5; return `2026-12-08T${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}:00+05:30`; };
  const stock: Candle[] = Array.from({ length: RS_LOOKBACK_BARS + 1 }, (_, i) => ({
    timestamp: clock(i), open: 100, high: 100, low: 100, close: i === RS_LOOKBACK_BARS ? 102 : 100, volume: 1,
  }));
  const nifty = niftyCloseByTime(stock.map((b, i) => ({ ...b, close: i === RS_LOOKBACK_BARS ? 101 : 100 })));
  const last = RS_LOOKBACK_BARS;

  it("passes a long that beats NIFTY by the margin, and blocks a long that does not", () => {
    assert.equal(relativeStrengthOk(stock, last, nifty, "LONG"), true);
    const flat = niftyCloseByTime(stock.map((b) => ({ ...b, close: 100 })));
    assert.equal(relativeStrengthOk(stock, last, flat, "LONG"), true, "stock +2% vs NIFTY flat is still outperformance");
    const strong = niftyCloseByTime(stock.map((b, i) => ({ ...b, close: i === RS_LOOKBACK_BARS ? 101.9 : 100 })));
    assert.equal(relativeStrengthOk(stock, last, strong, "LONG"), false, "NIFTY +1.9% leaves less than the 0.5% margin");
  });

  it("blocks when NIFTY bars are missing, and when there is not a full lookback", () => {
    assert.equal(relativeStrengthOk(stock, last, new Map(), "LONG"), false);
    assert.equal(relativeStrengthOk(stock, RS_LOOKBACK_BARS - 1, nifty, "LONG"), false);
  });
});
