import { procRec } from "../testFixtures/liveDepth.ts";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { mockSnapshotTradeInputs } from "../testFixtures/mockSnapshotTradeInputs.ts";
import { buildLabAnalysis } from "./premium.ts";
import { LAB_ACCOUNT_CAPITAL } from "./profiles.ts";
import type { Snapshot } from "../types.ts";

const TEST_TOKEN = "a".repeat(48);
const NOW = new Date("2026-10-05T07:00:00Z");

function liveSnap(now: Date): Snapshot {
  const s = mockSnapshotTradeInputs("nifty", now) as unknown as Record<string, unknown>;
  const live = { source: "LIVE", provider: "UPSTOX", fetchedAt: now.toISOString(), lastTradeTime: now.toISOString() };
  const sources = s.sources as Record<string, unknown>;
  for (const k of Object.keys(sources)) sources[k] = live;
  if (s.breadth) (s.breadth as Record<string, unknown>).source = live;
  return s as unknown as Snapshot;
}

describe("Strategy Lab API & session-monitor profile isolation", () => {
  const root = path.join(process.cwd(), ".test-data", `lab-iso-${randomUUID()}`);
  let prevOperator: string | undefined;

  let tradesRoute: typeof import("../../app/api/paper-trading/trades/route.ts");
  let paperTradesAliasRoute: typeof import("../../app/api/paper-trades/route.ts");
  let portfolioRoute: typeof import("../../app/api/paper-trading/portfolio/route.ts");
  let oppsRoute: typeof import("../../app/api/paper-opportunities/route.ts");
  let paperStore: typeof import("../services/paperStore.ts");
  let oppStore: typeof import("../services/paperOpportunityStore.ts");
  let oppMonitor: typeof import("../services/paperOpportunityMonitor.ts");
  let monitorRunner: typeof import("../services/paperTradeMonitorRunner.ts");

  before(async () => {
    fs.mkdirSync(root, { recursive: true });
    prevOperator = process.env.OPERATOR_TOKEN;
    process.env.OPERATOR_TOKEN = TEST_TOKEN;
    process.env.ACCOUNT_CAPITAL = "100000";
    process.env.PAPER_TRADES_DIR = path.join(root, "trades");
    process.env.PAPER_OPPORTUNITY_DIR = path.join(root, "opportunities");
    process.env.PAPER_LEDGER_DB_PATH = path.join(root, "paper_ledger.db");
    process.env.SESSION_EVIDENCE_DIR = path.join(root, "sessions");
    process.env.MONITOR_LOG_DIR = path.join(root, "monitor-logs");

    const g = globalThis as unknown as { __upstoxPaperEngine?: unknown };
    delete g.__upstoxPaperEngine;

    tradesRoute = await import("../../app/api/paper-trading/trades/route.ts");
    paperTradesAliasRoute = await import("../../app/api/paper-trades/route.ts");
    portfolioRoute = await import("../../app/api/paper-trading/portfolio/route.ts");
    oppsRoute = await import("../../app/api/paper-opportunities/route.ts");
    paperStore = await import("../services/paperStore.ts");
    oppStore = await import("../services/paperOpportunityStore.ts");
    oppMonitor = await import("../services/paperOpportunityMonitor.ts");
    monitorRunner = await import("../services/paperTradeMonitorRunner.ts");

    const baseSnap = liveSnap(NOW);
    const atmStrike = Math.round(baseSnap.spot / 50) * 50;
    const snap: Snapshot = {
      ...baseSnap,
      lotSize: 65,
      chain: baseSnap.chain.map((r) =>
        r.strike === atmStrike
          ? { ...r, call: { ...r.call, ltp: 100, bid: 99.8, ask: 100, instrumentKey: r.call.instrumentKey ?? "NSE_FO|ISO_CE" } }
          : r,
      ),
    };

    const engine = paperStore.getPaperTradingEngine();
    // 1. Open one exec-v1 trade (affordable at 100k / 1%: risk per unit = 8 -> 65 * 8 = 520 <= 1000)
    const labTemplate = buildLabAnalysis(snap, { profile: "lab-candle-5m", direction: "LONG", strike: atmStrike, optionType: "CE" }, NOW);
    const execAnalysis = {
      ...labTemplate,
      plan: {
        ...labTemplate.plan!,
        strategy: "Long Call" as const,
        credit: false,
        entry: 100,
        stop: 92,
        target1: 112,
        target2: 120,
        rr: 1.5,
        legs: [{ side: "BUY" as const, type: "CE" as const, strike: atmStrike, ltp: 100 }],
      },
    };
    const execRes = procRec(engine, execAnalysis, NOW, undefined, { opportunityId: "opp-exec-1" });
    assert.equal(execRes.created, true, execRes.reason);

    // 2. Open one lab-candle-5m trade and one lab-scalp-2m trade
    const candleAnalysis = buildLabAnalysis(snap, { profile: "lab-candle-5m", direction: "LONG", strike: atmStrike, optionType: "CE" }, NOW);
    const scalpAnalysis = buildLabAnalysis(snap, { profile: "lab-scalp-2m", direction: "LONG", strike: atmStrike, optionType: "CE" }, NOW);
    assert.equal(procRec(engine, candleAnalysis, NOW, undefined, { opportunityId: "opp-lab-c", strategyProfile: "lab-candle-5m" }).created, true);
    assert.equal(procRec(engine, scalpAnalysis, NOW, undefined, { opportunityId: "opp-lab-s", strategyProfile: "lab-scalp-2m" }).created, true);

    // 3. Save matching opportunities (1 exec-v1 + 1 lab-candle-5m)
    oppStore.savePaperOpportunity(oppMonitor.createPaperOpportunity({
      instrumentType: "OPTION", underlying: "NIFTY", symbol: null, instrumentKey: "NSE_FO|ISO_CE",
      optionType: "CE", strike: atmStrike, expiry: snap.expiry, strategyType: "Long Call", direction: "BULLISH",
      entry: 100, stop: 92, target1: 112, target2: 120, spotAtEntry: snap.spot,
      score: 75, confidence: 75, grade: "A", signalAgreement: 4, regime: "BULLISH",
      reasons: ["test exec-v1"], strategyVersion: "11.4",
      source: "LIVE", provenance: "LIVE_COLLECTOR", strategyProfile: "exec-v1",
    }));
    oppStore.savePaperOpportunity(oppMonitor.createPaperOpportunity({
      instrumentType: "OPTION", underlying: "NIFTY", symbol: null, instrumentKey: "NSE_FO|ISO_CE",
      optionType: "CE", strike: atmStrike, expiry: snap.expiry, strategyType: "Lab Candle 5m ORB", direction: "BULLISH",
      entry: 100, stop: 75, target1: 137.5, target2: 150, spotAtEntry: snap.spot,
      score: 0, confidence: 0, grade: "UNGRADED", signalAgreement: 0, regime: "BULLISH",
      reasons: ["test lab-candle-5m"], strategyVersion: "lab/v2",
      source: "LIVE", provenance: "LIVE_COLLECTOR", strategyProfile: "lab-candle-5m",
    }));
  });

  after(() => {
    const g = globalThis as unknown as { __upstoxPaperEngine?: unknown };
    delete g.__upstoxPaperEngine;
    if (prevOperator === undefined) delete process.env.OPERATOR_TOKEN;
    else process.env.OPERATOR_TOKEN = prevOperator;
    delete process.env.ACCOUNT_CAPITAL;
    delete process.env.PAPER_TRADES_DIR;
    delete process.env.PAPER_OPPORTUNITY_DIR;
    delete process.env.PAPER_LEDGER_DB_PATH;
    delete process.env.SESSION_EVIDENCE_DIR;
    delete process.env.MONITOR_LOG_DIR;
    fs.rmSync(root, { recursive: true, force: true });
  });

  const authReq = (url: string) => new Request(url, { headers: { Authorization: `Bearer ${TEST_TOKEN}` } });

  it("GET /api/paper-trading/trades defaults to exec-v1 and supports ?profile=all and ?profile=lab-*", async () => {
    const defRes = await tradesRoute.GET(authReq("http://localhost/api/paper-trading/trades"));
    const defBody = await defRes.json() as { profile: string; data: Array<{ strategyProfile?: string }> };
    assert.equal(defRes.status, 200);
    assert.equal(defBody.profile, "exec-v1");
    assert.equal(defBody.data.length, 1);
    assert.equal(defBody.data[0]?.strategyProfile, undefined);

    const candleRes = await tradesRoute.GET(authReq("http://localhost/api/paper-trading/trades?profile=lab-candle-5m"));
    const candleBody = await candleRes.json() as { profile: string; data: Array<{ strategyProfile?: string }> };
    assert.equal(candleBody.profile, "lab-candle-5m");
    assert.equal(candleBody.data.length, 1);
    assert.equal(candleBody.data[0]?.strategyProfile, "lab-candle-5m");

    const allRes = await tradesRoute.GET(authReq("http://localhost/api/paper-trading/trades?profile=all"));
    const allBody = await allRes.json() as { profile: string; data: unknown[] };
    assert.equal(allBody.profile, "all");
    assert.equal(allBody.data.length, 3);

    const aliasDef = await paperTradesAliasRoute.GET(authReq("http://localhost/api/paper-trades"));
    const aliasDefBody = await aliasDef.json() as { profile: string; data: unknown[] };
    assert.equal(aliasDefBody.profile, "exec-v1");
    assert.equal(aliasDefBody.data.length, 1);

    const aliasAll = await paperTradesAliasRoute.GET(authReq("http://localhost/api/paper-trades?profile=all"));
    const aliasAllBody = await aliasAll.json() as { profile: string; data: unknown[] };
    assert.equal(aliasAllBody.profile, "all");
    assert.equal(aliasAllBody.data.length, 3);
  });

  it("GET /api/paper-trading/portfolio defaults to exec-v1 (₹1,00,000) and scopes lab views to ₹5,00,000", async () => {
    const defRes = await portfolioRoute.GET(authReq("http://localhost/api/paper-trading/portfolio"));
    const defBody = await defRes.json() as { profile: string; data: { startingCapital: number; openPositions: number }; reconciliation: { ok: boolean; checkedTrades: number } };
    assert.equal(defBody.profile, "exec-v1");
    assert.equal(defBody.data.startingCapital, 100_000);
    assert.equal(defBody.data.openPositions, 1);
    assert.equal(defBody.reconciliation.ok, true);
    assert.equal(defBody.reconciliation.checkedTrades, 1);

    const labRes = await portfolioRoute.GET(authReq("http://localhost/api/paper-trading/portfolio?profile=lab-scalp-2m"));
    const labBody = await labRes.json() as { profile: string; data: { startingCapital: number; openPositions: number }; reconciliation: { ok: boolean; checkedTrades: number } };
    assert.equal(labBody.profile, "lab-scalp-2m");
    assert.equal(labBody.data.startingCapital, LAB_ACCOUNT_CAPITAL);
    assert.equal(labBody.data.openPositions, 1);
    assert.equal(labBody.reconciliation.ok, true);
    assert.equal(labBody.reconciliation.checkedTrades, 1);
  });

  it("GET /api/paper-opportunities defaults to exec-v1 and supports ?profile=all and ?profile=lab-*", async () => {
    const defRes = await oppsRoute.GET(authReq("http://localhost/api/paper-opportunities"));
    const defBody = await defRes.json() as { profile: string; total: number; records: Array<{ strategyProfile?: string }> };
    assert.equal(defBody.profile, "exec-v1");
    assert.equal(defBody.total, 1);

    const labRes = await oppsRoute.GET(authReq("http://localhost/api/paper-opportunities?profile=lab-candle-5m"));
    const labBody = await labRes.json() as { profile: string; total: number };
    assert.equal(labBody.profile, "lab-candle-5m");
    assert.equal(labBody.total, 1);

    const allRes = await oppsRoute.GET(authReq("http://localhost/api/paper-opportunities?profile=all"));
    const allBody = await allRes.json() as { profile: string; total: number };
    assert.equal(allBody.profile, "all");
    assert.equal(allBody.total, 2);
  });

  it("paperTradeMonitorRunner.runOnce keeps lab opportunities out of exec-v1 monitor and session counts", async () => {
    const ts = "2026-10-05T07:05:00Z";
    const run = await monitorRunner.runOnce(async () => ({ currentPrice: 115, source: "LIVE", timestamp: ts }), new Date(ts));
    assert.equal(run.openBefore, 1, "only the exec-v1 opportunity enters the monitor cycle");
    assert.equal(run.evaluated, 1);
    assert.equal(run.target1Hits, 1);
  });
});
