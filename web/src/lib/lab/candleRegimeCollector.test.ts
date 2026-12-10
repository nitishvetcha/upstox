// The 5m Candle Lab regime gates through the collector: a rejected signal is never opened, and each unique signal is logged once.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Candle, Snapshot, UnderlyingId } from "../types.ts";
import type { PaperOpportunity } from "../services/paperOpportunityStore.ts";
import { collectLabOpportunities, type LabCollectDeps } from "./collector.ts";
import { mockSnapshotTradeInputs as mockSnapshot } from "../testFixtures/mockSnapshotTradeInputs.ts";
import type { RegimeCode } from "./candleRegime.ts";
import { labEodDigest } from "./labAlerts.ts";

const M = new Date("2026-10-05T07:00:00Z");
const ts = (hhmm: string) => `2026-10-05T${hhmm}:00+05:30`;
const bar = (hhmm: string, o: number, h: number, l: number, c: number, volume: number | null = null): Candle => ({ timestamp: ts(hhmm), open: o, high: h, low: l, close: c, volume });

// The same fresh long breakout as collector.test.ts: opening range 09:15–09:30, breakout at 10:00, long fires on the 10:05 bar.
const BREAKOUT_BARS: Candle[] = [
  bar("09:15", 100, 100.5, 99.5, 100, 1000),
  bar("09:20", 100, 100.2, 98.8, 99, 1000),
  bar("09:25", 99.1, 100.4, 99, 100.2, 1000),
  bar("09:30", 100.15, 100.3, 100.05, 100.25, 1000),
  bar("09:35", 100.25, 100.35, 100.15, 100.3, 1000),
  bar("09:40", 100.3, 100.4, 100.2, 100.3, 1000),
  bar("09:45", 100.3, 100.4, 100.2, 100.35, 1000),
  bar("09:50", 100.35, 100.4, 100.25, 100.3, 1000),
  bar("09:55", 100.3, 100.45, 100.25, 100.4, 1000),
  bar("10:00", 100.3, 101.6, 100.2, 101.4, 2000),
  bar("10:05", 100.5, 101.4, 100.5, 101.3, 2000),
];
const SIGNAL_CLOSED_AT = Date.parse(ts("10:10"));
const BREAKOUT_DAILY = { priorHigh: 0, priorLow: 1e9, atr14: 2.5 };

function setup(overrides: Partial<LabCollectDeps> & { expiry?: string } = {}) {
  const saved: PaperOpportunity[] = [];
  const events: { day: string; key: string; code: RegimeCode }[] = [];
  const base: Snapshot = mockSnapshot("nifty", M);
  const snapshot = overrides.expiry ? { ...base, expiry: overrides.expiry } : base;
  const { expiry: _ignored, ...rest } = overrides;
  const deps: LabCollectDeps = {
    now: () => new Date(SIGNAL_CLOSED_AT + 2 * 60_000),
    candles: async (index: UnderlyingId, barMinutes: number) => (index === "nifty" && barMinutes === 5 ? BREAKOUT_BARS : []),
    snapshot: async () => snapshot,
    provenanceOk: () => true,
    existing: () => [],
    save: (o) => void saved.push(o),
    dailyContext: () => BREAKOUT_DAILY,
    regimeLog: { record: (day, key, code) => void events.push({ day, key, code }) },
    ...rest,
  };
  return { deps, saved, events };
}

const candleSaved = (saved: PaperOpportunity[]) => saved.filter((o) => o.strategyProfile === "lab-candle-5m");

describe("5m candle regime gates in the collector", () => {
  it("opens the breakout when VIX is 15, and logs nothing", async () => {
    const { deps, saved, events } = setup({ vixLevel: async () => 15 });
    await collectLabOpportunities(deps);
    assert.equal(candleSaved(saved).length, 1);
    assert.equal(events.length, 0);
  });

  it("refuses the breakout when VIX is above 18, and logs one vix_gate event", async () => {
    const { deps, saved, events } = setup({ vixLevel: async () => 20 });
    const result = await collectLabOpportunities(deps);
    assert.equal(candleSaved(saved).length, 0);
    assert.equal(events.length, 1);
    assert.equal(events[0]!.code, "vix_gate");
    assert.equal(events[0]!.day, "2026-10-05");
    assert.ok(result.blocked.some((b) => b.includes("lab-candle-5m") && b.includes("VIX above 18")));
  });

  it("fails open when the VIX quote throws, and logs the pass", async () => {
    const { deps, saved, events } = setup({ vixLevel: async () => { throw new Error("quote down"); } });
    await collectLabOpportunities(deps);
    assert.equal(candleSaved(saved).length, 1);
    assert.deepEqual(events.map((e) => e.code), ["vix_unavailable_pass"]);
  });

  it("blocks a morning signal on the index's expiry day", async () => {
    const { deps, saved, events } = setup({ vixLevel: async () => 15, expiry: "2026-10-05" });
    await collectLabOpportunities(deps);
    assert.equal(candleSaved(saved).length, 0);
    assert.deepEqual(events.map((e) => e.code), ["expiry_day_block"]);
  });

  it("reports the same signal key every cycle; once-per-signal counting is the regime log's job", async () => {
    const { deps, events } = setup({ vixLevel: async () => 20 });
    await collectLabOpportunities(deps);
    await collectLabOpportunities(deps);
    assert.equal(events.length, 2);
    assert.equal(new Set(events.map((e) => e.key)).size, 1);
  });

  it("the EOD digest carries the regime line when there are rejections", () => {
    const text = labEodDigest({
      day: "2026-10-05", readiness: [], dailyContext: [], trades: [], spreadBlocks: 0,
      regime: { vix_gate: 2, midday_chop: 5, expiry_day_block: 0, vix_unavailable_pass: 0 },
    });
    assert.match(text, /5M CANDLE regime today: VIX above 18 2 · midday 11:00–12:30 5/);
    assert.ok(!text.includes("expiry-day morning"));
  });

  it("the EOD digest has no regime line without rejections", () => {
    const text = labEodDigest({ day: "2026-10-05", readiness: [], dailyContext: [], trades: [], spreadBlocks: 0 });
    assert.ok(!text.includes("regime today"));
  });
});
