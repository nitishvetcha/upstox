import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { computePositionPnl, extractSwingPickMeta, isCautionWatch } from "./savedPickDisplay.ts";
import { analyzeSavedPick } from "./savedPickAnalytics.ts";
import type { SavedPick } from "./savedPicks.ts";

const swingPick: SavedPick = {
  id: "pick-swing-1",
  savedAt: "2026-11-27T10:10:00.000Z", // Fri 15:40 IST
  instrument: "BEL",
  instrumentType: "STOCK",
  direction: "LONG",
  entry: 300,
  quantity: 33,
  stopLoss: 288,
  targets: [330],
  source: "RESEARCH",
  note: "Swing-V1 Mode B (₹10k) · BREAKOUT · BUY_SETUP · Qty 33 (₹9,900) · Signal 2026-11-27 · BE ₹318.00 · Max Exit 2026-12-18. Not a validated signal.",
  validation: "NOT_VALIDATED",
};

describe("savedPickDisplay", () => {
  it("extracts swing metadata, day count, and BE distance accurately", () => {
    const now = new Date("2026-11-30T05:30:00.000Z"); // Mon 11:00 IST -> Day 2 of 15
    const meta = extractSwingPickMeta(swingPick, 309, now);
    assert.equal(meta.isSwing, true);
    assert.equal(meta.setupLabel, "BREAKOUT");
    assert.equal(meta.qty, 33);
    assert.equal(meta.beTrigger, 318);
    assert.equal(meta.maxExitDate, "2026-12-18");
    assert.equal(meta.daysHeld, 2);
    assert.equal(meta.maxHoldDays, 15);
    assert.equal(meta.beReached, false);
    assert.equal(meta.distanceToBeRupees, 9);
    assert.ok((meta.distanceToBePct ?? 0) > 2.8);
  });

  it("computes total position P&L and net P&L after Upstox delivery costs", () => {
    const analysis = analyzeSavedPick(swingPick, { livePrice: 315 });
    const pnl = computePositionPnl(swingPick, analysis, 33);
    assert.equal(pnl.qty, 33);
    assert.equal(pnl.totalGrossPnl, 495); // (315 - 300) * 33
    assert.ok(pnl.estimatedDeliveryCosts != null && pnl.estimatedDeliveryCosts > 60);
    assert.equal(
      pnl.estimatedNetPnl,
      Math.round((pnl.totalGrossPnl! - pnl.estimatedDeliveryCosts!) * 100) / 100,
    );
  });

  it("identifies CAUTION (near stop loss) separately from positive KEEP", () => {
    const cautionAnalysis = analyzeSavedPick(swingPick, { livePrice: 289 }); // within 0.35% of 288 SL
    assert.equal(cautionAnalysis.verdict, "KEEP");
    assert.equal(isCautionWatch(cautionAnalysis), true);

    const healthyAnalysis = analyzeSavedPick(swingPick, { livePrice: 312 });
    assert.equal(healthyAnalysis.verdict, "KEEP");
    assert.equal(isCautionWatch(healthyAnalysis), false);
  });
});
