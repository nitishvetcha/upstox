// Live lab exits through the paper engine's monitor (evaluateOpenTrades): stop, target, the trailed breakeven stop,
// the 25- and 8-minute time exits, and the 15:15 IST square-off. Each case opens a real lab trade and feeds it ticks.
// A deterministic simulation on the shared mock chain: it shows the live rules fire, not that the profile makes money.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PaperTradingEngine } from "../paperEngine.ts";
import { mockSnapshotTradeInputs as mockSnapshot } from "../testFixtures/mockSnapshotTradeInputs.ts";
import { atmRow, buildLabAnalysis } from "./premium.ts";
import type { LabProfile } from "./profiles.ts";
import type { Snapshot } from "../types.ts";
import type { PaperTrade } from "../paperTypes.ts";
import { opportunityStatusForTrade } from "../services/paperOpportunitySync.ts";

const M = new Date("2026-10-05T07:00:00Z"); // 12:30 IST
const CAP = 500_000;
const at = (minutesAfterOpen: number) => new Date(M.getTime() + minutesAfterOpen * 60_000);

// The mock chain stamped LIVE at `now`. With a price, every call quote sits at that price (a simulated tick).
function liveSnapshot(now: Date, px?: number): Snapshot {
  const s = structuredClone(mockSnapshot("nifty", now)) as unknown as Snapshot;
  const live = { source: "LIVE", provider: "UPSTOX", fetchedAt: now.toISOString(), lastTradeTime: now.toISOString() };
  const sources = s.sources as unknown as Record<string, unknown>;
  for (const k of Object.keys(sources)) sources[k] = live;
  if (px !== undefined) for (const r of s.chain) { r.call.ltp = px; r.call.bid = px; r.call.ask = px; }
  return s;
}

function openLab(profile: LabProfile): { engine: PaperTradingEngine; trade: PaperTrade } {
  const snap = liveSnapshot(M);
  const atm = atmRow(snap.chain, snap.spot)!;
  const analysis = buildLabAnalysis(snap, { profile, direction: "LONG", strike: atm.strike, optionType: "CE" }, M);
  const engine = new PaperTradingEngine({ accountCapital: CAP });
  const opened = engine.processRecommendation(analysis, M, undefined, { strategyProfile: profile });
  assert.equal(opened.created, true, opened.reason);
  return { engine, trade: opened.trade! };
}

// Feeds one tick to the live monitor and returns the trade as it now stands.
function tickTrade(engine: PaperTradingEngine, id: string, now: Date, px: number): PaperTrade {
  const res = engine.evaluateOpenTrades(liveSnapshot(now, px), now);
  assert.equal(res.ok, true, "the live monitor accepts a fresh LIVE tick");
  return engine.getTrades().find((t) => t.id === id)!;
}

describe("live lab exits: lab-candle-5m", () => {
  it("a bid at or below the stop closes STOP_LOSS", () => {
    const { engine, trade } = openLab("lab-candle-5m");
    const closed = tickTrade(engine, trade.id, at(1), trade.stopLoss - 1);
    assert.equal(closed.status, "STOPPED_OUT");
    assert.equal(closed.exitReason, "STOP_LOSS");
  });

  it("a bid at or above Target 1 closes TARGET", () => {
    const { engine, trade } = openLab("lab-candle-5m");
    const closed = tickTrade(engine, trade.id, at(1), trade.target1 + 1);
    assert.equal(closed.status, "TARGET_HIT");
    assert.equal(closed.exitReason, "TARGET");
  });

  it("a mark at +1R trails the stop to entry; a later tick at entry closes it at breakeven", () => {
    const { engine, trade } = openLab("lab-candle-5m");
    const risk = trade.entryPrice - trade.stopLoss;
    const armed = tickTrade(engine, trade.id, at(1), trade.entryPrice + risk + 0.5);
    assert.equal(armed.status, "OPEN", "arming the trail does not close the trade");
    assert.equal(armed.stopLoss, trade.entryPrice, "the stop trails to entry once the mark reaches +1R");
    const closed = tickTrade(engine, trade.id, at(2), trade.entryPrice - 0.5);
    assert.equal(closed.status, "STOPPED_OUT");
    // A stop that trailed to entry is labelled BREAKEVEN_STOP, the same label simulate.ts gives this case.
    assert.equal(closed.exitReason, "BREAKEVEN_STOP");
  });

  it("a breakeven stop-out still syncs to STOP_HIT, the status every stop-out gets", () => {
    const { engine, trade } = openLab("lab-candle-5m");
    const risk = trade.entryPrice - trade.stopLoss;
    tickTrade(engine, trade.id, at(1), trade.entryPrice + risk + 0.5);
    const closed = tickTrade(engine, trade.id, at(2), trade.entryPrice - 0.5);
    assert.equal(closed.exitReason, "BREAKEVEN_STOP");
    assert.equal(opportunityStatusForTrade(closed), "STOP_HIT");
  });

  it("nothing closes before 25 minutes; the 25-minute tick closes TIME_EXIT_25M", () => {
    const { engine, trade } = openLab("lab-candle-5m");
    const still = tickTrade(engine, trade.id, at(24), trade.entryPrice);
    assert.equal(still.status, "OPEN");
    const closed = tickTrade(engine, trade.id, at(25), trade.entryPrice);
    assert.equal(closed.exitReason, "TIME_EXIT_25M");
  });

  it("a lab trade still open at the 15:15 IST square-off closes EOD_SQUARE_OFF", () => {
    const { engine, trade } = openLab("lab-candle-5m");
    const closed = tickTrade(engine, trade.id, new Date("2026-10-05T09:46:00Z"), trade.entryPrice); // 15:16 IST
    assert.equal(closed.exitReason, "EOD_SQUARE_OFF");
  });
});

describe("live lab exits: lab-scalp-2m", () => {
  it("closes TIME_EXIT_8M at eight minutes, and stays open at seven", () => {
    const { engine, trade } = openLab("lab-scalp-2m");
    assert.equal(tickTrade(engine, trade.id, at(7), trade.entryPrice).status, "OPEN");
    const closed = tickTrade(engine, trade.id, at(8), trade.entryPrice);
    assert.equal(closed.exitReason, "TIME_EXIT_8M");
  });

  it("never trails its stop, even at +1R (scalp has no breakeven trail)", () => {
    const { engine, trade } = openLab("lab-scalp-2m");
    const risk = trade.entryPrice - trade.stopLoss;
    const after = tickTrade(engine, trade.id, at(1), trade.entryPrice + risk + 0.5);
    assert.equal(after.status, "OPEN");
    assert.equal(after.stopLoss, trade.stopLoss, "the scalp stop stays at its initial level");
  });
});
