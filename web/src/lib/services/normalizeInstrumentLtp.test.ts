import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { normalizeInstrumentLtp } from "./upstoxMarket.ts";

const KEY = "NSE_INDEX|India VIX";
const T = Date.parse("2026-12-11T04:00:00Z");

describe("normalizeInstrumentLtp (live India VIX quote)", () => {
  it("reads last_price and the trade time under the instrument_token key", () => {
    const data = { "NSE_INDEX:India VIX": { instrument_token: KEY, last_price: 14.25, last_trade_time: T } };
    assert.deepEqual(normalizeInstrumentLtp(data, KEY), { ltp: 14.25, lastTradeTime: new Date(T).toISOString() });
  });

  it("matches the response key written with ':' when instrument_token is absent", () => {
    const data = { "NSE_INDEX:India VIX": { last_price: 16 } };
    assert.deepEqual(normalizeInstrumentLtp(data, KEY), { ltp: 16, lastTradeTime: null });
  });

  it("returns null when the instrument is missing or has no usable price", () => {
    assert.equal(normalizeInstrumentLtp({ "NSE_INDEX:Nifty 50": { instrument_token: "NSE_INDEX|Nifty 50", last_price: 2000 } }, KEY), null);
    assert.equal(normalizeInstrumentLtp({ "NSE_INDEX:India VIX": { instrument_token: KEY, last_price: 0 } }, KEY), null);
    assert.equal(normalizeInstrumentLtp(null, KEY), null);
  });

  it("drops an implausible trade time rather than treating it as fresh", () => {
    const data = { "NSE_INDEX:India VIX": { instrument_token: KEY, last_price: 14, last_trade_time: 1000 } };
    assert.equal(normalizeInstrumentLtp(data, KEY)?.lastTradeTime, null);
  });
});
