import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { labHomeStatus } from "./homeStatus.ts";
import type { PaperOpportunity } from "../services/paperOpportunityStore.ts";

// 09:30 IST on 8 Dec 2026: "today" in the IST day the setups below were created on.
const NOW = new Date("2026-12-08T04:00:00.000Z");
const READY = [] as const;

const working = (over: Partial<Record<string, unknown>> = {}) =>
  ({
    id: "opp-1",
    underlying: "NIFTY",
    strike: 24500,
    optionType: "CE",
    symbol: null,
    grade: "A+",
    score: 88.4,
    status: "OPEN",
    openedPaperTradeId: "trade-1",
    createdAt: "2026-12-08T04:00:00.000Z",
    provenance: "LIVE_COLLECTOR",
    source: "LIVE",
    strategyProfile: "lab-options-runner",
    entry: 120.5,
    stop: 108,
    target1: 140,
    labMeta: {
      patternName: "AFTERNOON_TREND_5M",
      sizing: { lots: 2, quantity: 150, lotSize: 75, riskRupees: 1500, oneLotRiskRupees: 750 },
    },
    ...over,
  }) as unknown as PaperOpportunity;

describe("labHomeStatus", () => {
  it("shows a working A+ Option Runner setup with its premium levels and the net rupees at stop", () => {
    const status = labHomeStatus([working()], NOW, READY as never, "2026-12-08T04:00:00.000Z");
    assert.equal(status.setups.length, 1);
    const s = status.setups[0];
    assert.equal(s.label, "NIFTY 24500 CE");
    assert.equal(s.badge, "Option Runner · Afternoon Trend");
    assert.equal(s.grade, "Grade A+ · 88/100");
    assert.equal(s.status, "OPEN");
    assert.equal(s.premiumEntry, 120.5);
    assert.equal(s.premiumStop, 108);
    assert.equal(s.premiumT1, 140);
    assert.ok(s.netAtStop !== null && s.netAtStop < -1300 && s.netAtStop > -1420, `post-tax one-lot risk at stop, got ${s.netAtStop}`);
    assert.ok(s.maxEntry !== null && s.maxEntry > 108 && s.maxEntry < 121, `max entry sits between stop and signal, got ${s.maxEntry}`);
    assert.deepEqual(status.why, [], "no gate lines when a setup is working");
  });

  it("shows no max entry or net at stop when the lot size is not recorded", () => {
    const opp = working({ labMeta: { patternName: "AFTERNOON_TREND_5M", sizing: { lots: 0, quantity: 0, riskRupees: 0, oneLotRiskRupees: 900 } } });
    const [s] = labHomeStatus([opp], NOW, READY as never, null).setups;
    assert.equal(s.netAtStop, null);
    assert.equal(s.maxEntry, null);
  });

  it("drops B-grade, exec-v1, research (5m candle), fixture, closed and unlinked setups", () => {
    const all = [
      working({ id: "b", grade: "B" }),
      working({ id: "exec", strategyProfile: "exec-v1" }),
      working({ id: "candle", strategyProfile: "lab-candle-5m" }),
      working({ id: "fixture", provenance: "FIXTURE" }),
      working({ id: "closed", status: "STOP_HIT" }),
      working({ id: "unlinked", openedPaperTradeId: null }),
    ];
    assert.deepEqual(labHomeStatus(all, NOW, READY as never, null).setups, []);
  });

  it("lists the newest working setup first", () => {
    const older = working({ id: "older", createdAt: "2026-12-08T03:30:00.000Z" });
    const newer = working({ id: "newer", createdAt: "2026-12-08T04:00:00.000Z" });
    const ids = labHomeStatus([older, newer], NOW, READY as never, null).setups.map((s) => s.id);
    assert.deepEqual(ids, ["newer", "older"]);
  });

  it("explains the empty state with the gate line and the last scan time", () => {
    const status = labHomeStatus([], NOW, READY as never, "2026-12-08T04:00:00.000Z");
    assert.equal(status.setups.length, 0);
    assert.ok(status.why.length >= 1);
    assert.match(status.why[0], /^Why 0 setups right now · last scan \d{2}:\d{2} IST$/);
  });
});
