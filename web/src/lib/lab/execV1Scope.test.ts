// Exec-V1 is verified options only: cash-equity ledger trades (Lab Stocks Intraday, Swing-V1 Mode B) never count as Exec-V1,
// and lab stock trades are never stepped by the long-only swing rules.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PaperTradingEngine } from "../paperEngine.ts";
import { isExecV1Record, profileOf } from "./profiles.ts";
import { matchesProfileFilter } from "./present.ts";
import { execV1Records } from "./comparison.ts";
import type { PaperTrade } from "../paperTypes.ts";

const NOW = new Date("2026-12-10T05:00:00.000Z"); // 10:30 IST

describe("Exec-V1 scope", () => {
  it("a new lab stock trade carries its lane, and a legacy one without a profile still resolves to it", () => {
    const engine = new PaperTradingEngine({ accountCapital: 500_000 });
    const opened = engine.openLabStockTrade({ symbol: "NTPC", direction: "SHORT", signalTime: "2026-12-10T04:55:00.000Z", entry: 321.84, stop: 324.5, target: 317, atr: 1.5, riskPerShare: 2.66, quantity: 1500, score: 70 }, NOW);
    assert.equal(opened.created, true, opened.reason);
    assert.equal(opened.trade!.strategyProfile, "lab-stocks-intraday");
    assert.equal(profileOf({ strategy: "Lab Stocks Intraday" }), "lab-stocks-intraday");
    assert.equal(matchesProfileFilter(opened.trade!, "exec-v1"), false);
  });

  it("stock and Swing-V1 records are outside the Exec-V1 view and readiness population", () => {
    const option = { instrumentType: "OPTION", strategy: "LONG_CALL" } as unknown as PaperTrade;
    const swing = { instrumentType: "STOCK", strategy: "Swing-V1 Mode B" } as unknown as PaperTrade;
    const stockOpp = { instrumentType: "STOCK" };
    assert.equal(isExecV1Record(option), true);
    assert.equal(isExecV1Record(swing), false);
    assert.equal(isExecV1Record(stockOpp), false);
    assert.equal(matchesProfileFilter(swing, "exec-v1"), false);
    assert.equal(matchesProfileFilter(swing, "all"), true);
    assert.deepEqual(execV1Records([], [option, swing]).trades, [option]);
  });

  it("the swing evaluator leaves an open lab SHORT alone the next day", () => {
    const engine = new PaperTradingEngine({ accountCapital: 500_000 });
    const opened = engine.openLabStockTrade({ symbol: "GRASIM", direction: "SHORT", signalTime: "2026-12-10T04:55:00.000Z", entry: 3109.04, stop: 3135, target: 3060, atr: 12, riskPerShare: 26, quantity: 190, score: 70 }, NOW);
    assert.equal(opened.created, true, opened.reason);
    const nextDay = new Date("2026-12-11T05:00:00.000Z");
    engine.evaluateOpenSwingTrades({ GRASIM: { price: 3116.6, low: 3100, high: 3120, source: "LIVE" } }, nextDay);
    assert.equal(engine.getTrades().find((t) => t.id === opened.trade!.id)!.status, "OPEN", "a short's stop is above entry: low <= stop must not close it");
  });
});
