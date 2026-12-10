// Post-entry manager: net breakeven floor, profit lock, T1 reachability. Pure rules first, then the paper engine wiring.
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { PaperTradingEngine } from "../paperEngine.ts";
import { mockSnapshotTradeInputs as mockSnapshot } from "../testFixtures/mockSnapshotTradeInputs.ts";
import { tradeCostsFor } from "../paperMath.ts";
import { DEFAULT_TRANSACTION_COSTS } from "../services/transactionCosts.ts";
import { atmRow, buildLabAnalysis } from "./premium.ts";
import {
  _clearMomentumForTesting, elapsedFraction, expectedRemainingMove, managePosition, netBreakevenStop, recordMomentum,
  type ManageInput, type Momentum5m,
} from "./postEntryManager.ts";
import type { Snapshot } from "../types.ts";
import type { PaperTrade } from "../paperTypes.ts";

const up: Momentum5m = { at: "2026-10-05T08:25:00Z", close: 105, vwap: 100, ema9: 104, ema21: 102, atr: 10 };   // LONG intact
const down: Momentum5m = { at: "2026-10-05T08:25:00Z", close: 95, vwap: 100, ema9: 96, ema21: 98, atr: 10 };   // LONG broken
const base: ManageInput = { direction: "LONG", netR: 0, peakNetR: 0, netBreakeven: 101, momentum: up, t1: null };

describe("post-entry manager rules", () => {
  it("(a) net breakeven sits above entry by the charges per unit plus the buffer, armed from a +0.6R peak", () => {
    // SENSEX 84500 PE: entry 312.14, 20 qty. A stop at entry lost ₹340 to the fill and charges; the floor covers the charges.
    const stop = netBreakevenStop(312.14, 140, 20);
    assert.ok(stop >= 312.14 + 140 / 20, `${stop} covers ₹7/unit of charges`);
    assert.equal(stop, Math.ceil((312.14 + 7 + 312.14 * 0.005) * 100) / 100);
    assert.ok(netBreakevenStop(312.14, 140, 20, 0.01) > stop, "grossed up for the modelled 1% exit slippage");
    assert.equal(managePosition({ ...base, netR: 0.5 }).stopFloor, null, "not armed below +0.6R");
    assert.equal(managePosition({ ...base, netR: 0.6 }).stopFloor, 101);
    assert.equal(managePosition({ ...base, netR: 0.1, peakNetR: 0.7 }).stopFloor, 101, "stays armed after a giveback");
  });

  it("(b) PROFIT_LOCK_EXIT after a +0.9R peak, > 45% given back, and 5m momentum against", () => {
    const d = managePosition({ ...base, peakNetR: 1.2, netR: 0.6, momentum: down });
    assert.equal(d.action, "PROFIT_LOCK_EXIT");
    assert.equal(d.peakNetR, 1.2);
    assert.equal(managePosition({ ...base, peakNetR: 1.2, netR: 0.6, momentum: up }).action, "HOLD", "momentum still with the trade");
    assert.equal(managePosition({ ...base, peakNetR: 1.2, netR: 0.7, momentum: down }).action, "HOLD", "kept 58% of the peak");
    assert.equal(managePosition({ ...base, peakNetR: 0.8, netR: 0.2, momentum: down }).action, "HOLD", "peak below +0.9R");
    assert.equal(managePosition({ ...base, peakNetR: 1.2, netR: 0.6, momentum: { ...down, vwap: null } }).action, "HOLD", "no VWAP: hold");
  });

  it("(c) HOLD while T1 is within 2.5x the expected move or the 5m structure is intact", () => {
    const late = { elapsedFraction: 0.8 };
    assert.equal(managePosition({ ...base, momentum: down, t1: { requiredMove: 90, expectedRemainingMove: 40, ...late } }).action, "HOLD", "90 <= 2.5 x 40");
    assert.equal(managePosition({ ...base, momentum: up, t1: { requiredMove: 500, expectedRemainingMove: 40, ...late } }).action, "HOLD", "structure intact");
    assert.equal(managePosition({ ...base, momentum: down, t1: { requiredMove: 500, expectedRemainingMove: 40, elapsedFraction: 0.3 } }).action, "HOLD", "too early");
    assert.equal(managePosition({ ...base, momentum: down, t1: { requiredMove: null, expectedRemainingMove: 40, ...late } }).action, "HOLD", "no delta: hold");
  });

  it("(d) MOMENTUM_FADE_EXIT when T1 needs > 2.5x the expected move, 40% of the window is gone, and structure broke", () => {
    const d = managePosition({ ...base, momentum: down, t1: { requiredMove: 101, expectedRemainingMove: 40, elapsedFraction: 0.4 } });
    assert.equal(d.action, "MOMENTUM_FADE_EXIT");
    const short = managePosition({ ...base, direction: "SHORT", momentum: up, t1: { requiredMove: 300, expectedRemainingMove: 40, elapsedFraction: 0.6 } });
    assert.equal(short.action, "MOMENTUM_FADE_EXIT", "a put is broken by an up-structure");
  });

  it("expected move and window share", () => {
    assert.equal(expectedRemainingMove(10, 20), 20);
    assert.equal(expectedRemainingMove(10, 0), 0);
    const entry = new Date("2026-10-05T07:00:00Z"); // 12:30 IST; window to 15:15 is 165 minutes
    assert.equal(elapsedFraction(entry, new Date("2026-10-05T08:06:00Z")), 0.4);
    assert.equal(elapsedFraction(entry, new Date("2026-10-06T04:00:00Z")), 1, "a later day is past the window");
  });
});

// ── Paper engine wiring ─────────────────────────────────────────────────────
const M = new Date("2026-10-05T07:00:00Z"); // 12:30 IST
function snapshotAt(now: Date, px?: number): Snapshot {
  const s = structuredClone(mockSnapshot("nifty", now)) as unknown as Snapshot;
  const live = { source: "LIVE", provider: "UPSTOX", fetchedAt: now.toISOString(), lastTradeTime: now.toISOString() };
  const sources = s.sources as unknown as Record<string, unknown>;
  for (const k of Object.keys(sources)) sources[k] = live;
  for (const r of s.chain) {
    r.call.lastTradeTime = now.toISOString();
    if (px !== undefined) { r.call.ltp = px; r.call.bid = px; r.call.ask = px; }
  }
  return s;
}
function openLab(profile: "lab-candle-5m" | "lab-options-runner" = "lab-candle-5m"): { engine: PaperTradingEngine; trade: PaperTrade } {
  const snap = snapshotAt(M);
  const atm = atmRow(snap.chain, snap.spot)!;
  const analysis = buildLabAnalysis(snap, { profile, direction: "LONG", strike: atm.strike, optionType: "CE" }, M);
  const engine = new PaperTradingEngine({ accountCapital: 500_000 });
  const opened = engine.processRecommendation(analysis, M, undefined, { strategyProfile: profile });
  assert.equal(opened.created, true, opened.reason);
  return { engine, trade: opened.trade! };
}
function tick(engine: PaperTradingEngine, id: string, minutes: number, px: number): PaperTrade {
  const now = new Date(M.getTime() + minutes * 60_000);
  assert.equal(engine.evaluateOpenTrades(snapshotAt(now, px), now).ok, true);
  return engine.getTrades().find((t) => t.id === id)!;
}

describe("paper engine: post-entry manager on lab trades", () => {
  afterEach(() => _clearMomentumForTesting());

  it("(a) a runner breakeven stop sits at entry + charges + buffer, and a breakeven exit is not a net loss", () => {
    // The runner's stage 1 moves the stop to entry at +1R (+30% premium): the SENSEX 84500 PE case.
    const { engine, trade } = openLab("lab-options-runner");
    const charges = tradeCostsFor(trade.legs, trade.quantity, (l) => l.entryFillPrice, DEFAULT_TRANSACTION_COSTS).totalCosts;
    const armed = tick(engine, trade.id, 1, trade.entryPrice * 1.31); // +1R premium arms stage 1
    assert.ok(armed.stopLoss >= trade.entryPrice + charges / trade.quantity, `stop ${armed.stopLoss} covers charges`);
    const out = tick(engine, trade.id, 2, armed.stopLoss);
    assert.equal(out.exitReason, "BREAKEVEN_STOP");
    assert.ok((out.realizedPnL ?? -1) >= 0, `net ${out.realizedPnL} is not a loss`);
  });

  it("(d) MOMENTUM_FADE_EXIT closes a stalled trade once T1 is out of reach and the 5m structure broke", () => {
    const { engine, trade } = openLab();
    const at = new Date(M.getTime() + 90 * 60_000); // 14:00 IST: 55% of the window used
    recordMomentum("nifty", { at: new Date(at.getTime() - 5 * 60_000).toISOString(), close: 95, vwap: 100, ema9: 96, ema21: 98, atr: 0.5 });
    const out = tick(engine, trade.id, 90, trade.entryPrice * 0.95);
    assert.equal(out.status, "CLOSED");
    assert.equal(out.exitReason, "MOMENTUM_FADE_EXIT");
  });

  it("(c) the same stalled trade is held while the 5m structure is intact", () => {
    const { engine, trade } = openLab();
    const at = new Date(M.getTime() + 90 * 60_000);
    recordMomentum("nifty", { at: new Date(at.getTime() - 5 * 60_000).toISOString(), close: 105, vwap: 100, ema9: 104, ema21: 102, atr: 0.5 });
    assert.equal(tick(engine, trade.id, 90, trade.entryPrice * 0.95).status, "OPEN");
  });

  it("no momentum recorded: nothing is exited on a guess", () => {
    const { engine, trade } = openLab();
    assert.equal(tick(engine, trade.id, 90, trade.entryPrice * 0.95).status, "OPEN");
  });
});
