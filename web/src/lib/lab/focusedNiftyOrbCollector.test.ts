import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import type { Candle, UnderlyingId } from "../types.ts";
import type { PaperOpportunity } from "../services/paperOpportunityStore.ts";
import { collectLabOpportunities, type LabCollectDeps } from "./collector.ts";
import { mockSnapshotTradeInputs as mockSnapshot } from "../testFixtures/mockSnapshotTradeInputs.ts";

const M = new Date("2026-10-05T07:00:00Z");
const ts = (hhmm: string) => `2026-10-05T${hhmm}:00+05:30`;
const bar = (hhmm: string, o: number, h: number, l: number, c: number, volume: number | null = 1000): Candle => ({ timestamp: ts(hhmm), open: o, high: h, low: l, close: c, volume });
// Opening range 90-102. The 09:30 bar closes at 103: above the OR high and above VWAP (~97), so a CE trigger with breakout low 101.
const BARS: Candle[] = [bar("09:15", 92, 100, 90, 95), bar("09:20", 95, 102, 92, 96), bar("09:25", 96, 101, 91, 95), bar("09:30", 101, 104, 101, 103)];
// The 09:30 bar closes at 09:35; the cycle runs at 09:37, inside the signal's freshness window.
const NOW = new Date(Date.parse(ts("09:37")));
const FOCUSED = "lab-focused-nifty-orb";

function setup(over: Partial<LabCollectDeps> = {}, bars: Candle[] = BARS) {
  const saved: PaperOpportunity[] = [];
  const deps: LabCollectDeps = {
    now: () => NOW,
    candles: async (index: UnderlyingId, barMinutes: number) => (index === "nifty" && barMinutes === 5 ? bars : []),
    snapshot: async () => mockSnapshot("nifty", M),
    provenanceOk: () => true,
    existing: () => [...saved], // the collector pushes into its list; production returns a fresh one each call
    save: (o) => void saved.push(o),
    focusedBreakerBlock: () => null,
    ...over,
  };
  return { deps, saved };
}
const focused = (saved: PaperOpportunity[]) => saved.filter((o) => o.strategyProfile === FOCUSED);

describe("collectLabOpportunities: Focused NIFTY ORB lane", () => {
  const prev = { flag: process.env.FOCUSED_NIFTY_ORB, capital: process.env.ACCOUNT_CAPITAL };
  before(() => {
    process.env.FOCUSED_NIFTY_ORB = "on";
    process.env.ACCOUNT_CAPITAL = "25000";
  });
  after(() => {
    if (prev.flag === undefined) delete process.env.FOCUSED_NIFTY_ORB; else process.env.FOCUSED_NIFTY_ORB = prev.flag;
    if (prev.capital === undefined) delete process.env.ACCOUNT_CAPITAL; else process.env.ACCOUNT_CAPITAL = prev.capital;
  });

  it("records one CE opportunity under its own profile, stop below entry and 1:2 target", async () => {
    const { deps, saved } = setup();
    const result = await collectLabOpportunities(deps);
    assert.equal(result.errors.length, 0, result.errors.join("; "));
    const f = focused(saved);
    assert.equal(f.length, 1);
    const opp = f[0]!;
    assert.equal(opp.optionType, "CE");
    assert.equal(opp.direction, "BULLISH");
    assert.equal(opp.labMeta?.signalTime, ts("09:30"));
    assert.ok(opp.stop < opp.entry, "stop must sit below the entry premium");
    const risk = opp.entry - opp.stop;
    assert.ok(Math.abs(opp.target1 - (opp.entry + 2 * risk)) < 0.05, `target1 ${opp.target1} is not 2R of risk ${risk}`);
    assert.equal(opp.labMeta?.sizing?.lots, 1);
    assert.equal(opp.labMeta?.volumeSource, "FUTURES");
  });

  it("is off unless FOCUSED_NIFTY_ORB=on", async () => {
    delete process.env.FOCUSED_NIFTY_ORB;
    try {
      const { deps, saved } = setup();
      const result = await collectLabOpportunities(deps);
      assert.equal(focused(saved).length, 0);
      assert.ok(!result.blocked.some((b) => b.includes(FOCUSED)));
    } finally {
      process.env.FOCUSED_NIFTY_ORB = "on";
    }
  });

  it("dedupes the same 5m trigger across repeated cycles", async () => {
    const { deps, saved } = setup();
    await collectLabOpportunities(deps);
    await collectLabOpportunities(deps);
    assert.equal(focused(saved).length, 1);
  });

  it("reports missing futures volume as blocked, not as a silent empty scan", async () => {
    const noVolume = BARS.map((c) => ({ ...c, volume: null }));
    const { deps, saved } = setup({}, noVolume);
    const result = await collectLabOpportunities(deps);
    assert.equal(focused(saved).length, 0);
    assert.ok(result.blocked.some((b) => b.includes(FOCUSED) && b.includes("no futures volume")), result.blocked.join(" | "));
  });

  it("blocks new triggers while the lane's circuit breaker is active", async () => {
    const { deps, saved } = setup({ focusedBreakerBlock: () => "MAX DAILY DRAWDOWN BREACHED" });
    const result = await collectLabOpportunities(deps);
    assert.equal(focused(saved).length, 0);
    assert.ok(result.blocked.some((b) => b.includes("MAX DAILY DRAWDOWN BREACHED")));
  });

  it("fails closed when no circuit breaker is wired", async () => {
    const { deps, saved } = setup({ focusedBreakerBlock: undefined });
    await collectLabOpportunities(deps);
    assert.equal(focused(saved).length, 0);
  });

  it("news leaning against the trade adds a warning tag and does not block", async () => {
    const { deps, saved } = setup({
      snapshot: async () => {
        const s = mockSnapshot("nifty", M);
        return { ...s, news: { ...s.news, score: -0.5 } };
      },
    });
    await collectLabOpportunities(deps);
    const f = focused(saved);
    assert.equal(f.length, 1);
    assert.ok(f[0]!.reasons.some((r) => r.startsWith("NEWS_SENTIMENT: opposes CE")), f[0]!.reasons.join(" | "));
  });
});
