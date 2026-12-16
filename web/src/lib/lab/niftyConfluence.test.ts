import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Candle, ConstituentQuote } from "../types.ts";
import {
  confluenceEnabled,
  confluenceLevels,
  confluencePlan,
  confluenceVerdict,
  atmRowOf,
  layer1,
  layer2,
  layer3,
  OiRing,
  priorSessionSeed,
  runConfluenceCycle,
  usesNextExpiry,
  HEAVYWEIGHTS,
  confluenceOutcome,
  confluenceStatusText,
  confluenceWatchText,
  parseSecondSignalWatches,
  type ChainRow,
  type ConfluenceDecision,
  type ConfluenceCycleInput,
  type ConfluenceSnapshot,
  type OiStats,
} from "./niftyConfluence.ts";

// 2026-12-15 is a Tuesday, so the front expiry "2026-12-15" is expiry day. "2026-12-22" is an ordinary day.
const pad = (n: number) => String(n).padStart(2, "0");
const ts = (min: number) => `2026-12-15T${pad(Math.floor(min / 60))}:${pad(min % 60)}:00+05:30`;
const hm = (h: number, m: number) => h * 60 + m;

const bar = (min: number, o: number, h: number, l: number, c: number, v: number | null = 1000): Candle => ({
  timestamp: ts(min), open: o, high: h, low: l, close: c, volume: v,
});

// Ten flat prior bars (volume 1000) ending five minutes before the signal bar, then the signal bar.
function series(hitMin: number, hit: { o: number; h: number; l: number; c: number; v?: number }, prevClose = 97): Candle[] {
  const prior: Candle[] = [];
  for (let k = 0; k < 10; k++) {
    prior.push(bar(hitMin - 5 * (10 - k), 97, 98, 96, k === 9 ? prevClose : 97, 1000));
  }
  return [...prior, bar(hitMin, hit.o, hit.h, hit.l, hit.c, hit.v ?? 2000)];
}

const CE_HIT = { o: 99.5, h: 103, l: 99, c: 102 };
const PE_HIT = { o: 96, h: 96.5, l: 92, c: 93 };
const DAILY = { previousHigh: 100, previousLow: 95 };
const T10_10 = hm(10, 10);

describe("confluenceEnabled", () => {
  it("is off unless CONFLUENCE_NIFTY_SCANNER is exactly 'on'", () => {
    assert.equal(confluenceEnabled({}), false);
    assert.equal(confluenceEnabled({ CONFLUENCE_NIFTY_SCANNER: "1" }), false);
    assert.equal(confluenceEnabled({ CONFLUENCE_NIFTY_SCANNER: "on" }), true);
  });
});

describe("layer1: fresh PDH/PDL break", () => {
  it("passes a CE break above PDH with a fresh cross, green body, VWAP side and volume", () => {
    const r = layer1(series(T10_10, CE_HIT), DAILY);
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.hit.direction, "CE");
    assert.equal(r.hit.breakLevel, 100);
    assert.ok(r.hit.volumeRatio > 1.2);
  });

  it("passes a PE break below PDL", () => {
    const r = layer1(series(T10_10, PE_HIT), DAILY);
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.hit.direction, "PE");
    assert.equal(r.hit.breakLevel, 95);
  });

  it("rejects a bar outside 09:20-13:59", () => {
    assert.deepEqual(layer1(series(hm(14, 0), CE_HIT), DAILY), { ok: false, reason: "OUTSIDE_WINDOW" });
    assert.deepEqual(layer1(series(hm(9, 15), CE_HIT), DAILY), { ok: false, reason: "OUTSIDE_WINDOW" });
  });

  it("rejects when the previous close was already above PDH (no fresh break)", () => {
    assert.deepEqual(layer1(series(T10_10, CE_HIT, 101), DAILY), { ok: false, reason: "NO_FRESH_BREAK" });
  });

  it("rejects a CE close that is not green", () => {
    const r = layer1(series(T10_10, { o: 102.5, h: 103, l: 99, c: 102 }), DAILY);
    assert.deepEqual(r, { ok: false, reason: "NOT_GREEN_ABOVE_VWAP" });
  });

  it("rejects a weak body (body under 50% of range)", () => {
    assert.deepEqual(layer1(series(T10_10, { o: 101, h: 105, l: 98, c: 102 }), DAILY), { ok: false, reason: "WEAK_BODY" });
  });

  it("rejects volume at or under 1.2x the prior 10-bar mean", () => {
    assert.deepEqual(layer1(series(T10_10, { ...CE_HIT, v: 1100 }), DAILY), { ok: false, reason: "LOW_VOLUME" });
  });

  it("fails closed without a prior session or without futures volume", () => {
    assert.deepEqual(layer1(series(T10_10, CE_HIT), null), { ok: false, reason: "NO_PRIOR_SESSION" });
    assert.deepEqual(layer1(series(T10_10, { ...CE_HIT, v: 0 }).map((c, i, a) => (i === a.length - 1 ? { ...c, volume: null } : c)), DAILY), { ok: false, reason: "NO_FUTURES_VOLUME" });
  });

  it("fails closed before 10 prior bars exist (volume history short)", () => {
    const short = [bar(hm(9, 20), 97, 98, 96, 97), bar(hm(9, 25), 97, 98, 96, 97), bar(T10_10, CE_HIT.o, CE_HIT.h, CE_HIT.l, CE_HIT.c, 2000)];
    assert.deepEqual(layer1(short, DAILY), { ok: false, reason: "VOLUME_HISTORY_SHORT" });
  });
});

describe("OiRing and layer2: live OI unwinding at ATM", () => {
  const leg = (oi: number) => ({ oi, ask: 40, delta: 0.5, ltp: 39, volume: 100, iv: 15 });
  const row = (strike: number, ce: number, pe: number): ChainRow => ({ strike, call: leg(ce), put: leg(pe) });
  const NOW = Date.parse(ts(T10_10));
  const MIN = 60_000;

  it("computes deltas and distinct OI ticks over the 15-minute window", () => {
    const ring = new OiRing();
    ring.record("E", [row(24100, 1000, 500)], 24100, NOW - 15 * MIN);
    ring.record("E", [row(24100, 950, 500)], 24100, NOW - 8 * MIN);
    ring.record("E", [row(24100, 900, 510)], 24100, NOW);
    const s = ring.stats("E", 24100, NOW);
    assert.ok(s);
    assert.equal(s.ready, true);
    assert.equal(s.ceDelta, -100);
    assert.equal(s.peDelta, 10);
    assert.equal(s.ticks, 2);
    assert.equal(s.spanMs, 15 * MIN);
  });

  it("drops samples older than the window", () => {
    const ring = new OiRing();
    ring.record("E", [row(24100, 1000, 500)], 24100, NOW - 30 * MIN);
    ring.record("E", [row(24100, 900, 500)], 24100, NOW - 5 * MIN);
    ring.record("E", [row(24100, 800, 500)], 24100, NOW);
    const s = ring.stats("E", 24100, NOW);
    assert.ok(s);
    assert.equal(s.ceFrom, 900);
    assert.equal(s.spanMs, 5 * MIN);
    assert.equal(s.ready, false);
  });

  it("returns null for an unknown strike and a single sample", () => {
    const ring = new OiRing();
    assert.equal(ring.stats("E", 24100, NOW), null);
    ring.record("E", [row(24100, 1000, 500)], 24100, NOW);
    assert.equal(ring.stats("E", 24100, NOW), null);
  });

  it("layer2 CE: needs call OI down and put OI flat or up", () => {
    const base = { ready: true, spanMs: 15 * MIN, ceFrom: 1000, ceNow: 900, peFrom: 500, peNow: 500, ticks: 2 };
    assert.equal(layer2("CE", { ...base, ceDelta: -100, peDelta: 0 } as OiStats).ok, true);
    assert.equal(layer2("CE", { ...base, ceDelta: -100, peDelta: 10 } as OiStats).ok, true);
    assert.deepEqual(layer2("CE", { ...base, ceDelta: 20, peDelta: 0 } as OiStats), { ok: false, reason: "CE_OI_NOT_UNWINDING" });
    assert.deepEqual(layer2("CE", { ...base, ceDelta: -100, peDelta: -5 } as OiStats), { ok: false, reason: "CE_OI_NOT_UNWINDING" });
  });

  it("layer2 PE is the inverse: put OI down, call OI flat or up", () => {
    const base = { ready: true, spanMs: 15 * MIN, ceFrom: 1000, ceNow: 1000, peFrom: 500, peNow: 400, ticks: 2 };
    assert.equal(layer2("PE", { ...base, ceDelta: 0, peDelta: -100 } as OiStats).ok, true);
    assert.deepEqual(layer2("PE", { ...base, ceDelta: -5, peDelta: -100 } as OiStats), { ok: false, reason: "PE_OI_NOT_UNWINDING" });
  });

  it("layer2 fails closed on no history and on a window under 14 minutes", () => {
    assert.deepEqual(layer2("CE", null), { ok: false, reason: "OI_NO_HISTORY" });
    const short = { ready: false, spanMs: 5 * MIN, ceFrom: 1000, ceNow: 900, peFrom: 500, peNow: 500, ceDelta: -100, peDelta: 0, ticks: 1 } as OiStats;
    assert.deepEqual(layer2("CE", short), { ok: false, reason: "OI_HISTORY_SHORT" });
  });
});

describe("layer3: heavyweights", () => {
  const NOW = Date.parse(ts(T10_10));
  // lastPrice vs previousClose 100: +1% is green for CE, -1% is green for PE, 0.01% is inside the neutral band.
  const quotes = (greenCe: number, opts: { stale?: boolean; flat?: boolean } = {}): ConstituentQuote[] =>
    HEAVYWEIGHTS.map((symbol, i) => ({
      symbol,
      lastPrice: i < greenCe ? 101 : opts.flat && i === greenCe ? 100.01 : 99.9,
      previousClose: 100,
      change: 0,
      changePercent: 0,
      timestamp: opts.stale && i === 0 ? new Date(NOW - 200_000).toISOString() : new Date(NOW).toISOString(),
    }));

  it("passes with 4 of 5 green for CE", () => {
    assert.deepEqual(layer3("CE", quotes(4), NOW), { ok: true, green: 4, total: 5 });
  });

  it("fails with 3 of 5 green", () => {
    assert.deepEqual(layer3("CE", quotes(3), NOW), { ok: false, reason: "HEAVYWEIGHTS_3_OF_5" });
  });

  it("does not count a stale quote (over 150 s old)", () => {
    assert.deepEqual(layer3("CE", quotes(4, { stale: true }), NOW), { ok: false, reason: "HEAVYWEIGHTS_3_OF_5" });
  });

  it("does not count a flat quote inside the neutral band", () => {
    assert.deepEqual(layer3("CE", quotes(3, { flat: true }), NOW), { ok: false, reason: "HEAVYWEIGHTS_3_OF_5" });
  });

  it("PE counts names below their previous close", () => {
    const down = HEAVYWEIGHTS.map((symbol, i) => ({ symbol, lastPrice: i < 4 ? 99 : 100.5, previousClose: 100, change: 0, changePercent: 0, timestamp: new Date(NOW).toISOString() }));
    assert.equal(layer3("PE", down, NOW).ok, true);
    assert.equal(layer3("PE", undefined, NOW).ok, false);
  });
});

describe("sizing, levels, expiry roll, ATM pick", () => {
  it("levels are entry minus 20 and entry plus 30", () => {
    assert.deepEqual(confluenceLevels(45), { stop: 25, target: 75 });
  });

  it("skips entry at or below Rs 30 whatever the expiry", () => {
    assert.deepEqual(confluencePlan(30, 75), { ok: false, reason: "PREMIUM_AT_OR_BELOW_30" });
    assert.deepEqual(confluencePlan(12, 75), { ok: false, reason: "PREMIUM_AT_OR_BELOW_30" });
    assert.equal(confluencePlan(31, 75).ok, true);
  });

  it("fails closed when the premium or lot size is unknown", () => {
    assert.deepEqual(confluencePlan(null, 75), { ok: false, reason: "ONE_LOT_UNPRICED" });
    assert.deepEqual(confluencePlan(45, null), { ok: false, reason: "ONE_LOT_UNPRICED" });
  });

  it("one lot must fit the Rs 25,000 lane capital", () => {
    assert.deepEqual(confluencePlan(400, 75), { ok: false, reason: "ONE_LOT_OVER_CAPITAL" });
    assert.equal(confluencePlan(300, 75).ok, true);
  });

  it("rolls to the next expiry only on an expiry day from 13:30 IST", () => {
    assert.equal(usesNextExpiry("2026-12-15", new Date(ts(hm(13, 29)))), false);
    assert.equal(usesNextExpiry("2026-12-15", new Date(ts(hm(13, 30)))), true);
    assert.equal(usesNextExpiry("2026-12-22", new Date(ts(hm(13, 45)))), false);
  });

  it("ATM ties go to the lower strike", () => {
    const leg = { oi: 1, ask: 1, delta: null, ltp: 1, volume: 1, iv: null };
    const rows: ChainRow[] = [{ strike: 24200, call: leg, put: leg }, { strike: 24000, call: leg, put: leg }];
    assert.equal(atmRowOf(rows, 24100)!.strike, 24000);
    assert.equal(atmRowOf(rows, 24180)!.strike, 24200);
    assert.equal(atmRowOf([], 24100), null);
  });
});

describe("confluenceVerdict: pre-registered rule", () => {
  const trades = (wins: number, total: number, pnlPerTrade: number) =>
    Array.from({ length: total }, (_, i) => ({ win: i < wins, netPnl: pnlPerTrade }));

  it("collects until 20 closed trades", () => {
    assert.equal(confluenceVerdict([]).status, "COLLECTING");
    assert.equal(confluenceVerdict(trades(5, 19, 10)).status, "COLLECTING");
  });

  it("early-fails when the first 10 trades win under 30%", () => {
    assert.equal(confluenceVerdict(trades(2, 10, 10)).status, "EARLY_FAIL");
  });

  it("does not early-fail at 3 wins in 10", () => {
    assert.equal(confluenceVerdict(trades(3, 10, 10)).status, "COLLECTING");
  });

  it("passes at 50% or more wins with positive net after costs", () => {
    assert.equal(confluenceVerdict(trades(10, 20, 100)).status, "PASS");
  });

  it("fails at 50% wins with negative net, or under 50% wins with positive net", () => {
    assert.equal(confluenceVerdict(trades(10, 20, -100)).status, "FAIL");
    assert.equal(confluenceVerdict(trades(9, 20, 100)).status, "FAIL");
  });
});

describe("runConfluenceCycle", () => {
  const NOW = new Date(ts(T10_10));
  const NOW_MS = NOW.getTime();
  const MIN = 60_000;
  const leg = (oi: number, ask: number) => ({ oi, ask, delta: 0.5, ltp: ask - 1, volume: 100, iv: 15, instrumentKey: "NSE_FO|TEST" });
  const row = (strike: number, ce: number, pe: number, ceAsk = 45): ChainRow => ({ strike, call: leg(ce, ceAsk), put: leg(pe, 40) });
  const green = (n: number, at = NOW_MS): ConstituentQuote[] =>
    HEAVYWEIGHTS.map((symbol, i) => ({ symbol, lastPrice: i < n ? 101 : 99.9, previousClose: 100, change: 0, changePercent: 0, timestamp: new Date(at).toISOString() }));

  function snapshot(expiry: string, opts: { ceOi?: number; peOi?: number; ceAsk?: number; green?: number; provenanceOk?: boolean; lotSize?: number | null } = {}): ConfluenceSnapshot {
    return {
      expiry,
      spot: 24100,
      rows: [row(24100, opts.ceOi ?? 900, opts.peOi ?? 500, opts.ceAsk ?? 45)],
      lotSize: opts.lotSize === undefined ? 75 : opts.lotSize,
      constituents: green(opts.green ?? 4),
      provenanceOk: opts.provenanceOk ?? true,
    };
  }

  // Seeds two older samples so the 15-minute window has history, as the live ring would after 15 minutes.
  function prime(ring: OiRing, expiry: string, nowMs: number, ceStart = 1000, peStart = 500) {
    ring.record(expiry, [row(24100, ceStart, peStart)], 24100, nowMs - 15 * MIN);
    ring.record(expiry, [row(24100, ceStart - 50, peStart)], 24100, nowMs - 8 * MIN);
  }

  function input(over: Partial<ConfluenceCycleInput> & { hitMin?: number; hit?: typeof CE_HIT; prevClose?: number } = {}): { in: ConfluenceCycleInput; logs: Record<string, unknown>[] } {
    const logs: Record<string, unknown>[] = [];
    const ring = over.ring ?? new OiRing();
    const front = over.front ?? snapshot("2026-12-22");
    prime(ring, front.expiry, NOW_MS);
    const hitMin = over.hitMin ?? T10_10;
    const bars = over.bars ?? series(hitMin, over.hit ?? CE_HIT, over.prevClose);
    const now = over.now ?? new Date(ts(hitMin));
    return {
      logs,
      in: {
        now,
        bars,
        daily: over.daily === undefined ? DAILY : over.daily,
        front,
        next: over.next ?? null,
        breakerBlock: over.breakerBlock ?? null,
        tradesToday: over.tradesToday ?? 0,
        openTrade: over.openTrade ?? false,
        ring,
        evaluatedBars: over.evaluatedBars ?? new Set<string>(),
        log: (e) => logs.push(e),
      },
    };
  }

  it("trades an ATM CE when all three layers and the ₹30 guard pass", () => {
    const { in: i, logs } = input();
    const d = runConfluenceCycle(i);
    assert.equal(d.kind, "TRADE");
    if (d.kind !== "TRADE") return;
    assert.equal(d.direction, "CE");
    assert.equal(d.strike, 24100);
    assert.equal(d.entry, 45);
    assert.equal(d.stop, 25);
    assert.equal(d.target, 75);
    assert.equal(d.meta.expiryTag, null);
    assert.equal(d.meta.rolledToNextExpiry, false);
    assert.ok(logs.some((e) => e.event === "TRIGGERED"));
    assert.ok(logs.some((e) => e.event === "OI_SAMPLE"));
  });

  it("tags a 0-DTE entry before 13:30 on an expiry day", () => {
    const { in: i } = input({ front: snapshot("2026-12-15") });
    const d = runConfluenceCycle(i);
    assert.equal(d.kind, "TRADE");
    if (d.kind !== "TRADE") return;
    assert.equal(d.meta.expiryTag, "0-DTE");
    assert.equal(d.meta.rolledToNextExpiry, false);
  });

  it("rolls to the next expiry after 13:30 on an expiry day", () => {
    const late = hm(13, 35);
    const lateNowMs = Date.parse(ts(late));
    const ring = new OiRing();
    prime(ring, "2026-12-22", lateNowMs);
    const next = { ...snapshot("2026-12-22"), constituents: green(4, lateNowMs) };
    const { in: i } = input({ ring, hitMin: late, front: snapshot("2026-12-15"), next, now: new Date(ts(late)) });
    const d = runConfluenceCycle(i);
    assert.equal(d.kind, "TRADE");
    if (d.kind !== "TRADE") return;
    assert.equal(d.expiry, "2026-12-22");
    assert.equal(d.meta.rolledToNextExpiry, true);
    assert.equal(d.meta.expiryTag, null);
  });

  it("returns NEXT_EXPIRY_UNAVAILABLE after the roll when the next chain is missing", () => {
    const late = hm(13, 35);
    const d = runConfluenceCycle(input({ front: snapshot("2026-12-15"), hitMin: late, now: new Date(ts(late)) }).in);
    assert.deepEqual(d, { kind: "NONE", reason: "NEXT_EXPIRY_UNAVAILABLE" });
  });

  it("logs a NEAR_MISS with the layer readings when OI is not unwinding", () => {
    const { in: i, logs } = input({ front: snapshot("2026-12-22", { ceOi: 1100 }) });
    const d = runConfluenceCycle(i);
    assert.deepEqual(d, { kind: "NEAR_MISS", reason: "CE_OI_NOT_UNWINDING" });
    const nm = logs.find((e) => e.event === "NEAR_MISS");
    assert.ok(nm);
    assert.equal(nm.layer2, "CE_OI_NOT_UNWINDING");
    assert.equal(nm.optionLtp, 44);
  });

  it("logs a NEAR_MISS when heavyweights fail, with the count", () => {
    const { in: i, logs } = input({ front: snapshot("2026-12-22", { green: 3 }) });
    const d = runConfluenceCycle(i);
    assert.deepEqual(d, { kind: "NEAR_MISS", reason: "HEAVYWEIGHTS_3_OF_5" });
    assert.equal(logs.find((e) => e.event === "NEAR_MISS")?.layer3, "HEAVYWEIGHTS_3_OF_5");
  });

  it("returns NONE with no bars, and no signal outside a PDH/PDL break", () => {
    assert.deepEqual(runConfluenceCycle(input({ bars: [] }).in), { kind: "NONE", reason: "NO_BARS" });
    assert.deepEqual(runConfluenceCycle(input({ prevClose: 101 }).in), { kind: "NONE", reason: "NO_FRESH_BREAK" });
  });

  it("a 1st valid signal opens a paper trade, and the outcome is PAPER_OPEN", () => {
    const d = runConfluenceCycle(input().in);
    assert.equal(d.kind, "TRADE");
    assert.equal(confluenceOutcome(d), "PAPER_OPEN");
  });

  it("a 2nd valid signal on a used cap is watch only: logged as SECOND_SIGNAL_WATCH_ONLY, never TRIGGERED", () => {
    const { in: i, logs } = input({ tradesToday: 1 });
    const d = runConfluenceCycle(i);
    assert.equal(d.kind, "WATCH");
    if (d.kind !== "WATCH") return;
    assert.equal(confluenceOutcome(d), "WATCH_ONLY");
    assert.equal(d.ask, 45);
    assert.equal(d.stop, 25);
    assert.equal(d.target, 75);
    assert.equal(d.heavyweights, "4/5");
    assert.equal(d.reasons.length, 3);
    assert.equal(logs.filter((e) => e.event === "TRIGGERED").length, 0);
    const w = logs.find((e) => e.event === "SECOND_SIGNAL_WATCH_ONLY");
    assert.ok(w);
    assert.equal(w.entryAsk, 45);
    assert.equal(w.stop, 25);
    assert.equal(w.target, 75);
    assert.equal(w.heavyweights, "4/5");
  });

  it("the watch path dedupes the same signal bar across cycles", () => {
    const evaluatedBars = new Set<string>();
    const first = input({ tradesToday: 1, evaluatedBars });
    assert.equal(runConfluenceCycle(first.in).kind, "WATCH");
    const again = input({ tradesToday: 1, evaluatedBars });
    assert.deepEqual(runConfluenceCycle(again.in), { kind: "NONE", reason: "ALREADY_EVALUATED" });
    assert.equal(again.logs.filter((e) => e.event === "SECOND_SIGNAL_WATCH_ONLY").length, 0);
  });

  it("a 2nd signal that fails a layer is still a near miss, not a watch", () => {
    const d = runConfluenceCycle(input({ tradesToday: 1, front: snapshot("2026-12-22", { green: 3 }) }).in);
    assert.deepEqual(d, { kind: "NEAR_MISS", reason: "HEAVYWEIGHTS_3_OF_5" });
  });

  it("a 2nd signal at or below Rs 30 is refused, and a provenance-off 2nd signal is refused", () => {
    assert.deepEqual(runConfluenceCycle(input({ tradesToday: 1, front: snapshot("2026-12-22", { ceAsk: 30 }) }).in), { kind: "NONE", reason: "PREMIUM_AT_OR_BELOW_30" });
    assert.deepEqual(runConfluenceCycle(input({ tradesToday: 1, front: snapshot("2026-12-22", { provenanceOk: false }) }).in), { kind: "NONE", reason: "PROVENANCE_NOT_LIVE" });
  });

  it("a breaker block does not stop a watch, because nothing opens", () => {
    assert.equal(runConfluenceCycle(input({ tradesToday: 1, breakerBlock: "DAILY_LOSS" }).in).kind, "WATCH");
  });

  it("the watch alert text carries the header, the levels and the watch-only line", () => {
    const d = runConfluenceCycle(input({ tradesToday: 1 }).in);
    assert.equal(d.kind, "WATCH");
    if (d.kind !== "WATCH") return;
    const text = confluenceWatchText(d);
    assert.ok(text.includes("[CONFLUENCE — 2ND SIGNAL WATCH ONLY] — NIFTY ATM CE"));
    assert.ok(text.includes("Entry ₹45 · SL ₹25 (−20) · Target ₹75 (+30)"));
    assert.ok(text.includes("Watch only — daily paper cap (1/day) already used."));
  });

  it("parseSecondSignalWatches keeps only watch rows on the given IST day, one per bar and side", () => {
    const watch = (at: string, signalTime: string, direction = "CE") => JSON.stringify({
      event: "SECOND_SIGNAL_WATCH_ONLY", at, signalTime, direction, strike: 24100, expiry: "2026-12-15",
      entryAsk: 45, stop: 25, target: 75, oi15mCePct: -10, oi15mPePct: 2, heavyweights: "4/5", reasons: ["a", "b", "c"],
    });
    const lines = [
      watch(ts(T10_10), ts(T10_10)),
      watch(ts(T10_10), ts(T10_10)),                  // duplicate of the same bar and side: dropped
      watch(ts(hm(11, 0)), ts(hm(11, 0)), "PE"),      // a different side on another bar: kept
      watch("2026-12-22T10:10:00+05:30", "2026-12-22T10:10:00+05:30"), // another day: dropped
      JSON.stringify({ event: "TRIGGERED", at: ts(T10_10), signalTime: ts(T10_10) }),
      "not json",
    ];
    const rows = parseSecondSignalWatches(lines, "2026-12-15");
    assert.equal(rows.length, 2);
    assert.equal(rows[0].direction, "PE"); // newest first
    assert.equal(rows[1].entryAsk, 45);
  });

  it("refuses to open while a confluence trade is already open", () => {
    assert.deepEqual(runConfluenceCycle(input({ openTrade: true }).in), { kind: "NONE", reason: "TRADE_ALREADY_OPEN" });
  });

  it("dedupes a signal bar that was already decided", () => {
    const evaluatedBars = new Set<string>([ts(T10_10)]);
    assert.deepEqual(runConfluenceCycle(input({ evaluatedBars }).in), { kind: "NONE", reason: "ALREADY_EVALUATED" });
  });

  it("refuses when the lane breaker blocks, and when provenance is not live", () => {
    assert.deepEqual(runConfluenceCycle(input({ breakerBlock: "DAILY_LOSS" }).in), { kind: "NONE", reason: "BREAKER: DAILY_LOSS" });
    assert.deepEqual(runConfluenceCycle(input({ front: snapshot("2026-12-22", { provenanceOk: false }) }).in), { kind: "NONE", reason: "PROVENANCE_NOT_LIVE" });
  });

  it("skips an entry at or below Rs 30", () => {
    assert.deepEqual(runConfluenceCycle(input({ front: snapshot("2026-12-22", { ceAsk: 30 }) }).in), { kind: "NONE", reason: "PREMIUM_AT_OR_BELOW_30" });
  });
});

describe("priorSessionSeed: the 09:20 volume baseline", () => {
  const dayBar = (day: string, min: number, volume: number, close = 97): Candle => ({
    timestamp: `${day}T${pad(Math.floor(min / 60))}:${pad(min % 60)}:00+05:30`, open: close, high: close + 1, low: close - 1, close, volume,
  });
  const priorDay = Array.from({ length: 75 }, (_, k) => dayBar("2026-12-14", hm(9, 15) + 5 * k, 1000));

  it("takes the last 10 bars of the last prior session, never today's or an older day's", () => {
    const seed = priorSessionSeed([dayBar("2026-12-11", hm(9, 15), 1), ...priorDay, dayBar("2026-12-15", hm(9, 20), 5000)], "2026-12-15");
    assert.equal(seed.length, 10);
    assert.equal(seed[0]!.timestamp, "2026-12-14T14:40:00+05:30");
    assert.equal(seed.at(-1)!.timestamp, "2026-12-14T15:25:00+05:30");
    assert.ok(seed.every((c) => c.volume === 1000));
  });

  it("is empty when no prior session is present", () => {
    assert.deepEqual(priorSessionSeed([dayBar("2026-12-15", hm(9, 20), 5000)], "2026-12-15"), []);
  });

  it("lets the 09:20 bar pass layer1 on the prior session's volume baseline", () => {
    const seed = priorSessionSeed(priorDay, "2026-12-15");
    const r = layer1([...seed, bar(hm(9, 20), 99.5, 103, 99, 102, 2000)], { previousHigh: 100, previousLow: 95 });
    assert.equal(r.ok, true);
    if (r.ok) assert.equal(r.hit.direction, "CE");
  });
});

describe("confluenceStatusText: the lab row's one-line status", () => {
  it("says what the bar's cycle decided, for every decision kind", () => {
    assert.equal(confluenceStatusText({ kind: "TRADE", direction: "CE" } as ConfluenceDecision), "CE break: paper trade opened");
    assert.equal(confluenceStatusText({ kind: "WATCH", direction: "PE" } as ConfluenceDecision), "PE break: watch only (2nd signal, daily cap used)");
    assert.equal(confluenceStatusText({ kind: "NEAR_MISS", reason: "CE_OI_NOT_UNWINDING" }), "CE_OI_NOT_UNWINDING (break seen, layers failed)");
    assert.equal(confluenceStatusText({ kind: "NONE", reason: "NO_FRESH_BREAK" }), "NO_FRESH_BREAK");
  });
});
