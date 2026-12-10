import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chaseDecision, planInitialLimit, simulateEntry, spreadPctOf } from "./smartOrderRouter.ts";
import { DEFAULT_GUARD, evaluateEntryGuard, type GuardState } from "./executionGuard.ts";
import { resolveExecutionMode } from "./executionMode.ts";

const calm: GuardState = { realizedR: 0, unrealizedR: 0, realizedRs: 0, unrealizedRs: 0, openPositions: 0, openRiskRs: 0, capitalRs: 300_000 };

describe("smart limit: initial plan", () => {
  it("starts at mid-book, rounded to the NSE tick", () => {
    const p = planInitialLimit({ bid: 100, ask: 101 }, 105);
    assert.equal(p.status, "PLACE");
    assert.equal(p.signalMid, 100.5);
    assert.equal(p.limitPrice, 100.5);
  });

  it("never sits above Max Entry, even when the mid rounds up past it on the tick grid", () => {
    // mid 100.525 rounds to 100.55 on the tick grid, which is above Max Entry 100.53: the limit drops to 100.50
    const p = planInitialLimit({ bid: 100.05, ask: 101 }, 100.53);
    assert.equal(p.limitPrice, 100.5);
    assert.ok(p.limitPrice! <= 100.53);
  });

  it("rejects a spread above 2.5%, a mid above Max Entry, a missing quote, and a missing Max Entry", () => {
    assert.equal(planInitialLimit({ bid: 100, ask: 103 }, 110).status, "REJECT");
    assert.match(planInitialLimit({ bid: 100, ask: 103 }, 110).reason, /spread/);
    assert.equal(planInitialLimit({ bid: 100, ask: 101 }, 99).status, "REJECT");
    assert.equal(planInitialLimit({ bid: null, ask: 101 }, 105).status, "REJECT");
    assert.match(planInitialLimit({ bid: 100, ask: 101 }, null).reason, /no Max Entry/);
  });

  it("spread is measured on mid, in percent", () => {
    assert.equal(Math.round(spreadPctOf({ bid: 100, ask: 101 })! * 1000) / 1000, 0.995);
  });
});

describe("smart limit: chase decisions", () => {
  const base = { quote: { bid: 100, ask: 101 }, maxEntry: 101, limitPrice: 100.5 };

  it("holds before 4 seconds", () => {
    assert.deepEqual(chaseDecision({ ...base, elapsedMs: 3_999, stepsTaken: 0 }), { action: "HOLD" });
  });

  it("takes exactly one bounded step toward the ask after 4 seconds, capped at Max Entry", () => {
    const step = chaseDecision({ ...base, elapsedMs: 4_000, stepsTaken: 0 });
    assert.equal(step.action, "STEP_UP");
    assert.equal((step as { limitPrice: number }).limitPrice, 100.75);
    assert.deepEqual(chaseDecision({ ...base, limitPrice: 100.75, elapsedMs: 9_000, stepsTaken: 1 }), { action: "HOLD" }, "a second step is never taken");
  });

  it("cancels when the ask runs above Max Entry, when the spread widens, or when the quote is lost", () => {
    assert.equal(chaseDecision({ ...base, quote: { bid: 100, ask: 102 }, elapsedMs: 0, stepsTaken: 0 }).action, "CANCEL");
    assert.equal(chaseDecision({ ...base, quote: { bid: 100, ask: 103 }, elapsedMs: 0, stepsTaken: 0 }).action, "CANCEL");
    assert.equal(chaseDecision({ ...base, quote: { bid: null, ask: 101 }, elapsedMs: 0, stepsTaken: 0 }).action, "CANCEL");
  });
});

describe("dry-run simulator: book fill and slippage telemetry", () => {
  it("walks the 5-level ask book for the lot and reports slippage against the expected limit", () => {
    const depthAsk = [{ price: 101, quantity: 50 }, { price: 102, quantity: 50 }];
    const s = simulateEntry({ quote: { bid: 100, ask: 101 }, depthAsk, lot: 60, maxEntry: 105 });
    // 50 @101 + 10 @102 = 101.17 VWAP; expected limit 100.5 → (101.17 − 100.5) / 100.5 = 67 bps
    assert.equal(s.bookFillPrice, 101.17);
    assert.equal(s.unfilledQty, 0);
    assert.equal(s.expectedVsBookSlippageBps, 67);
  });

  it("without depth the book fill and slippage are null, not guessed", () => {
    const s = simulateEntry({ quote: { bid: 100, ask: 101 }, depthAsk: null, lot: 60, maxEntry: 105 });
    assert.equal(s.bookFillPrice, null);
    assert.equal(s.expectedVsBookSlippageBps, null);
  });
});

describe("entry guard", () => {
  it("allows an entry on a clear day", () => {
    assert.deepEqual(evaluateEntryGuard(calm), { allowed: true, lockedOut: false, reasons: [] });
  });

  it("locks out at -2.0R realised plus unrealised", () => {
    const d = evaluateEntryGuard({ ...calm, realizedR: -1.5, unrealizedR: -0.5 });
    assert.equal(d.allowed, false);
    assert.equal(d.lockedOut, true);
    assert.match(d.reasons[0]!, /-2R lockout/);
  });

  it("locks out at ₹5,000 realised plus unrealised, whichever comes first", () => {
    const d = evaluateEntryGuard({ ...calm, realizedRs: -3_000, unrealizedRs: -2_000 });
    assert.equal(d.lockedOut, true);
    assert.match(d.reasons.join(" "), /₹5000 lockout/);
  });

  it("blocks a new entry at 3 open positions, and at 6% of capital in open risk", () => {
    assert.equal(evaluateEntryGuard({ ...calm, openPositions: 3 }).allowed, false);
    assert.equal(evaluateEntryGuard({ ...calm, openPositions: 2 }).allowed, true);
    const risky = evaluateEntryGuard({ ...calm, openRiskRs: 18_000 });
    assert.equal(risky.allowed, false, "18,000 is exactly 6% of 3,00,000");
    assert.equal(risky.lockedOut, false, "a risk cap blocks entries but is not a day lockout");
    assert.equal(DEFAULT_GUARD.maxConcurrentPositions, 3);
  });

  it("with no capital known, open risk cannot be shown under the cap, so entries are refused", () => {
    assert.equal(evaluateEntryGuard({ ...calm, capitalRs: 0 }).allowed, false);
  });
});

describe("execution mode is fail closed", () => {
  it("defaults to PAPER and accepts only PAPER", () => {
    assert.deepEqual(resolveExecutionMode(undefined), { ok: true, mode: "PAPER" });
    assert.deepEqual(resolveExecutionMode(" paper "), { ok: true, mode: "PAPER" });
    const live = resolveExecutionMode("LIVE");
    assert.equal(live.ok, false);
    assert.match((live as { reason: string }).reason, /no broker adapter exists/);
  });
});
