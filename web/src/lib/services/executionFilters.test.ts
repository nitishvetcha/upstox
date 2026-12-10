import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { executionBlockFor, midSpreadPct, COLLECTOR_FILTER_VERSION } from "./executionFilters.ts";

// IST is UTC+5:30. 2026-12-01 is a Tuesday.
const ist = (hhmm: string, day = "2026-12-01") => {
  const [h, m] = hhmm.split(":").map(Number) as [number, number];
  return new Date(Date.parse(`${day}T00:00:00Z`) + (h * 60 + m - 330) * 60_000);
};
const liquid = { oi: 50_000, volume: 20_000 };
const base = { label: "NIFTY", isCommodity: false, bid: 100, ask: 101, ...liquid, expiry: "2026-12-29", now: ist("11:00") };

describe("bid-ask spread", () => {
  it("measures the spread against the mid price", () => {
    assert.equal(Math.round(midSpreadPct(100, 103)! * 1000) / 1000, 0.03);
  });
  it("rejects a wide spread: 100/104 is 3.9% of mid, above the 2.5% execution gate", () => {
    const b = executionBlockFor({ ...base, bid: 100, ask: 104 });
    assert.equal(b?.code, "SPREAD_WIDE");
    assert.match(b?.message ?? "", /exceeds 2\.5%/);
  });
  it("allows a spread inside the 2.5% limit: 100/102 is 2.0% of mid", () => {
    assert.equal(executionBlockFor({ ...base, bid: 100, ask: 102 }), null);
  });
  it("rejects a contract with no bid or ask rather than assuming a spread", () => {
    assert.equal(executionBlockFor({ ...base, bid: null, ask: 101 })?.code, "SPREAD_WIDE");
  });
});

describe("liquidity", () => {
  it("rejects a thin index strike below the open-interest minimum", () => {
    assert.equal(executionBlockFor({ ...base, oi: 500 })?.code, "LIQUIDITY_LOW");
  });
  it("rejects a thin commodity strike below its volume minimum", () => {
    const b = executionBlockFor({ ...base, label: "GOLDM", isCommodity: true, now: ist("17:00"), volume: 10 });
    assert.equal(b?.code, "LIQUIDITY_LOW");
  });
});

describe("index session window", () => {
  it("09:20 is blocked: the opening noise is not an entry", () => {
    assert.equal(executionBlockFor({ ...base, now: ist("09:20") })?.code, "INDEX_OPEN_BLOCK");
  });
  it("09:25 onward is allowed", () => {
    assert.equal(executionBlockFor({ ...base, now: ist("09:25") }), null);
  });
  it("on the expiry day, 14:00 is blocked", () => {
    const b = executionBlockFor({ ...base, expiry: "2026-12-01", now: ist("14:00") });
    assert.equal(b?.code, "EXPIRY_DAY_LATE");
  });
  it("on the expiry day, 13:29 is still allowed", () => {
    assert.equal(executionBlockFor({ ...base, expiry: "2026-12-01", now: ist("13:29") }), null);
  });
  it("the late cut-off applies only on the expiry day itself", () => {
    assert.equal(executionBlockFor({ ...base, expiry: "2026-12-03", now: ist("14:00") }), null);
  });
});

describe("MCX window: 16:30–22:15 IST", () => {
  const mcx = { ...base, label: "GOLDM", isCommodity: true, oi: 5_000, volume: 500 };
  it("blocks the thin morning session", () => {
    assert.equal(executionBlockFor({ ...mcx, now: ist("11:00") })?.code, "MCX_WINDOW");
  });
  it("allows the evening window", () => {
    assert.equal(executionBlockFor({ ...mcx, now: ist("17:00") }), null);
  });
  it("entries from 22:14 still leave a full 45 minutes before the 23:15 square-off", () => {
    assert.equal(executionBlockFor({ ...mcx, now: ist("22:14") }), null);
  });
  it("22:15 onward is blocked: a 45-minute trade would run into the square-off", () => {
    assert.equal(executionBlockFor({ ...mcx, now: ist("22:15") })?.code, "MCX_WINDOW");
  });
});

describe("filter version", () => {
  it("is a stable, non-empty marker carried on collection results and /readiness", () => {
    assert.match(COLLECTOR_FILTER_VERSION, /^exec-v\d+/);
  });
});
