import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { decide, evaluateSetup, oneLotRiskLine, type LiveSetup } from "./decision.ts";

const at = (ist: string) => new Date(`2026-12-16T${ist}:00+05:30`); // a Wednesday
const setup = (now: Date, over: Partial<LiveSetup> = {}): LiveSetup => ({
  lane: "EXEC_V1", underlying: "NIFTY", strike: 25100, optionType: "CE", expiry: "2026-12-29", instrumentKey: "NSE_FO|1", grade: "A", score: 80,
  entry: 100, stop: 70, target1: 160, lotSize: 65, maxEntry: 104, ltp: 101, spreadPct: 0.5,
  quoteAt: now.toISOString(), scannedAt: now.toISOString(), dataLive: true, ...over,
});
const run = (now: Date, over: Partial<LiveSetup> = {}, lockedOut: boolean | null = false) =>
  decide([setup(now, over)], { now, lockedOut }, now.toISOString());

describe("decision: BUY / WAIT / NO TRADE", () => {
  const now = at("11:00");
  it("a clean A setup inside the entry time is BUY", () => {
    const d = run(now);
    assert.equal(d.state, "BUY");
    assert.equal(d.pick?.validUntil, "14:15");
    assert.equal(d.indexes.find((r) => r.index === "NIFTY")?.status, "BUY");
  });
  // Each of these used to turn the top box green.
  for (const [name, over, state] of [
    ["grade B", { grade: "B" }, "NO_TRADE"],
    ["price above max entry", { ltp: 105 }, "WAIT"],
    ["spread between 1.2% and 2.5%", { spreadPct: 2 }, "WAIT"],
    ["a wide spread", { spreadPct: 4 }, "NO_TRADE"],
    ["a quote with no book", { spreadPct: null }, "NO_TRADE"],
    ["price at the stop", { ltp: 70 }, "NO_TRADE"],
    ["data that is not live", { dataLive: false }, "NO_TRADE"],
    ["a 3-minute-old scan with a fresh quote", { scannedAt: at("10:57").toISOString() }, "NO_TRADE"],
    ["yesterday's scan with a fresh quote", { scannedAt: "2026-12-15T03:32:00.000Z" }, "NO_TRADE"],
    ["a scan still running", { scannedAt: null }, "NO_TRADE"],
    ["SENSEX", { underlying: "SENSEX" }, "NO_TRADE"],
    ["a setup Exec-V1's own final check refuses", { strategyBlock: "Exec-V1's final check says no: event risk" }, "NO_TRADE"],
    ["CRUDEOIL", { underlying: "CRUDEOIL" }, "NO_TRADE"],
  ] as const) it(`${name} is never BUY`, () => assert.equal(run(now, over).state, state));

  it("shows the rupee loss at the stop and says when it is above the per-trade limit", () => {
    const s = { ltp: 72, stop: 43.5, lotSize: 65 };
    assert.deepEqual(oneLotRiskLine(s, 375), {
      over: true,
      text: "1 lot costs ₹4,680 and loses about ₹1,853 at the stop, before charges. This is above your own limit of ₹375 per trade.",
    });
    assert.equal(oneLotRiskLine(s, 5_000)?.over, false);
    assert.equal(oneLotRiskLine({ ...s, ltp: null }, 375), null);
  });
  it("the daily loss lockout, and an unknown lockout, block", () => {
    assert.match(run(now, {}, true).reason, /loss limit/);
    assert.equal(run(now, {}, null).state, "NO_TRADE");
  });
  it("entry times hold to the minute, per lane", () => {
    for (const [t, lane, buy] of [
      ["09:44", "EXEC_V1", false], ["09:45", "EXEC_V1", true], ["14:14", "EXEC_V1", true], ["14:15", "EXEC_V1", false],
      ["13:29", "OPTION_RUNNER", false], ["13:30", "OPTION_RUNNER", true], ["14:39", "OPTION_RUNNER", true], ["14:40", "OPTION_RUNNER", false],
    ] as const) {
      const n = at(t);
      assert.equal(evaluateSetup(setup(n, { lane, signalAt: n.toISOString() }), { now: n, lockedOut: false }).verdict.buy, buy, `${lane} ${t}`);
    }
  });
  it("expiry day stops at 11:30", () => {
    const e = { expiry: "2026-12-16" };
    assert.equal(run(at("11:29"), e).state, "BUY");
    assert.equal(run(at("11:30"), e).state, "NO_TRADE");
  });
  it("a runner signal over 30 minutes old is not BUY", () => {
    const n = at("14:10");
    assert.equal(run(n, { lane: "OPTION_RUNNER", signalAt: at("13:39").toISOString() }).state, "NO_TRADE");
    assert.equal(run(n, { lane: "OPTION_RUNNER", signalAt: at("13:45").toISOString() }).state, "BUY");
  });
  it("a BUY outranks a higher-graded WAIT, and an empty list says why", () => {
    const d = decide([setup(now, { grade: "A+", ltp: 110 }), setup(now, { underlying: "BANKNIFTY" })], { now, lockedOut: false }, now.toISOString());
    assert.equal(d.pick?.setup.underlying, "BANKNIFTY");
    assert.match(decide([], { now, lockedOut: false }, now.toISOString()).reason, /No A or A\+ setup/);
    const shut = at("16:00");
    assert.match(decide([], { now: shut, lockedOut: false }, shut.toISOString()).reason, /closed/);
  });
});
