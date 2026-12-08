// A lab trade whose option quote turns STALE inside the session still gets its stop checked on the last traded mark.
// Targets are not taken on that mark, and the trade is flagged STALE_QUOTES. Outside the session nothing changes.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PaperTradingEngine } from "../paperEngine.ts";
import { mockSnapshotTradeInputs as mockSnapshot } from "../testFixtures/mockSnapshotTradeInputs.ts";
import { atmRow, buildLabAnalysis } from "./premium.ts";
import type { Snapshot } from "../types.ts";
import type { PaperTrade } from "../paperTypes.ts";

const M = new Date("2026-10-05T07:00:00Z"); // 12:30 IST, inside the session
const CAP = 500_000;

// Every source LIVE at `now`. With a price, the call quotes sit at it. With `staleSince`, each call quote's last trade is
// that old, so the quote is no longer LIVE while its sources still are.
function snapshotAt(now: Date, px?: number, staleSince?: Date): Snapshot {
  const s = structuredClone(mockSnapshot("nifty", now)) as unknown as Snapshot;
  const live = { source: "LIVE", provider: "UPSTOX", fetchedAt: now.toISOString(), lastTradeTime: now.toISOString() };
  const sources = s.sources as unknown as Record<string, unknown>;
  for (const k of Object.keys(sources)) sources[k] = live;
  for (const r of s.chain) {
    if (px !== undefined) { r.call.ltp = px; r.call.bid = px; r.call.ask = px; }
    if (staleSince) r.call.lastTradeTime = staleSince.toISOString();
  }
  return s;
}

function openLab(): { engine: PaperTradingEngine; trade: PaperTrade } {
  const snap = snapshotAt(M);
  const atm = atmRow(snap.chain, snap.spot)!;
  const analysis = buildLabAnalysis(snap, { profile: "lab-candle-5m", direction: "LONG", strike: atm.strike, optionType: "CE" }, M);
  const engine = new PaperTradingEngine({ accountCapital: CAP });
  const opened = engine.processRecommendation(analysis, M, undefined, { strategyProfile: "lab-candle-5m" });
  assert.equal(opened.created, true, opened.reason);
  return { engine, trade: opened.trade! };
}

// One monitor tick on a stale quote at `px`, `minutes` after the open of the trade.
function staleTick(engine: PaperTradingEngine, id: string, minutes: number, px: number, base: Date = M): PaperTrade {
  const now = new Date(base.getTime() + minutes * 60_000);
  const res = engine.evaluateOpenTrades(snapshotAt(now, px, new Date(now.getTime() - 10 * 60_000)), now);
  assert.equal(res.ok, true);
  return engine.getTrades().find((t) => t.id === id)!;
}

describe("stale option quote inside the session", () => {
  it("a lab stop still closes STOP_LOSS on the last traded mark", () => {
    const { engine, trade } = openLab();
    const closed = staleTick(engine, trade.id, 1, trade.stopLoss - 1);
    assert.equal(closed.status, "STOPPED_OUT");
    assert.equal(closed.exitReason, "STOP_LOSS");
    const event = engine.getEvents(trade.id).find((e) => e.event === "PAPER_STOP_ON_STALE_MARK");
    assert.ok(event, "the stale-mark stop is recorded in the ledger events");
  });

  it("a stale quote above the stop leaves the trade open and flagged STALE_QUOTES", () => {
    const { engine, trade } = openLab();
    const held = staleTick(engine, trade.id, 1, trade.entryPrice);
    assert.equal(held.status, "OPEN");
    assert.equal(held.monitoring?.status, "STALE_QUOTES");
  });

  it("a stale quote does not take Target 1", () => {
    const { engine, trade } = openLab();
    const held = staleTick(engine, trade.id, 1, trade.target1 + 1);
    assert.equal(held.status, "OPEN", "targets wait for a LIVE quote");
  });
});
