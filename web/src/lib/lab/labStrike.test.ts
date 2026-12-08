// The lab picks its strike: ATM when one lot fits the ₹5,000 budget, else the nearest of ATM and up to three steps out of the
// money that fits, else the nearest that fits the ₹7,500 one-lot floor, else ATM (refused at open with its reason).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Snapshot } from "../types.ts";
import { mockSnapshotTradeInputs } from "../testFixtures/mockSnapshotTradeInputs.ts";
import { pickLabStrike } from "./collector.ts";
import { atmRow } from "./premium.ts";

const NOW = new Date("2026-12-07T10:05:00+05:30");

// A BANKNIFTY snapshot with the ATM call and the calls above it priced at the given premiums (30-lot).
function priced(premiums: number[]): { snapshot: Snapshot; strikes: number[] } {
  const base = mockSnapshotTradeInputs("banknifty", NOW);
  const strikes = [...new Set(base.chain.map((r) => r.strike))].sort((a, b) => a - b);
  const atm = atmRow(base.chain, base.spot)!.strike;
  const first = strikes.indexOf(atm);
  const byStrike = new Map(premiums.map((p, k) => [strikes[first + k]!, p]));
  const chain = base.chain.map((r) => {
    const p = byStrike.get(r.strike);
    if (p === undefined) return r;
    return { ...r, call: { ...r.call, ltp: p, bid: Math.round(p * 0.995 * 100) / 100, ask: p, instrumentKey: r.call.instrumentKey ?? `TEST_CE_${r.strike}` } };
  });
  return { snapshot: { ...base, lotSize: 30, chain }, strikes: [...byStrike.keys()] };
}

describe("pickLabStrike (BANKNIFTY, one-lot budget)", () => {
  it("keeps ATM when one lot fits the ₹5,000 budget", () => {
    const { snapshot, strikes } = priced([250]);
    assert.equal(pickLabStrike(snapshot, "lab-candle-5m", "LONG", NOW)?.strike, strikes[0]);
  });

  it("locks the options runner to ATM even when ATM is over budget and one strike out of the money fits", () => {
    // Same chain as the budget case above: OTM2 would fit, OTM1 fits too. The runner still takes ATM (refused at open if too big).
    const { snapshot, strikes } = priced([1000, 800, 500]);
    assert.equal(pickLabStrike(snapshot, "lab-options-runner", "LONG", NOW)?.strike, strikes[0]);
  });

  it("steps out of the money to the nearest strike whose one lot fits ₹5,000", () => {
    // ATM 1000 risks about ₹7,950 a lot, OTM1 800 about ₹6,360 (above the budget), OTM2 500 about ₹3,975 (within it).
    const { snapshot, strikes } = priced([1000, 800, 500]);
    assert.equal(pickLabStrike(snapshot, "lab-candle-5m", "LONG", NOW)?.strike, strikes[2]);
  });

  it("takes the nearest strike within the ₹7,500 one-lot floor when none fits ₹5,000", () => {
    // ATM 1000 is above even the floor; OTM1 800 (about ₹6,360) is within it, so it is the nearest that trades.
    const { snapshot, strikes } = priced([1000, 800, 900, 950]);
    assert.equal(pickLabStrike(snapshot, "lab-candle-5m", "LONG", NOW)?.strike, strikes[1]);
  });

  it("falls back to ATM when no candidate fits even the floor, so the open refuses it with a reason", () => {
    const { snapshot, strikes } = priced([1000, 1000, 1000, 1000]);
    assert.equal(pickLabStrike(snapshot, "lab-candle-5m", "LONG", NOW)?.strike, strikes[0]);
  });
});
