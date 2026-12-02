// evaluateOpenTrades copies only the trades it touches. Other indices keep object identity, and a failed persist
// restores exactly the pre-call state for the touched trades.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mockSnapshotTradeInputs as mockSnapshot } from "./testFixtures/mockSnapshotTradeInputs.ts";
import { analyze } from "./engine/strategy.ts";
import { PaperTradingEngine } from "./paperEngine.ts";

const M = new Date("2026-10-05T07:00:00Z");
const CAP = 5_000_000; // room for two open positions under the portfolio risk cap

function setup(onChange?: ConstructorParameters<typeof PaperTradingEngine>[1]) {
  const engine = new PaperTradingEngine({ accountCapital: CAP }, { allowMock: true, ...onChange });
  const nifty = mockSnapshot("nifty", M);
  const bank = mockSnapshot("banknifty", M);
  const n = engine.processRecommendation(analyze(nifty, M, { accountCapital: CAP }), M).trade!;
  const b = engine.processRecommendation(analyze(bank, M, { accountCapital: CAP }), M).trade!;
  return { engine, n, b };
}

describe("evaluateOpenTrades: touched-trade copies, not whole-ledger clones", () => {
  it("leaves trades on other indices untouched and keeps their object identity", () => {
    const { engine, b } = setup();
    const bBefore = JSON.stringify(b);
    engine.evaluateOpenTrades(mockSnapshot("nifty", new Date(M.getTime() + 60_000)), new Date(M.getTime() + 60_000));
    const bAfter = engine.getTrades().find((t) => t.id === b.id)!;
    assert.equal(bAfter, b, "same object for the other index");
    assert.equal(JSON.stringify(bAfter), bBefore);
  });

  it("a failed persist restores the touched trade and the event log exactly as before the call", () => {
    let fail = false;
    let failedWrites = 0;
    const { engine, n, b } = setup({ onChange: () => { if (fail) { failedWrites++; throw new Error("simulated disk failure"); } } });
    const nBefore = JSON.stringify(n);
    const eventsBefore = engine.getEvents().length;
    const bBefore = JSON.stringify(b);

    // Move the market far enough to force a visible change in the touched trade, then fail the write.
    const moved = mockSnapshot("nifty", new Date(M.getTime() + 120_000));
    for (const r of moved.chain) { r.call.ltp = (r.call.ltp ?? 100) * 1.3; r.call.bid = r.call.ltp; r.call.ask = r.call.ltp; }
    fail = true;
    engine.evaluateOpenTrades(moved, new Date(M.getTime() + 120_000));
    assert.ok(failedWrites > 0, "the failing write was attempted, so the rollback path ran");

    const nAfter = engine.getTrades().find((t) => t.id === n.id)!;
    assert.equal(JSON.stringify(nAfter), nBefore, "touched trade is restored");
    assert.equal(engine.getEvents().length, eventsBefore, "appended events are dropped");
    assert.equal(JSON.stringify(engine.getTrades().find((t) => t.id === b.id)), bBefore, "other index unchanged");
  });
});
