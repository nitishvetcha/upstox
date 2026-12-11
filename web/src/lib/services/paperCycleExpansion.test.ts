import { liveDepthAt } from "../testFixtures/liveDepth.ts";
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runLiveOpportunityCollection } from "./liveOpportunityCollector.ts";
import { optionMonitorInput } from "./paperPriceInput.ts";
import { evaluateOptionsOpportunity, type OptionsOpportunityResult } from "../engine/opportunityEngine.ts";
import type { StockOpportunityResult } from "../engine/stockOpportunityEngine.ts";
import { PaperTradingEngine } from "../paperEngine.ts";
import { reconcileLedger } from "../paperReport.ts";
import { buildStrategyReadiness } from "./strategyReadiness.ts";
import { runDailySwingPaperHook, evaluateOpenSwingPositions } from "./swingPaperEodRunner.ts";
import { mockSnapshotTradeInputs, withVerifiedChain } from "../testFixtures/mockSnapshotTradeInputs.ts";
import type { Snapshot } from "../types.ts";

let tmpDir: string;

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "paper-cycle-exp-"));
  process.env.PAPER_OPPORTUNITY_DIR = path.join(tmpDir, "opps");
  process.env.PAPER_TRADES_DIR = path.join(tmpDir, "trades");
  process.env.COLLECTION_LOG_DIR = path.join(tmpDir, "logs");
  process.env.SESSION_EVIDENCE_DIR = path.join(tmpDir, "session-evidence");
  process.env.PAPER_SWING_STATE_FILE = path.join(tmpDir, "swing-state.json");
});

after(() => {
  delete process.env.PAPER_OPPORTUNITY_DIR;
  delete process.env.PAPER_TRADES_DIR;
  delete process.env.COLLECTION_LOG_DIR;
  delete process.env.SESSION_EVIDENCE_DIR;
  delete process.env.PAPER_SWING_STATE_FILE;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(() => {
  for (const sub of ["opps", "trades", "logs", "session-evidence"]) {
    const dir = path.join(tmpDir, sub);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.rmSync(path.join(tmpDir, "swing-state.json"), { force: true });
  const g = globalThis as unknown as { __upstoxPaperEngine?: PaperTradingEngine };
  g.__upstoxPaperEngine = new PaperTradingEngine({ accountCapital: 500_000 }, { allowMock: false, depthSource: liveDepthAt(Date.parse("2026-11-30T00:00:00Z")) });
});

function emptyStocks(): StockOpportunityResult {
  return {
    timestamp: "2026-11-30T05:30:00.000Z",
    engineVersion: "20.2",
    kind: "intraday",
    source: "UPSTOX",
    freshness: "LIVE",
    universe: "NIFTY_50",
    stocksScanned: 0,
    stocksAvailable: 0,
    stocksRejected: 0,
    niftyChange: 0,
    topOpportunities: [],
    noOpportunityReason: null,
  };
}

function makeSingleContractResult(
  label: string,
  spot: number,
  strike: number,
  now: Date,
  isCommodity = false,
): OptionsOpportunityResult {
  const ltt = new Date(now.getTime() - 5_000).toISOString();
  return {
    underlying: label,
    source: "LIVE",
    dataQuality: {
      market: "LIVE",
      optionChain: "LIVE",
      technical: "LIVE",
      news: "LIVE",
      breadth: isCommodity ? "UNAVAILABLE" : "LIVE",
    },
    marketRegime: "BULLISH",
    marketDirection: "BULLISH",
    directionScore: 78,
    spot,
    atmStrike: strike,
    support: strike - 200,
    resistance: strike + 200,
    expectedMove: 150,
    pcrOi: 1.2,
    contractsEvaluated: 1,
    contractsRejected: 0,
    topOpportunities: [
      {
        rank: 1,
        underlying: label,
        expiry: "2099-12-31",
        strike,
        optionType: "CE",
        instrumentKey: `${isCommodity ? "MCX_FO" : "NSE_FO"}|${label}_${strike}_CE`,
        strategyType: "LONG_CALL",
        ltp: 100,
        bid: 99.5,
        ask: 100.5,
        spreadPct: 1.0,
        oi: 10000,
        volume: 2000,
        iv: 18,
        delta: 0.45,
        entry: 100.5,
        entryLow: 97.5,
        entryHigh: 103.5,
        stop: 70,
        target1: 150,
        target2: 190,
        rr: 1.62,
        maxLoss: 100.5,
        maxProfit: null,
        breakeven: strike + 100.5,
        opportunityScore: 76,
        scoreBreakdown: {},
        confidence: 72,
        signalAgreement: 4,
        signalAgreementOf: 5,
        signals: [],
        reasons: ["Trend aligned"],
        invalidation: "Support break",
        srRoom: 200,
        grade: "A",
        lastTradeTime: ltt,
        isMultiLeg: false,
        netDebit: null,
      },
    ],
    rejectedContracts: [],
    eventRiskPenalty: 0,
    eventRiskReason: null,
    recommendedStrategy: "LONG_CALL",
    noOpportunityReason: null,
  } as unknown as OptionsOpportunityResult;
}

describe("Expanded PAPER_CYCLE multi-index, MCX, multi-leg & Swing-V1 EOD paper trading", () => {
  it("1. Collects sequentially across all 4 indices + all 4 MCX commodities without failing on MCX breadth", async () => {
    const midSession = new Date("2026-11-30T05:30:00.000Z"); // 11:00 IST (NSE + MCX open)
    const callOrder: string[] = [];

    const makeFetcher = (label: string, spot: number, strike: number, isComm = false) => async () => {
      callOrder.push(label);
      return makeSingleContractResult(label, spot, strike, midSession, isComm);
    };

    const res = await runLiveOpportunityCollection(
      makeFetcher("NIFTY", 25000, 25000),
      makeFetcher("BANKNIFTY", 53000, 53000),
      async () => emptyStocks(),
      midSession,
      {
        extraIndexFetchers: [
          { label: "FINNIFTY", fetch: makeFetcher("FINNIFTY", 24000, 24000) },
          { label: "SENSEX", fetch: makeFetcher("SENSEX", 80000, 80000) },
        ],
        commodityFetchers: [
          { label: "CRUDEOIL", fetch: makeFetcher("CRUDEOIL", 6200, 6200, true) },
          { label: "NATURALGAS", fetch: makeFetcher("NATURALGAS", 260, 260, true) },
          { label: "GOLDM", fetch: makeFetcher("GOLDM", 76000, 76000, true) },
          { label: "SILVERM", fetch: makeFetcher("SILVERM", 90000, 90000, true) },
        ],
      },
    );

    // All eight are evaluated in order, with no MCX breadth failure. At 11:00 IST the MCX entry window (16:30–22:15 IST)
    // is closed, so the four index contracts are created and the four MCX contracts are blocked with that reason.
    assert.deepEqual(callOrder, ["NIFTY", "BANKNIFTY", "FINNIFTY", "SENSEX", "CRUDEOIL", "NATURALGAS", "GOLDM", "SILVERM"]);
    assert.equal(res.created, 4, `Expected 4 index opportunities; errors: ${res.errors.join("; ")}`);
    assert.equal(res.niftyCount, 1);
    assert.equal(res.bankNiftyCount, 1);
    assert.equal(res.finniftyCount, 1);
    assert.equal(res.sensexCount, 1);
    assert.equal(res.crudeOilCount, 0);
    assert.equal(res.naturalGasCount, 0);
    assert.equal(res.goldmCount, 0);
    assert.equal(res.silvermCount, 0);
    assert.equal(res.executionBlocked?.MCX_WINDOW, 4);
    assert.equal(res.createdOpenableOpportunityIds?.length, 4);
    assert.ok(res.errors.every((e) => /MCX option entries are taken only 16:30–22:15 IST/.test(e) || !/CRUDEOIL|NATURALGAS|GOLDM|SILVERM/.test(e)), "only the MCX window explains the commodity rejections");
  });

  it("2. Evaluates GOLDM and SILVERM under MCX market hours (evening LIVE freshness)", () => {
    const eveningUtc = new Date("2026-11-30T14:30:00.000Z"); // 20:00 IST (NSE closed, MCX open)
    const ltt = new Date(eveningUtc.getTime() - 5_000).toISOString();
    const base = mockSnapshotTradeInputs("nifty", eveningUtc);
    const goldSnap: Snapshot = withVerifiedChain({
      ...base,
      index: "goldm",
      name: "GOLD MINI",
      lotSize: 100,
      sources: {
        market: { source: "LIVE", provider: "UPSTOX", fetchedAt: eveningUtc.toISOString(), lastTradeTime: ltt },
        optionChain: { source: "LIVE", provider: "UPSTOX", fetchedAt: eveningUtc.toISOString(), lastTradeTime: ltt },
        technical: { source: "LIVE", provider: "UPSTOX", fetchedAt: eveningUtc.toISOString(), lastTradeTime: ltt },
        news: { source: "LIVE", provider: "UPSTOX", fetchedAt: eveningUtc.toISOString() },
        breadth: { source: "UNAVAILABLE", provider: null, fetchedAt: null },
      },
      chain: base.chain.map((row) => ({
        ...row,
        call: {
          ...row.call,
          lastTradeTime: ltt,
          contractPriceQuality: "CONTRACT_PRICE_LIVE",
          ltpConsistent: true,
          ivProvenance: "INDEPENDENTLY_DERIVED",
          greeksProvenance: "INDEPENDENTLY_DERIVED",
        },
        put: {
          ...row.put,
          lastTradeTime: ltt,
          contractPriceQuality: "CONTRACT_PRICE_LIVE",
          ltpConsistent: true,
          ivProvenance: "INDEPENDENTLY_DERIVED",
          greeksProvenance: "INDEPENDENTLY_DERIVED",
        },
      })),
    }, eveningUtc);

    const oppRes = evaluateOptionsOpportunity(goldSnap, "GOLDM", eveningUtc);
    assert.ok(oppRes.topOpportunities.length > 0, `GOLDM should evaluate contracts: ${oppRes.noOpportunityReason}`);
    assert.notEqual(oppRes.topOpportunities[0]!.grade, "REJECT", `Unexpected evening REJECT: ${oppRes.topOpportunities[0]!.gradeReasons?.join("; ")}`);
  });

  it("3. Accepts valid multi-leg index spreads without rejection spam and monitors net exit price cleanly", async () => {
    const midSession = new Date("2026-11-30T05:30:00.000Z"); // 11:00 IST
    const ltt = new Date(midSession.getTime() - 4_000).toISOString();
    const spreadOppResult = {
      ...makeSingleContractResult("NIFTY", 25000, 25000, midSession, false),
      topOpportunities: [
        {
          rank: 1,
          underlying: "NIFTY",
          expiry: "2099-12-31",
          strike: 25000,
          optionType: "CE" as const,
          instrumentKey: "NSE_FO|NIFTY_25000_CE",
          strategyType: "BULL_CALL_SPREAD" as const,
          isMultiLeg: true,
          netDebit: 60.5,
          ltp: 150,
          bid: 149.5,
          ask: 150.5,
          spreadPct: 0.67,
          oi: 50000,
          volume: 10000,
          iv: 20,
          delta: 0.5,
          entry: 60.5,
          entryLow: 58.7,
          entryHigh: 62.3,
          stop: 35,
          target1: 105,
          target2: 140,
          rr: 1.75,
          maxLoss: 60.5,
          maxProfit: 139.5,
          breakeven: 25060.5,
          opportunityScore: 80,
          scoreBreakdown: {},
          confidence: 78,
          signalAgreement: 4,
          signalAgreementOf: 5,
          signals: [],
          reasons: ["Spread"],
          invalidation: "Support break",
          srRoom: 200,
          grade: "A" as const,
          lastTradeTime: ltt,
          legs: [
            {
              side: "BUY" as const,
              type: "CE" as const,
              strike: 25000,
              ltp: 150,
              bid: 149.5,
              ask: 150.5,
              spreadPct: 0.67,
              executablePrice: 150.5,
              instrumentKey: "NSE_FO|NIFTY_25000_CE",
              expiry: "2099-12-31",
            },
            {
              side: "SELL" as const,
              type: "CE" as const,
              strike: 25200,
              ltp: 90.5,
              bid: 90.0,
              ask: 91.0,
              spreadPct: 1.1,
              executablePrice: 90.0,
              instrumentKey: "NSE_FO|NIFTY_25200_CE",
              expiry: "2099-12-31",
            },
          ],
        },
      ],
    } as unknown as OptionsOpportunityResult;

    const emptyOpts = async () => ({
      ...makeSingleContractResult("BANKNIFTY", 53000, 53000, midSession, false),
      topOpportunities: [],
    });

    const col = await runLiveOpportunityCollection(
      async () => spreadOppResult,
      emptyOpts,
      async () => emptyStocks(),
      midSession,
    );

    assert.equal(col.created, 1, `Multi-leg spread should be accepted cleanly: errors=${col.errors.join("; ")}`);
    assert.deepEqual(col.errors, []);

    const { listPaperOpportunities } = await import("./paperOpportunityStore.ts");
    const saved = listPaperOpportunities()[0]!;
    assert.equal(saved.strategyType, "BULL_CALL_SPREAD");
    assert.equal(saved.isMultiLeg, true);
    assert.equal(saved.netDebit, 60.5);
    assert.equal(saved.legs?.length, 2);

    // Monitor net exit value using optionMonitorInput: BUY bid (180) - SELL ask (80) = 100
    const snap: Pick<Snapshot, "index" | "spot" | "chain" | "sources"> = {
      index: "nifty",
      spot: 25150,
      sources: {
        market: { source: "LIVE", provider: "UPSTOX", fetchedAt: midSession.toISOString() },
        optionChain: { source: "LIVE", provider: "UPSTOX", fetchedAt: midSession.toISOString() },
        technical: { source: "LIVE", provider: "UPSTOX", fetchedAt: midSession.toISOString() },
        news: { source: "LIVE", provider: "UPSTOX", fetchedAt: midSession.toISOString() },
        breadth: { source: "LIVE", provider: "UPSTOX", fetchedAt: midSession.toISOString() },
      },
      chain: [
        {
          strike: 25000,
          call: { ltp: 181, bid: 180, ask: 182, oi: 1000, chgOi: 0, volume: 100, iv: 15, delta: 0.6, instrumentKey: "NSE_FO|NIFTY_25000_CE", lastTradeTime: ltt },
          put: { ltp: 50, bid: 49, ask: 51, oi: 1000, chgOi: 0, volume: 100, iv: 15, delta: -0.4, instrumentKey: "NSE_FO|NIFTY_25000_PE", lastTradeTime: ltt },
        },
        {
          strike: 25200,
          call: { ltp: 79, bid: 78, ask: 80, oi: 1000, chgOi: 0, volume: 100, iv: 15, delta: 0.4, instrumentKey: "NSE_FO|NIFTY_25200_CE", lastTradeTime: ltt },
          put: { ltp: 150, bid: 149, ask: 151, oi: 1000, chgOi: 0, volume: 100, iv: 15, delta: -0.6, instrumentKey: "NSE_FO|NIFTY_25200_PE", lastTradeTime: ltt },
        },
      ],
    };
    const evalIn = optionMonitorInput(snap, saved, midSession);
    assert.ok(evalIn);
    assert.equal(evalIn.currentPrice, 100);
  });

  it("4. Swing-V1 Mode B EOD hook: skips pre-15:15, opens once per day after 15:15, tracks exit & syncs into EQUITY_STOCKS readiness", async () => {
    const beforeCutoff = new Date("2026-11-30T09:30:00.000Z"); // 15:00 IST
    const skippedBefore = await runDailySwingPaperHook(beforeCutoff, { allowInMock: true });
    assert.equal(skippedBefore.status, "SKIPPED");
    assert.equal(skippedBefore.reason, "BEFORE_1515_IST");

    const day0Eod = new Date("2026-11-30T09:50:00.000Z"); // Mon 15:20 IST
    let scanCalls = 0;
    const scanFn = async () => {
      scanCalls++;
      return {
        status: "PICK" as const,
        scannedAt: day0Eod.toISOString(),
        signalDate: "2026-11-30",
        universeCount: 100,
        qualifiedCount: 1,
        pick: {
          symbol: "BEL",
          setupType: "BREAKOUT" as const,
          signalDate: "2026-11-30",
          referenceEntry: 300,
          qty: 33,
          capitalAllocated: 9900,
          stopLoss: 288,
          stopPct: 4.0,
          target: 330,
          breakevenTrigger: 318,
          maxExitDate: "2026-12-21",
          rsVsNiftyPct: 4.2,
          volumeRatio: 1.8,
          score: 78,
        },
      };
    };

    const run1 = await runDailySwingPaperHook(day0Eod, { scanFn, allowInMock: true });
    assert.equal(run1.status, "COMPLETED");
    assert.ok(run1.openedTradeId);
    assert.equal(run1.openedSymbol, "BEL");
    assert.equal(scanCalls, 1);

    // Same day re-run is a strict idempotent no-op
    const run2 = await runDailySwingPaperHook(new Date("2026-11-30T10:15:00.000Z"), { scanFn, allowInMock: true });
    assert.equal(run2.status, "SKIPPED");
    assert.equal(run2.reason, "ALREADY_RAN_TODAY");
    assert.equal(scanCalls, 1);

    // Day 2 Target Hit + delivery cost reconciliation + EQUITY_STOCKS readiness sync
    const day2Eod = new Date("2026-12-02T09:50:00.000Z");
    const evalDay2 = await evaluateOpenSwingPositions(day2Eod, async (sym) => {
      assert.equal(sym, "BEL");
      return { price: 332, open: 325, high: 333, low: 322, source: "LIVE" as const };
    });
    assert.equal(evalDay2.closedCount, 1);
    assert.equal(evalDay2.syncedCount, 1);

    const g = globalThis as unknown as { __upstoxPaperEngine: PaperTradingEngine };
    const trades = g.__upstoxPaperEngine.getTrades();
    assert.equal(trades.length, 1);
    const closed = trades[0]!;
    assert.equal(closed.status, "TARGET_HIT");
    assert.ok(closed.transactionCosts && (closed.transactionCosts.dpCharge ?? 0) === 20);
    assert.ok(closed.realizedPnL !== null && closed.realizedPnL > 0);

    const recon = reconcileLedger(g.__upstoxPaperEngine.getTrades(), g.__upstoxPaperEngine.getEvents());
    assert.equal(recon.ok, true, `Reconciliation issues: ${JSON.stringify(recon.issues)}`);

    const { listPaperOpportunities } = await import("./paperOpportunityStore.ts");
    const eqReadiness = buildStrategyReadiness(listPaperOpportunities(), {
      costedTrades: trades,
      requireCostedLedger: true,
    }).find((r) => r.strategy === "EQUITY_STOCKS")!;
    assert.equal(eqReadiness.costedLedgerRecords, 1, "Closed Swing-V1 Mode B trade must appear in EQUITY_STOCKS readiness");
  });

  it("5. Swing-V1 Mode B enforces 15-day max hold time exit cleanly", async () => {
    const g = globalThis as unknown as { __upstoxPaperEngine: PaperTradingEngine };
    const day0 = new Date("2026-11-30T09:50:00.000Z");
    const opened = g.__upstoxPaperEngine.openSwingStockTrade(
      {
        symbol: "INFY",
        instrumentKey: "NSE_EQ|INE009A01021",
        setupType: "PULLBACK",
        signalDate: "2026-11-30",
        referenceEntry: 1500,
        qty: 6,
        stopLoss: 1440,
        target: 1650,
        breakevenTrigger: 1590,
        maxExitDate: "2026-12-21",
        score: 72,
      },
      day0,
    );
    assert.equal(opened.created, true);

    const after15d = new Date("2026-12-21T09:50:00.000Z"); // 15th trading day >= maxExitDate
    const evaluated = g.__upstoxPaperEngine.evaluateOpenSwingTrades(
      { INFY: { price: 1540, open: 1530, high: 1545, low: 1525, source: "LIVE" } },
      after15d,
    );
    assert.equal(evaluated.length, 1);
    assert.equal(evaluated[0]!.status, "CLOSED");
    assert.equal(evaluated[0]!.exitReason, "EXPIRY");
    assert.ok(evaluated[0]!.transactionCosts);
  });

  it("6. contractTriad single-leg fallback unblocks indices when spread occupies topOpportunities; ledger tracks multi-leg spread costs", async () => {
    const midSession = new Date("2026-11-30T05:30:00.000Z");
    const singleLegAtm = makeSingleContractResult("FINNIFTY", 24000, 24000, midSession, false).topOpportunities[0]!;
    const spreadGradeC = {
      ...singleLegAtm,
      strategyType: "BULL_CALL_SPREAD" as const,
      isMultiLeg: true,
      netDebit: 50,
      grade: "C" as const,
      legs: [
        { side: "BUY" as const, type: "CE" as const, strike: 24000, ltp: 100, bid: 99.5, ask: 100.5, spreadPct: 1, executablePrice: 100.5, instrumentKey: "NSE_FO|FIN_24000_CE", expiry: "2099-12-31" },
        { side: "SELL" as const, type: "CE" as const, strike: 24100, ltp: 50, bid: 49.5, ask: 50.5, spreadPct: 1.5, executablePrice: 49.5, instrumentKey: "NSE_FO|FIN_24100_CE", expiry: "2099-12-31" },
      ],
    };
    const finResult = {
      ...makeSingleContractResult("FINNIFTY", 24000, 24000, midSession, false),
      topOpportunities: [spreadGradeC],
      contractTriad: { atm: singleLegAtm, itm1: null, otm1: null },
    } as unknown as OptionsOpportunityResult;

    const emptyNifty = { ...makeSingleContractResult("NIFTY", 25000, 25000, midSession, false), topOpportunities: [] };
    const emptyBnf = { ...makeSingleContractResult("BANKNIFTY", 53000, 53000, midSession, false), topOpportunities: [] };

    const res = await runLiveOpportunityCollection(
      async () => emptyNifty,
      async () => emptyBnf,
      async () => emptyStocks(),
      midSession,
      { extraIndexFetchers: [{ label: "FINNIFTY", fetch: async () => finResult }] },
    );

    assert.equal(res.created, 1, "single-leg triad candidate should open cleanly despite C-grade spread");
    assert.equal(res.finniftyCount, 1);

    // Also verify PaperTradingEngine opens/closes multi-leg index spread with per-leg costs cleanly
    const spreadSnap = mockSnapshotTradeInputs("nifty", midSession);
    const ltt = new Date(midSession.getTime() - 4_000).toISOString();
    const liveSpreadSnap: Snapshot = {
      ...spreadSnap,
      lotSize: 65,
      expiry: "2099-12-31",
      sources: {
        market: { source: "LIVE", provider: "UPSTOX", fetchedAt: midSession.toISOString(), lastTradeTime: ltt },
        optionChain: { source: "LIVE", provider: "UPSTOX", fetchedAt: midSession.toISOString(), lastTradeTime: ltt },
        technical: { source: "LIVE", provider: "UPSTOX", fetchedAt: midSession.toISOString(), lastTradeTime: ltt },
        news: { source: "LIVE", provider: "UPSTOX", fetchedAt: midSession.toISOString() },
        breadth: { source: "LIVE", provider: "UPSTOX", fetchedAt: midSession.toISOString() },
      },
      chain: spreadSnap.chain.map((r) => ({
        ...r,
        call: { ...r.call, lastTradeTime: ltt, iv: r.call.iv ?? 16, delta: r.call.delta ?? 0.5 },
        put: { ...r.put, lastTradeTime: ltt, iv: r.put.iv ?? 16, delta: r.put.delta ?? -0.5 },
      })),
    };
    const r0 = liveSpreadSnap.chain[Math.floor(liveSpreadSnap.chain.length / 2)]!;
    const r1 = liveSpreadSnap.chain[Math.floor(liveSpreadSnap.chain.length / 2) + 1]!;
    const debit = (r0.call.ask ?? r0.call.ltp) - (r1.call.bid ?? r1.call.ltp);
    assert.ok(debit > 0);
    const engine = new PaperTradingEngine({ accountCapital: 1_000_000 }, { allowMock: false, depthSource: liveDepthAt(midSession.getTime()) });
    const spreadRes = engine.processRecommendation(
      {
        snapshot: liveSpreadSnap,
        status: "TRADE",
        factors: [{ key: "trend", label: "Trend", max: 100, score: 80, available: true, direction: 1, notes: [] }],
        plan: {
          strategy: "Bull Call Spread",
          legs: [
            { side: "BUY", type: "CE", strike: r0.strike, ltp: r0.call.ltp },
            { side: "SELL", type: "CE", strike: r1.strike, ltp: r1.call.ltp },
          ],
          credit: false,
          entry: debit,
          entryZone: [debit * 0.97, debit * 1.03],
          stop: debit * 0.5,
          target1: debit * 1.8,
          target2: debit * 2.2,
          rr: 1.6,
          maxLoss: debit,
          maxProfit: Math.abs(r1.strike - r0.strike) - debit,
          breakevens: [r0.strike + debit],
          score: 80,
          rejected: null,
        },
        candidates: [],
        blockers: [],
        stale: [],
        risks: [],
        chain: {} as never,
        total: 80,
        bias: "BULLISH",
        regime: "BULLISH",
        volatilityRegime: "NORMAL VOLATILITY",
        setup: "STRONG SETUP",
      },
      midSession,
    );
    assert.equal(spreadRes.created, true, spreadRes.reason);
    assert.equal(spreadRes.trade!.legs.length, 2);
    const closedSpread = engine.closeTrade(spreadRes.trade!, "TARGET_HIT", liveSpreadSnap, new Date(midSession.getTime() + 60_000));
    assert.ok((closedSpread.transactionCosts?.brokerage ?? 0) >= 120, "per-leg brokerage modeled across 4 orders (2 legs x entry/exit)");
    assert.equal(reconcileLedger(engine.getTrades(), engine.getEvents()).ok, true);
  });
});
