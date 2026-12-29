import { procRec, seedLiveBooks } from "../testFixtures/liveDepth.ts";
// Strategy Lab end to end on a simulated market session. Deterministic: a fixed IST clock, synthetic 1-minute index and
// futures bars, and the mock option chain. Everything after the bars is production code: the collector, runOpenFlow, the
// paper engine's exit rules in cycle order (evaluate, then sweep deadlines), the opportunity status sync and the readiness
// comparison. It proves the wiring. It does not prove the strategy makes money on live data.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import type { Candle, Snapshot, UnderlyingId } from "../types.ts";
import { mockSnapshotTradeInputs } from "../testFixtures/mockSnapshotTradeInputs.ts";
import { resampleSessions, withVolume } from "./bars.ts";
import { profileOf } from "./profiles.ts";

const DAY = "2026-10-05";
const at = (hhmm: string) => new Date(`${DAY}T${hhmm}:00+05:30`);
const clock = (minute: number) => `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
const plus = (date: Date, minutes: number) => new Date(date.getTime() + minutes * 60_000);

// The open gate rejects MOCK provenance, so the fixture's sources are relabelled LIVE (as the open-route integration test does).
function liveSnapshot(now: Date): Snapshot {
  const s = mockSnapshotTradeInputs("nifty", now) as unknown as Record<string, unknown>;
  const live = { source: "LIVE", provider: "UPSTOX", fetchedAt: now.toISOString(), lastTradeTime: now.toISOString() };
  const sources = s.sources as Record<string, unknown>;
  for (const k of Object.keys(sources)) sources[k] = live;
  if (s.breadth) (s.breadth as Record<string, unknown>).source = live;
  return s as unknown as Snapshot;
}

type Bars = { spot: Candle[]; futures: Candle[] };
// The opening range is 1.0 point wide (99.5 to 100.5): 0.5x this daily ATR, inside the candle lane's 0.35x-1.20x band.
const E2E_DAILY = { priorHigh: 0, priorLow: 1e9, atr14: 2 };
// One minute: [minute, open, high, low, close, futures volume].
type Row = [number, number, number, number, number, number];

// Builds one 1-minute bar pair per row. Index spot carries no volume; the futures bar carries it.
function bars(rows: Row[]): Bars {
  const spot: Candle[] = [];
  const futures: Candle[] = [];
  for (const [minute, o, h, l, c, volume] of rows) {
    const timestamp = `${DAY}T${clock(minute)}:00+05:30`;
    spot.push({ timestamp, open: o, high: h, low: l, close: c, volume: null });
    futures.push({ timestamp, open: o, high: h, low: l, close: c, volume });
  }
  return { spot, futures };
}

// One bucket of `minutes` one-minute rows that aggregates back to this open, high, low, close and total volume.
function bucket(start: number, minutes: number, o: number, h: number, l: number, c: number, volume: number): Row[] {
  const mid = (o + c) / 2;
  return Array.from({ length: minutes }, (_, k): Row => [start + k, k === 0 ? o : mid, h, l, k === minutes - 1 ? c : mid, volume / minutes]);
}

// Five-minute buckets. The opening range (09:15-09:30) tops out at 100.5. Six warm-up buckets drift up to 100.4 by 09:55, which
// gives the 15m trend three closed buckets (htf.ts). The 10:00 bucket closes at 101.0 on 2x volume: a 0.5-point break with RSI
// about 71, EMA9 above EMA21, close above VWAP, and a body of 75%. The 10:05 bucket pulls back to the range edge (low 100.5) and
// closes bullish above it: that first pullback is the entry, so the signal is recorded at 10:05 and is complete by 10:12.
function candleSession(): Bars {
  let prev = 99.9;
  const warm = [100.2, 100.25, 100.3, 100.3, 100.35, 100.4].flatMap((close, k) => {
    const rows = bucket(570 + 5 * k, 5, prev, Math.max(prev, close) + 0.05, Math.min(prev, close) - 0.05, close, 5000);
    prev = close;
    return rows;
  });
  return bars([
    ...bucket(555, 5, 100, 100.5, 99.5, 100, 5000),
    ...bucket(560, 5, 100, 100.5, 99.8, 100.4, 5000),
    ...bucket(565, 5, 100.4, 100.5, 99.8, 99.9, 5000),
    ...warm,
    ...bucket(600, 5, 100.4, 101.1, 100.3, 101.0, 10000),
    ...bucket(605, 5, 100.6, 101, 100.5, 100.9, 10000),
  ]);
}

// Five-minute trend pullback (the lab-scalp-2m lane since 2026-12-08). Warm-up as above, then a 10:00 bucket that dips to VWAP
// (low 100.1) and closes back above it, then a 10:05 bucket that closes above that pullback high on 2x volume.
function pullbackSession(): Bars {
  const warm = [100.2, 100.25, 100.3, 100.3, 100.35, 100.4].flatMap((close, k) => bucket(570 + 5 * k, 5, close - 0.05, close + 0.1, close - 0.1, close, 5000));
  return bars([
    ...bucket(555, 5, 100, 100.5, 99.5, 100, 5000),
    ...bucket(560, 5, 100, 100.5, 99.8, 100.4, 5000),
    ...bucket(565, 5, 100.4, 100.5, 99.8, 99.9, 5000),
    ...warm,
    ...bucket(600, 5, 100.45, 100.55, 100.1, 100.5, 10000),
    ...bucket(605, 5, 100.45, 100.9, 100.4, 100.85, 10000),
  ]);
}

// The index feed the collector sees: completed bars only (as the provider filters them), volume from the futures.
// `lane` keeps each test to one profile's bar size, so a candle session cannot also produce a scalp signal.
function feed(session: Bars, now: Date, lane: number) {
  return async (index: UnderlyingId, barMinutes: number): Promise<Candle[]> => {
    if (index !== "nifty" || barMinutes !== lane) return [];
    const spot = resampleSessions(session.spot, barMinutes).flat();
    const futures = resampleSessions(session.futures, barMinutes).flat();
    return withVolume(spot, futures).filter((c) => Date.parse(c.timestamp) + barMinutes * 60_000 <= now.getTime());
  };
}

async function loadModules() {
  const collector = await import("./collector.ts");
  const store = await import("../services/paperOpportunityStore.ts");
  const flow = await import("../services/paperOpportunityOpenFlow.ts");
  const openDeps = await import("../services/paperOpenDeps.ts");
  const paperStore = await import("../services/paperStore.ts");
  const sync = await import("../services/paperOpportunitySync.ts");
  const comparison = await import("./comparison.ts");
  const risk = await import("../services/paperPortfolioRiskContext.ts");
  return { collector, store, flow, openDeps, paperStore, sync, comparison, risk };
}

describe("Strategy Lab end to end (simulated market session)", () => {
  const root = path.join(process.cwd(), ".test-data", `e2e-lab-${randomUUID()}`);
  let m: Awaited<ReturnType<typeof loadModules>>;

  before(async () => {
    // Every paper store is pointed into this run's temp root, so nothing reaches the local .data folder.
    // testIsolation.ts does not cover PAPER_TRADES_DIR, so it is set here explicitly.
    fs.mkdirSync(root, { recursive: true });
    process.env.APP_DATA_DIR = root;
    // Default production config leaves ACCOUNT_CAPITAL unset (exec-v1 stays on ₹1,00,000 / 1%; lab uses ₹5,00,000 / 1%).
    delete process.env.ACCOUNT_CAPITAL;
    // No live token for any test, so the live gate fails closed instead of reaching Upstox (as `npm test` does).
    process.env.UPSTOX_TOKEN_FILE = path.join(root, "no-upstox-token.json");
    delete process.env.UPSTOX_ANALYTICS_TOKEN;
    process.env.PAPER_TRADES_DIR = path.join(root, "trades");
    process.env.PAPER_OPPORTUNITY_DIR = path.join(root, "opportunities");
    // The same two paths `npm test` pins: the SQLite ledger and session evidence (which throws in tests if unset).
    process.env.PAPER_LEDGER_DB_PATH = path.join(root, "paper_ledger.db");
    process.env.SESSION_EVIDENCE_DIR = path.join(root, "sessions");
    m = await loadModules();
  });

  after(() => {
    m?.openDeps.setOpenSnapshotProviderForTests(null);
    fs.rmSync(root, { recursive: true, force: true });
  });

  // The order paperCycle uses: evaluate the open trades, then sweep the deadline-passed ones at their last mark.
  function cycle(snapshot: Snapshot, now: Date) {
    const engine = m.paperStore.getPaperTradingEngine();
    engine.evaluateOpenTrades(snapshot, now);
    engine.closeDeadlineTrades(now);
  }

  it("lab-candle-5m: an opening-range breakout becomes an opportunity, an isolated paper trade, held untimed to the 15:15 square-off", async () => {
    const now = at("10:12");
    const snapshot = liveSnapshot(now);

    const collected = await m.collector.collectLabOpportunities({
      now: () => now,
      candles: feed(candleSession(), now, 5),
      snapshot: async () => snapshot,
      provenanceOk: () => true,
      dailyContext: () => E2E_DAILY,
      existing: () => m.store.listPaperOpportunities(),
      save: (o) => m.store.savePaperOpportunity(o),
    });
    assert.deepEqual(collected.errors, []);
    assert.deepEqual(collected.blocked, []);
    const created = collected.created.map((id) => m.store.getPaperOpportunity(id)!);
    const opp = created.find((o) => o.strategyProfile === "lab-candle-5m")!;
    assert.ok(opp, "the candle lane records its first-pullback breakout");
    assert.equal(opp.strategyProfile, "lab-candle-5m");
    assert.equal(opp.labMeta?.patternName, "ORB_5M_BREAKOUT");
    assert.equal(opp.labMeta?.volumeSource, "FUTURES");

    m.openDeps.setOpenSnapshotProviderForTests(async () => snapshot, () => now);
    seedLiveBooks(snapshot, now.getTime());
    const response = await m.flow.runOpenFlow(opp.id);
    const body = (await response.json()) as { code: string; tradeId?: string };
    assert.equal(response.status, 201, JSON.stringify(body));
    const engine = m.paperStore.getPaperTradingEngine();
    const tradeOf = () => engine.getTrades().find((t) => t.id === body.tradeId)!;
    assert.equal(tradeOf().strategyProfile, "lab-candle-5m");
    assert.equal(tradeOf().status, "OPEN");
    assert.equal(tradeOf().stopLoss, opp.stop, "the premium stop is the opportunity's stop");

    // The candle lane is untimed (LAB_EXIT_MODE): no 25-minute exit, so the trade is still held at 25 minutes.
    cycle(snapshot, plus(now, 25));
    assert.equal(tradeOf().status, "OPEN", "still held at 25 minutes");
    cycle(snapshot, at("15:15"));
    assert.equal(tradeOf().status, "CLOSED");
    assert.equal(tradeOf().exitReason, "EOD_SQUARE_OFF");

    m.sync.syncLinkedOpportunities();
    assert.equal(m.store.getPaperOpportunity(opp.id)?.status, "EOD_EXIT", "the opportunity closes at the square-off, the same status every EOD exit gets");

    const rows = m.comparison.labComparison(m.store.listPaperOpportunities(), engine.getTrades());
    const candleRow = rows.find((r) => r.profile === "lab-candle-5m")!;
    assert.equal(candleRow.signals, 1);
    assert.equal(candleRow.openTrades, 0);
    assert.equal(candleRow.closedTrades, 1);
    assert.equal(engine.getTrades().filter((t) => profileOf(t) === "exec-v1").length, 0, "no exec-v1 trade in a lab-only session");
    assert.equal(m.risk.paperPortfolioRiskContext(engine.getTrades()).openPositionsCount, 0, "the closed lab trade holds no risk");
  });

  it("a signal rolled to the next expiry opens on that chain, is priced only from it, and reads the clock after loading", async () => {
    const start = at("13:40");
    const loaded = new Date(start.getTime() + 5_000); // the chain takes 5 s; the live book moves on meanwhile
    const next = { ...liveSnapshot(loaded), expiry: "2026-10-13" };
    const front = { ...liveSnapshot(loaded), expiry: DAY };
    const row = next.chain.reduce((a, b) => (Math.abs(b.strike - next.spot) < Math.abs(a.strike - next.spot) ? b : a));
    const { createPaperOpportunity } = await import("../services/paperOpportunityMonitor.ts");
    const record = () => {
      const o = createPaperOpportunity({
        instrumentType: "OPTION", underlying: "NIFTY", symbol: null, instrumentKey: row.call.instrumentKey ?? null, optionType: "CE", strike: row.strike,
        expiry: next.expiry, strategyType: "Confluence NIFTY Scanner", direction: "BULLISH", entry: row.call.ask!, stop: row.call.ask! - 20,
        target1: row.call.ask! + 30, target2: row.call.ask! + 30, spotAtEntry: next.spot, iv: row.call.iv, delta: row.call.delta, oi: row.call.oi,
        volume: row.call.volume, spread: null, score: 0, confidence: 0, grade: "UNGRADED", signalAgreement: 0, regime: "BULLISH", eventRisk: null,
        reasons: [], reasonCodes: [], strategyVersion: "test", source: "LIVE", provenance: "LIVE_COLLECTOR", strategyProfile: "lab-nifty-confluence",
      });
      m.store.savePaperOpportunity(o);
      return o;
    };
    const open = async (id: string) => (await (await m.flow.runOpenFlow(id)).json()) as { code: string; reasons?: string[]; tradeId?: string };

    m.openDeps.setOpenSnapshotProviderForTests(async () => front, () => loaded);
    const refused = await open(record().id);
    assert.match(refused.reasons!.join(), /no live chain for expiry 2026-10-13/, "the expiring chain never stands in for the rolled one");

    let clockNow = start;
    m.openDeps.setOpenSnapshotProviderForTests(async () => { clockNow = loaded; return next; }, () => clockNow);
    seedLiveBooks(next, loaded.getTime());
    const opened = await open(record().id);
    assert.equal(opened.code, "OPENED", JSON.stringify(opened));
    const engine = m.paperStore.getPaperTradingEngine();
    const trade = () => engine.getTrades().find((t) => t.id === opened.tradeId)!;
    assert.equal(trade().expiry, "2026-10-13");

    engine.evaluateOpenTrades(front, loaded, front.expiry);
    assert.notEqual(trade().monitoring?.status, "STALE_QUOTES", "the front chain's pass leaves the rolled trade alone");
    engine.evaluateOpenTrades(next, loaded, next.expiry);
    assert.equal(trade().monitoring?.status, "OK");
    engine.closeDeadlineTrades(at("15:15"));
  });

  it("lab-scalp-2m: the 5-minute trend pullback feed records a paper signal (owner decision 2026-12-29: paper evidence)", async () => {
    const now = at("10:12");
    const snapshot = liveSnapshot(now);

    const collected = await m.collector.collectLabOpportunities({
      now: () => now,
      candles: feed(pullbackSession(), now, 5),
      snapshot: async () => snapshot,
      provenanceOk: () => true,
      dailyContext: () => E2E_DAILY,
      existing: () => m.store.listPaperOpportunities(),
      save: (o) => m.store.savePaperOpportunity(o),
    });
    assert.deepEqual(collected.errors, []);
    const created = collected.created.map((id) => m.store.getPaperOpportunity(id)!);
    assert.equal(created.filter((o) => o.strategyProfile === "lab-scalp-2m").length, 1, "the pullback lane records its signal in paper");
  });

  it("a halted lab lane still opens its paper trade and tags it afterHalt (owner decision 2026-12-29)", async () => {
    const now = at("10:12");
    const snapshot = liveSnapshot(now);
    const opp = m.store.listPaperOpportunities().find((o) => o.strategyProfile === "lab-scalp-2m" && o.status === "OPEN" && !o.openedPaperTradeId);
    assert.ok(opp, "the pullback signal from the test above is still open");
    const { labCircuitBreakers } = await import("../services/portfolioCircuitBreaker.ts");
    const breaker = labCircuitBreakers["lab-scalp-2m"];
    const real = breaker.canOpenTrade.bind(breaker);
    breaker.canOpenTrade = () => ({ allowed: false, reason: "DAILY HALT (test)" }) as ReturnType<typeof real>;
    try {
      m.openDeps.setOpenSnapshotProviderForTests(async () => snapshot, () => now);
      seedLiveBooks(snapshot, now.getTime());
      const response = await m.flow.runOpenFlow(opp.id);
      const body = (await response.json()) as { tradeId?: string };
      assert.equal(response.status, 201, JSON.stringify(body));
      const trade = m.paperStore.getPaperTradingEngine().getTrades().find((t) => t.id === body.tradeId)!;
      assert.equal(trade.afterHalt, "DAILY HALT (test)");
      m.paperStore.getPaperTradingEngine().closeDeadlineTrades(at("15:15"));
    } finally {
      breaker.canOpenTrade = real;
    }
  });

  it("default production config opens a 1-lot NIFTY ATM lab trade while exec-v1 keeps its own capital and trades one paper lot above its limit", async () => {
    const prevCapital = process.env.ACCOUNT_CAPITAL;
    delete process.env.ACCOUNT_CAPITAL;
    try {
      const now = at("10:07");
      const baseSnap = liveSnapshot(now);
      const atmStrike = Math.round(baseSnap.spot / 50) * 50;
      const snapshot: Snapshot = {
        ...baseSnap,
        lotSize: 65,
        chain: baseSnap.chain.map((r) =>
          r.strike === atmStrike
            ? { ...r, call: { ...r.call, ltp: 150, bid: 149.5, ask: 150, instrumentKey: r.call.instrumentKey ?? "NSE_FO|TEST_ATM_CE" } }
            : r,
        ),
      };
      const { buildLabAnalysis } = await import("./premium.ts");
      const labAnalysis = buildLabAnalysis(snapshot, { profile: "lab-candle-5m", direction: "LONG", strike: atmStrike, optionType: "CE" }, now);
      assert.ok(labAnalysis.plan, "lab analysis produces a plan for NIFTY ATM 1-lot CE");

      const engine = m.paperStore.getPaperTradingEngine();
      // Close or keep clear: open a fresh 1-lot lab trade with ACCOUNT_CAPITAL unset
      const labRes = procRec(engine, labAnalysis, now, undefined, { strategyProfile: "lab-candle-5m" });
      assert.equal(labRes.created, true, labRes.reason);
      assert.equal(labRes.trade?.lots, 1, "1 lot of NIFTY (65 qty) fits within ₹5,00,000 / 1% (₹5,000) risk cap");
      assert.equal(labRes.trade?.quantity, 65);
      assert.equal(labRes.trade?.riskConfigSnapshot?.accountCapital, 500_000);
      assert.equal(labRes.trade?.riskConfigSnapshot?.riskPerTradePercent, 1);

      // exec-v1 portfolio summary and risk ceiling remain strictly ₹1,00,000 / 1% (₹1,000)
      assert.equal(engine.getPortfolioSummary("exec-v1").startingCapital, 100_000);
      assert.equal(engine.getPortfolioSummary("lab-candle-5m").startingCapital, 500_000);

      process.env.ACCOUNT_CAPITAL = "100000";
      const execPlan = {
        ...labAnalysis,
        plan: {
          ...labAnalysis.plan!,
          strategy: "Long Call" as const,
          credit: false,
          entry: 150,
          stop: 112.5,
          target1: 206.25,
          target2: 243.75,
          rr: 1.5,
          legs: [{ side: "BUY" as const, type: "CE" as const, strike: atmStrike, ltp: 150 }],
        },
      };
      // Paper only (owner decision 2026-12-24): above the per-trade limit Exec-V1 still trades one lot; the daily loss limit still refuses.
      const locked = procRec(engine, execPlan, now, { realizedDailyLoss: 100_000 });
      assert.equal(locked.created, false);
      assert.match(locked.reason, /RISK_REJECTED: .*daily loss/i);
      const mcx = procRec(engine, { ...execPlan, snapshot: { ...execPlan.snapshot, index: "crudeoil" as Snapshot["index"] } }, now);
      assert.equal(mcx.created, false, "commodities get no one-lot allowance");
      assert.match(mcx.reason, /^RISK_REJECTED: one lot risks ₹\d+, above the ₹1000 per-trade limit$/);
      process.env.ACCOUNT_CAPITAL = "25000";
      const execRes = procRec(engine, execPlan, now);
      assert.equal(execRes.created, true, execRes.reason);
      assert.equal(execRes.trade?.lots, 1);
      assert.ok(execRes.trade!.riskAmount > 250, "one lot risks more than the 1% limit of ₹250");
    } finally {
      if (prevCapital === undefined) delete process.env.ACCOUNT_CAPITAL;
      else process.env.ACCOUNT_CAPITAL = prevCapital;
    }
  });

  it("refuses a strike whose one lot risks more than the ₹7,500 one-lot floor, and names that limit", async () => {
    const now = at("10:07");
    const baseSnap = liveSnapshot(now);
    const atmStrike = Math.round(baseSnap.spot / 50) * 50;
    // 500 premium on a 65-lot: the 25% stop risks about ₹8,100 a lot, above even the ₹7,500 one-lot floor, so it is refused.
    const snapshot: Snapshot = {
      ...baseSnap,
      lotSize: 65,
      chain: baseSnap.chain.map((r) =>
        r.strike === atmStrike
          ? { ...r, call: { ...r.call, ltp: 500, bid: 499.5, ask: 500, instrumentKey: r.call.instrumentKey ?? "NSE_FO|TEST_ATM_CE_500" } }
          : r,
      ),
    };
    const { buildLabAnalysis } = await import("./premium.ts");
    const analysis = buildLabAnalysis(snapshot, { profile: "lab-candle-5m", direction: "LONG", strike: atmStrike, optionType: "CE" }, now);
    assert.ok(analysis.plan, "the contract is tradeable, so the refusal comes from sizing");
    const res = procRec(m.paperStore.getPaperTradingEngine(), analysis, now, undefined, { strategyProfile: "lab-candle-5m" });
    assert.equal(res.created, false);
    assert.match(res.reason, /^RISK_REJECTED: one lot risks ₹\d+, above the ₹7500 one-lot limit$/);
  });
});

// The live entry point: outside market hours, or without a connected Upstox credential, it must record nothing.
describe("runLabCollection gate (fail closed)", () => {
  before(() => {
    process.env.MARKET_DATA_PROVIDER = "upstox";
  });
  after(() => {
    delete process.env.MARKET_DATA_PROVIDER;
  });

  it("collects nothing before the 09:15 open, even with the Upstox provider selected", async () => {
    const { runLabCollection } = await import("./live.ts");
    assert.deepEqual(await runLabCollection(at("08:30")), { created: [], errors: [], blocked: [] });
  });

  it("inside market hours with no connected Upstox credential, records nothing and reports the failure", async () => {
    const { runLabCollection } = await import("./live.ts");
    const result = await runLabCollection(at("10:07"));
    assert.equal(result.created.length, 0);
    assert.ok(result.errors.length >= 1, "the missing connection is reported, not swallowed");
  });
});
