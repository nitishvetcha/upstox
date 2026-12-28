import test from "node:test";
import assert from "node:assert/strict";
import { actionVerdict, realMoneyEligibility, type VerdictInput } from "./actionVerdict.ts";

const base: VerdictInput = {
  lane: "EXEC_V1",
  underlying: "NIFTY",
  conviction: "A+",
  fill: "Prime",
  ltp: 100,
  maxEntry: 110,
  lockedOut: false,
};
const v = (over: Partial<VerdictInput>) => actionVerdict({ ...base, ...over });

test("all six verdict states resolve from the matrix", () => {
  assert.equal(v({}).state, "BUY");
  assert.equal(v({ ltp: 120 }).state, "ABOVE_MAX_ENTRY");
  assert.equal(v({ fill: "Standard" }).state, "SPREAD_WAIT");
  assert.equal(v({ conviction: "B", fill: "Prime" }).state, "LOW_CONVICTION");
  assert.equal(v({ fill: "Rejected" }).state, "BLOCKED");
  assert.equal(v({ lane: "CANDLE_5M" }).state, "PAPER_ONLY");
});

test("BUY carries the exact line and sends to Telegram", () => {
  const b = v({});
  assert.equal(b.headline, "🟢 ACTIONABLE · BUY (1 LOT)");
  assert.equal(b.tone, "green");
  assert.equal(b.buy, true);
  assert.equal(b.sendTelegram, true);
});

test("sendTelegram is true only for grade A or A+ with a Prime or Standard fill (green and blue)", () => {
  assert.equal(v({ ltp: 120 }).sendTelegram, true); // blue: above max entry
  assert.equal(v({ fill: "Standard" }).sendTelegram, true); // blue: spread / quote
  assert.equal(v({ conviction: "B" }).sendTelegram, false); // yellow
  assert.equal(v({ conviction: "C", fill: "Standard" }).sendTelegram, false); // yellow
  assert.equal(v({ fill: "Rejected" }).sendTelegram, false); // red
  assert.equal(v({ lockedOut: true }).sendTelegram, false); // red: breaker
  assert.equal(v({ lane: "CANDLE_5M" }).sendTelegram, false); // paper
});

test("every headline is the exact line the spec names", () => {
  assert.equal(v({ ltp: 120 }).headline, "🔵 NOT ACTIONABLE · WAIT (ABOVE MAX ENTRY)");
  assert.equal(v({ fill: "Standard" }).headline, "🔵 NOT ACTIONABLE · WAIT (SPREAD / QUOTE)");
  assert.equal(v({ conviction: "B" }).headline, "🟡 NOT ACTIONABLE · SKIP (LOW CONVICTION)");
  assert.equal(v({ fill: "Rejected" }).headline, "🔴 DO NOT BUY · BLOCKED");
  assert.equal(v({ lane: "CANDLE_5M" }).headline, "⚪ PAPER / RESEARCH ONLY · DO NOT BUY REAL MONEY");
});

test("A and A+ both qualify for BUY; B and C never do", () => {
  assert.equal(v({ conviction: "A" }).state, "BUY");
  assert.equal(v({ conviction: "C", fill: "Prime" }).state, "LOW_CONVICTION");
  assert.equal(v({ conviction: null, fill: "Prime" }).state, "LOW_CONVICTION");
});

test("LTP exactly at Max Entry is still BUY; one paisa above is ABOVE_MAX_ENTRY", () => {
  assert.equal(v({ ltp: 110, maxEntry: 110 }).state, "BUY");
  assert.equal(v({ ltp: 110.01, maxEntry: 110 }).state, "ABOVE_MAX_ENTRY");
});

test("missing live LTP or Max Entry waits, never buys", () => {
  assert.equal(v({ ltp: null }).state, "NO_LIVE_PRICE");
  assert.equal(v({ maxEntry: null }).state, "NO_LIVE_PRICE");
  assert.equal(v({ ltp: Number.NaN }).state, "NO_LIVE_PRICE");
  assert.equal(v({ ltp: null }).buy, false);
});

test("a Rejected fill blocks at any conviction", () => {
  for (const conviction of ["A+", "A", "B", "C"]) {
    assert.equal(v({ conviction, fill: "Rejected" }).state, "BLOCKED", conviction);
  }
});

test("missing fill grade fails closed", () => {
  assert.equal(v({ fill: null }).state, "BLOCKED");
});

test("daily lockout blocks, and unknown breaker status also blocks", () => {
  assert.equal(v({ lockedOut: true }).state, "BLOCKED");
  assert.equal(v({ lockedOut: null }).state, "BLOCKED");
  assert.equal(v({ lockedOut: undefined }).state, "BLOCKED");
  assert.match(v({ lockedOut: null }).reason, /unknown/);
});

test("lockout outranks the price check", () => {
  assert.equal(v({ lockedOut: true, ltp: 120 }).state, "BLOCKED");
});

test("paper-only lanes never reach a BUY, whatever the grades", () => {
  assert.equal(v({ lane: "CANDLE_5M" }).headline, "⚪ PAPER / RESEARCH ONLY · DO NOT BUY REAL MONEY");
  assert.equal(v({ lane: "RESEARCH_STOCK" }).state, "PAPER_ONLY");
  assert.equal(v({ lane: "MCX", underlying: "CRUDEOIL" }).state, "PAPER_ONLY");
  assert.equal(v({ lane: "MULTI_LEG" }).state, "PAPER_ONLY");
  assert.equal(v({ lane: "CANDLE_5M" }).buy, false);
});

test("an index outside the real-money list is paper only", () => {
  assert.equal(v({ underlying: "SENSEX" }).state, "PAPER_ONLY");
});

test("option runner on the three live indexes is eligible; the candle lab is not", () => {
  assert.equal(realMoneyEligibility("OPTION_RUNNER", "BANKNIFTY").eligible, true);
  assert.equal(realMoneyEligibility("OPTION_RUNNER", "finnifty").eligible, true);
  assert.equal(realMoneyEligibility("CANDLE_5M", "NIFTY").eligible, false);
});

test("eligibility is checked before lockout: paper lanes say paper even when locked", () => {
  assert.equal(v({ lane: "CANDLE_5M", lockedOut: true }).state, "PAPER_ONLY");
});

test("Exec-V1 is paper only unless EXEC_V1_REAL_MONEY=on", () => {
  const prev = process.env.EXEC_V1_REAL_MONEY;
  delete process.env.EXEC_V1_REAL_MONEY;
  try {
    const v = actionVerdict({ lane: "EXEC_V1", underlying: "NIFTY", conviction: "A+", fill: "Prime", ltp: 100, maxEntry: 110, lockedOut: false });
    assert.equal(v.state, "PAPER_ONLY");
    assert.equal(v.buy, false);
    assert.equal(v.sendTelegram, false);
    assert.equal(actionVerdict({ lane: "OPTION_RUNNER", underlying: "NIFTY", conviction: "A+", fill: "Prime", ltp: 100, maxEntry: 110, lockedOut: false }).buy, true, "Option Runner is unchanged");
  } finally {
    if (prev === undefined) delete process.env.EXEC_V1_REAL_MONEY;
    else process.env.EXEC_V1_REAL_MONEY = prev;
  }
});
