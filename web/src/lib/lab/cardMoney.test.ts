import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { calculateSingleLegPayoff } from "../optionsPricingEngine.ts";
import { labCardMoney } from "./cardMoney.ts";
import { maxEntryForNetRr } from "../options/manualExecution.ts";

// The lab card must show the same post-tax net at stop as the Exec-V1 option card for the same contract and entry.
describe("labCardMoney matches the Exec-V1 single-leg card", () => {
  for (const strategy of ["LONG_CALL", "LONG_PUT"] as const) {
    it(`${strategy}: net at stop equals the payoff's netRiskPerLot, and max entry sits above the stop`, () => {
      const lotSize = 75;
      const res = calculateSingleLegPayoff({
        strategy,
        strike: 24500,
        spot: 24480,
        quote: { ltp: 100, bid: 99.5, ask: 100.5 },
        delta: 0.45,
        srRoom: 120,
        atr: 60,
        lotSize,
        expiryYears: 0.05,
      });
      assert.equal(res.success, true, res.rejectionReason ?? "payoff rejected");
      const p = res.payoff!;
      const exec = p.estimatedValues.netRiskPerLot;

      const money = labCardMoney({ entry: 100.5, stop: p.stopLossPrice, target1: p.target1Price, lotSize });
      assert.equal(money.netAtStop, -exec, `lab ${money.netAtStop} vs exec ${-exec}`);
      const execMaxEntry = maxEntryForNetRr({ target1: p.target1Price, stop: p.stopLossPrice, lotSize, costs: p.estimatedValues.transactionCosts.totalCosts });
      assert.equal(money.maxEntry, execMaxEntry, "max entry uses the same target-side costs as the Exec-V1 card");
      assert.ok(money.maxEntry !== null && money.maxEntry > p.stopLossPrice, "max entry is above the stop");
    });
  }

  it("returns no figures when the lot size is unknown, rather than a guessed one", () => {
    assert.deepEqual(labCardMoney({ entry: 100, stop: 50, target1: 160, lotSize: null }), { maxEntry: null, netAtStop: null, netAtTarget1: null });
  });
});
