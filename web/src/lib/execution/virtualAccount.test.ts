import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { virtualAccount } from "./virtualAccount.ts";
import type { PaperTrade } from "../paperTypes.ts";

const NOW = new Date("2026-12-10T11:00:00+05:30");
const TODAY_EXIT = "2026-12-10T10:00:00+05:30";

// Only the fields guardStateFrom and virtualAccount read. Cast: the rest of PaperTrade is irrelevant here.
const trade = (over: Record<string, unknown>) =>
  ({ status: "OPEN", riskAmount: 1000, entryPrice: 50, quantity: 20, unrealizedPnL: 0, ...over }) as unknown as PaperTrade;

const summary = { startingCapital: 300_000, currentCapital: 296_800, realizedPnL: -3_000, unrealizedPnL: -200 };

describe("virtual account (fake money)", () => {
  it("locks entry premium of open trades and leaves the rest as available cash", () => {
    const acct = virtualAccount({ summary, trades: [trade({})], now: NOW });
    assert.equal(acct.startingCapital, 300_000);
    assert.equal(acct.lockedPremium, 1_000); // 50 × 20
    assert.equal(acct.availableCash, 295_800); // 296,800 − 1,000
    assert.equal(acct.realizedNet, -3_000);
    assert.equal(acct.unrealizedNet, -200);
  });

  it("does not lock premium for closed trades, and floors a negative entry at zero", () => {
    const acct = virtualAccount({
      summary,
      trades: [trade({ status: "TARGET_HIT", exitTimestamp: TODAY_EXIT, realizedPnL: 0 }), trade({ entryPrice: -5 })],
      now: NOW,
    });
    assert.equal(acct.lockedPremium, 0);
  });

  it("reports the daily lockout headroom in R and rupees, and locks out past −2R", () => {
    // Realized −3,000 on a ₹1,000 risk (−3R) and open −200 on a ₹1,000 risk (−0.2R): day −3.2R, −₹3,200.
    const trades = [
      trade({ status: "STOPPED_OUT", exitTimestamp: TODAY_EXIT, realizedPnL: -3_000, riskAmount: 1_000, entryPrice: 0, quantity: 0 }),
      trade({ unrealizedPnL: -200, riskAmount: 1_000 }),
    ];
    const acct = virtualAccount({ summary, trades, now: NOW });
    assert.equal(acct.lockout.dayR, -3.2);
    assert.equal(acct.lockout.dayRs, -3_200);
    assert.equal(acct.lockout.headroomRs, 1_800); // 5,000 − 3,200
    assert.equal(acct.lockout.headroomR, -1.2); // −3.2R − (−2R)
    assert.equal(acct.lockout.lockedOut, true);
    assert.ok(acct.lockout.reasons.length >= 1);
  });

  it("is open with headroom when the day is inside both limits", () => {
    const acct = virtualAccount({ summary: { ...summary, realizedPnL: 0 }, trades: [trade({ unrealizedPnL: -100, riskAmount: 1_000 })], now: NOW });
    assert.equal(acct.lockout.lockedOut, false);
    assert.equal(acct.lockout.reasons.length, 0);
    assert.equal(acct.lockout.headroomRs, 4_900);
  });
});
