import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { intradayEntryWindowOpen, intradayQualityLine, longCandidateGate, niftyIntradayTrend, timeOfDayRvol } from "./intradayGuards.ts";

// IST is UTC+5:30. 2026-12-01 is a Tuesday.
const ist = (hhmm: string) => {
  const [h, m] = hhmm.split(":").map(Number) as [number, number];
  const utcMin = h * 60 + m - 330;
  return new Date(Date.UTC(2026, 11, 1, 0, 0) + utcMin * 60_000);
};

describe("intraday entry window 09:30–14:15 IST", () => {
  it("rejects 09:20: the erratic opening range is not a fresh entry", () => {
    assert.equal(intradayEntryWindowOpen(ist("09:20")), false);
  });
  it("allows 10:15", () => {
    assert.equal(intradayEntryWindowOpen(ist("10:15")), true);
  });
  it("rejects 14:30: too close to the 15:15 square-off", () => {
    assert.equal(intradayEntryWindowOpen(ist("14:30")), false);
  });
  it("includes 09:30 and 14:14, excludes 14:15", () => {
    assert.equal(intradayEntryWindowOpen(ist("09:30")), true);
    assert.equal(intradayEntryWindowOpen(ist("14:14")), true);
    assert.equal(intradayEntryWindowOpen(ist("14:15")), false);
  });
});

describe("NIFTY 50 intraday regime", () => {
  it("suppresses long picks when NIFTY is down more than 0.75%", () => {
    const t = niftyIntradayTrend(-0.8, 22000, null);
    assert.equal(t.blocksLongs, true);
    assert.equal(t.trend, "BEARISH");
    assert.match(t.reason, /-0\.8% on the day/);
  });
  it("a fall of exactly 0.75% does not block", () => {
    assert.equal(niftyIntradayTrend(-0.75, 22000, null).blocksLongs, false);
  });
  it("suppresses long picks when NIFTY trades below its intraday VWAP", () => {
    const t = niftyIntradayTrend(0.2, 22000, 22100);
    assert.equal(t.blocksLongs, true);
    assert.equal(t.aboveVwap, false);
    assert.match(t.reason, /below intraday VWAP/);
  });
  it("a missing NIFTY VWAP does not block on its own, and is reported as unknown", () => {
    const t = niftyIntradayTrend(0.3, 22000, null);
    assert.equal(t.blocksLongs, false);
    assert.equal(t.aboveVwap, null);
    assert.equal(t.trend, "BULLISH");
  });
});

describe("long candidate gate: VWAP, opening range and relative volume", () => {
  const good = { ltp: 105, vwap: 102, orbHigh: 104, rvol: 2.1 };
  it("passes a stock above VWAP and the opening-range high with RVOL 2.1×", () => {
    assert.deepEqual(longCandidateGate(good), { pass: true, failures: [] });
  });
  it("rejects a stock below VWAP", () => {
    assert.match(longCandidateGate({ ...good, ltp: 101 }).failures.join(), /not above intraday VWAP/);
  });
  it("rejects a stock inside the opening range (not above the ORB high)", () => {
    assert.match(longCandidateGate({ ...good, ltp: 103.5 }).failures.join(), /not above opening-range high/);
  });
  it("rejects low relative volume (1.2× against the 1.5× floor)", () => {
    assert.match(longCandidateGate({ ...good, rvol: 1.2 }).failures.join(), /RVOL 1\.2× below 1\.5×/);
  });
  it("fails closed when any input is missing", () => {
    assert.equal(longCandidateGate({ ...good, vwap: null }).pass, false);
    assert.equal(longCandidateGate({ ...good, orbHigh: null }).pass, false);
    assert.equal(longCandidateGate({ ...good, rvol: null }).pass, false);
  });
});

describe("time-of-day relative volume", () => {
  it("compares volume so far with the pace expected at this time of day", () => {
    // 10:15 IST is 60 of 375 session minutes, so 16% of an average day should have traded.
    const rvol = timeOfDayRvol(320_000, 1_000_000, ist("10:15"));
    assert.equal(rvol, 2);
  });
  it("is unknown without a volume or an average", () => {
    assert.equal(timeOfDayRvol(0, 1_000_000, ist("10:15")), null);
    assert.equal(timeOfDayRvol(100, null, ist("10:15")), null);
  });
});

describe("why-this-pick line", () => {
  it("reads like the card example", () => {
    assert.equal(intradayQualityLine({ rvol: 2.1, nifty: "BULLISH" }), "Above VWAP & ORB High · RVOL 2.1× · Nifty Bullish");
  });
});
