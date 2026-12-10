// Option-premium replay: expiry weekdays, the Black-Scholes premium, NSE charges, the strike choice, the stop-out path through
// simulateOptionSignal.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Candle } from "../types.ts";
import { expiryOn, modelPremium, optionChargesRupees, simulateOptionSignal, strikeFor } from "./optionReplay.ts";
import type { LabSignal } from "./profiles.ts";

const bar = (hhmm: string, o: number, h: number, l: number, c: number): Candle => ({
  timestamp: `2026-12-08T${hhmm}:00+05:30`, open: o, high: h, low: l, close: c, volume: 0,
});

describe("expiryOn", () => {
  it("follows the dated NSE calendar: NIFTY weekly Tuesday from 2025-09-01; BANKNIFTY monthly (last Tuesday) after 2024-11-13", () => {
    // 2026-12-08 is a Tuesday: NIFTY's weekly expiry is that day. BANKNIFTY has no weekly, so its expiry is the last Tuesday, 29 Dec.
    assert.equal(expiryOn("NIFTY", "2026-12-08"), "2026-12-08", "the expiry day is its own expiry");
    assert.equal(expiryOn("NIFTY", "2026-12-10"), "2026-12-15", "a Thursday rolls to the next Tuesday");
    assert.equal(expiryOn("BANKNIFTY", "2026-12-08"), "2026-12-29");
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
