import test from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { DecisionPanel } from "./DecisionPanel.tsx";
import { decide, type LiveSetup } from "../../lib/recommendations/decision.ts";
// These cards test the Exec-V1 BUY path, which is off live by default (actionVerdict.ts).
process.env.EXEC_V1_REAL_MONEY ??= "on";

const now = new Date("2026-12-16T14:00:00+05:30");
const at = now.toISOString();
const setup = (over: Partial<LiveSetup> = {}): LiveSetup => ({
  lane: "EXEC_V1", underlying: "NIFTY", strike: 25100, optionType: "CE", expiry: "2026-12-29", instrumentKey: "k", grade: "A", score: 80, entry: 100, stop: 70,
  target1: 160, lotSize: 65, maxEntry: 104, ltp: 101, spreadPct: 0.5, quoteAt: at, scannedAt: at, signalAt: at, dataLive: true, ...over,
});
const html = (over?: Partial<LiveSetup>) => renderToStaticMarkup(<DecisionPanel decision={decide(over ? [setup(over)] : [], { now, lockedOut: false }, at)} />);

test("BUY shows the contract, prices, exit rule and cut-off", () => {
  const h = html({});
  for (const t of ["BUY · 1 LOT", "NIFTY 25100 CE", "₹104", "₹70", "₹160", "14:15 IST", "Exit at the target"]) assert.ok(h.includes(t), t);
});
test("a runner BUY shows the trailing exit, not a target price", () => {
  const h = html({ lane: "OPTION_RUNNER" });
  assert.ok(h.includes("Trailing stop") && !h.includes("₹160"));
});
test("WAIT says do not buy, NO TRADE shows no contract, and paper-only indexes are listed", () => {
  assert.ok(html({ ltp: 110 }).includes("DO NOT BUY YET"));
  const h = html();
  assert.ok(h.includes("NO TRADE") && !h.includes("25100"));
  assert.ok(h.includes("SENSEX") && h.includes("PAPER ONLY"));
});
