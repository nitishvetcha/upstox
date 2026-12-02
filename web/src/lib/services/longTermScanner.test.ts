import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { DailyBar } from "../stockV2/swingV1.ts";
import type { FundamentalsBundle } from "./longTermFundamentals.ts";
import type { LongTermResult } from "./longTermEvaluator.ts";
import {
  digestText, hydrate, latestSnapshot, maybeSendDigest, refreshScan, resetLongTermState, rankPicks, runLongTermScan,
  stage1, weekKeyOf, weeklyScanDue, type LongTermSnapshot, type ScanCandidate, type ScanDeps, type StoreDeps,
} from "./longTermScanner.ts";

const NOW = new Date("2026-12-07T03:00:00Z"); // Mon 08:30 IST
function bars(from: number, to: number, volume = 2_000_000, n = 260): DailyBar[] {
  return Array.from({ length: n }, (_, i) => {
    const close = from + ((to - from) * i) / (n - 1);
    return { date: `d${i}`, open: close, high: close * 1.01, low: close * 0.99, close, volume };
  });
}
function spiked(b: DailyBar[]): DailyBar[] {
  return b.map((x, i) => (i === 100 ? { ...x, high: x.close * 3 } : x));
}
const cand = (symbol: string, b: DailyBar[]): ScanCandidate => ({ symbol, name: symbol, isin: `INE${symbol}`, instrumentKey: `NSE_EQ|${symbol}`, bars: b });
const fundamentals = (): FundamentalsBundle => ({
  isin: "x", fetchedAt: NOW.toISOString(), errors: [],
  keyRatios: { "P/E": { company: 20, sector: 25 }, "P/B": { company: 3, sector: 4 }, ROE: { company: 18, sector: 16 }, ROCE: { company: 20, sector: 17 } },
  revenue: [{ period: "a", value: 1, change: 12 }], netProfit: [{ period: "a", value: 1, change: 15 }],
  liabilityToAsset: [{ period: "a", ratio: 0.5 }], operatingCashFlow: [{ period: "a", value: 3, change: null }],
  holdings: { promoters: [{ period: "a", value: 50 }, { period: "b", value: 49 }], fii: [{ period: "a", value: 10 }, { period: "b", value: 9 }], other_dii: [{ period: "a", value: 5 }, { period: "b", value: 5 }] },
  corporateActions: null,
});

describe("stage 1 pre-filter", () => {
  it("keeps only liquid, uptrending, non-volatile stocks and ranks them by closeness to the 52-week high", () => {
    const { passed, screened } = stage1([
      cand("UP_NEAR", bars(100, 200)),
      cand("UP_FAR", spiked(bars(100, 150))), // an earlier spike puts the 52-week high far above the last close
      cand("DOWN", bars(200, 100)),
      cand("ILLIQUID", bars(100, 200, 100)),
      cand("SHORT", bars(100, 200, 2_000_000, 120)),
    ]);
    assert.equal(screened, 4, "SHORT has too little history and is not screened");
    assert.deepEqual(passed.map((c) => c.symbol), ["UP_NEAR", "UP_FAR"]);
  });

  it("applies the top-N cap", () => {
    const many = Array.from({ length: 40 }, (_, i) => cand(`S${i}`, bars(100, 200 + i)));
    assert.equal(stage1(many).passed.length, 25);
  });
});

describe("ranking", () => {
  const r = (symbol: string, verdict: LongTermResult["verdict"], score: number) => ({ symbol, verdict, score }) as LongTermResult;
  it("keeps only CORE and ACCUMULATE_ON_DIPS, core first, then by score", () => {
    const picks = rankPicks([r("A", "POSITIONAL_ONLY", 90), r("B", "ACCUMULATE_ON_DIPS", 70), r("C", "CORE_ACCUMULATE", 60), r("D", "CORE_ACCUMULATE", 80), r("E", "AVOID", 99), r("F", "WATCHLIST_DOWNTREND", 95)]);
    assert.deepEqual(picks.map((p) => p.symbol), ["D", "C", "B"], "a downtrend watchlist name is never a weekly pick");
  });

  it("returns at most five picks", () => {
    const many = Array.from({ length: 8 }, (_, i) => r(`S${i}`, "CORE_ACCUMULATE", 50 + i));
    assert.equal(rankPicks(many).length, 5);
  });
});

describe("weekly schedule", () => {
  it("keys the week by the IST Monday, and a complete snapshot for that week makes the scan not due", () => {
    assert.equal(weekKeyOf(NOW), "2026-12-07");
    assert.equal(weekKeyOf(new Date("2026-12-13T10:00:00Z")), "2026-12-07", "Sunday belongs to the week that started Monday");
    const snap = { weekKey: "2026-12-07", status: "COMPLETE" } as LongTermSnapshot;
    assert.equal(weeklyScanDue(snap, "2026-12-07"), false);
    assert.equal(weeklyScanDue(snap, "2026-12-14"), true);
    assert.equal(weeklyScanDue(null, "2026-12-07"), true);
  });
});

describe("two-stage scan", () => {
  it("throttles fundamentals calls between candidates, and keeps going when one fails", async () => {
    const sleeps: number[] = [];
    const deps: ScanDeps = {
      candidates: async () => [cand("AAA", bars(100, 200)), cand("BBB", bars(100, 190))],
      fundamentals: async (isin) => {
        if (isin === "INEBBB") throw new Error("upstream down");
        return fundamentals();
      },
      sleep: async (ms) => { sleeps.push(ms); },
      now: () => NOW,
      capital: 25_000,
    };
    const snap = await runLongTermScan(deps, "MANUAL");
    assert.deepEqual(sleeps, [1_200], "one pause between the two fundamentals calls, none before the first");
    assert.equal(snap.evaluated, 2);
    assert.equal(snap.status, "COMPLETE");
    assert.ok(snap.partialCount >= 1, "the failed candidate is evaluated as partial data");
  });
});

describe("persistence, hydration and the scan lock", () => {
  let saved: LongTermSnapshot[];
  const store = (load: StoreDeps["load"]): StoreDeps => ({ load, save: async (s) => { saved.push(s); return true; } });
  const deps = (): ScanDeps => ({
    candidates: async () => [cand("AAA", bars(100, 200))],
    fundamentals: async () => fundamentals(),
    sleep: async () => {},
    now: () => NOW,
    capital: 25_000,
  });
  beforeEach(() => { resetLongTermState(); saved = []; });

  it("cold start: an unreadable store refuses the scan, so nothing is overwritten", async () => {
    const s = store(async () => ({ ok: false }));
    assert.equal(await hydrate(s), false);
    const snap = await refreshScan(deps(), s, "MANUAL");
    assert.equal(snap.status, "UNAVAILABLE");
    assert.equal(saved.length, 0);
    assert.equal((await latestSnapshot(s)).available, false);
  });

  it("cold start: a readable store restores the last snapshot before any scan", async () => {
    const last = { weekKey: "2026-11-30", status: "COMPLETE", picks: [] } as unknown as LongTermSnapshot;
    const s = store(async () => ({ ok: true, snapshot: last }));
    const got = await latestSnapshot(s);
    assert.equal(got.available, true);
    assert.equal(got.snapshot?.weekKey, "2026-11-30");
  });

  it("single-flight: a second refresh while one runs returns the same scan", async () => {
    const s = store(async () => ({ ok: true, snapshot: null }));
    const d = deps();
    const slow = { ...d, candidates: async () => { await new Promise((r) => setTimeout(r, 20)); return d.candidates(); } };
    const a = refreshScan(slow, s, "MANUAL");
    const b = refreshScan(slow, s, "MANUAL");
    assert.equal(a, b);
    await a;
    assert.equal(saved.length, 1, "one scan, one write");
  });
});

describe("weekly digest", () => {
  it("sends once per week, only when there are picks", async () => {
    const sent: string[] = [];
    const send = async (t: string) => { sent.push(t); return { success: true }; };
    const store: StoreDeps = { load: async () => ({ ok: true, snapshot: null }), save: async () => true };
    const snap = { weekKey: "2026-12-07", status: "COMPLETE", digestWeek: null, picks: [{ symbol: "AAA", verdict: "CORE_ACCUMULATE", score: 80, horizon: { label: "12–36+ Months (Core Long-Term)" } }] } as unknown as LongTermSnapshot;
    assert.equal(await maybeSendDigest(snap, store, send), true);
    assert.equal(await maybeSendDigest({ ...snap, digestWeek: "2026-12-07" }, store, send), false, "already sent this week");
    assert.equal(await maybeSendDigest({ ...snap, picks: [] }, store, send), false, "no picks, no digest");
    assert.equal(sent.length, 1);
    assert.match(digestText(snap), /AAA/);
  });
});
