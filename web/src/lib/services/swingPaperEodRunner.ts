// Daily EOD Auto-Paper Hook for Swing-V1 Mode B (₹10,000 / 1 Position / 15-Day Cap).
// Runs once per NSE trading day after 15:15 IST (idempotent per IST date):
// 1. Marks/closes any OPEN Swing-V1 Mode B positions on SL, Target, or 15-day max hold.
// 2. Auto-opens today's actionable Swing-V1 Mode B PICK into paperLedgerStore + PaperOpportunity.
// 3. Syncs closed trades into EQUITY_STOCKS /readiness via syncLinkedOpportunities().
// Leaves swingV1.ts and Strategy 11.4 completely untouched.
import * as fs from "node:fs";
import * as path from "node:path";
import { istMinutes, istToday, isTradingDay } from "../time.ts";
import { providerMode } from "./market.ts";
import { getPaperTradingEngine } from "./paperStore.ts";
import { createPaperOpportunity } from "./paperOpportunityMonitor.ts";
import { listPaperOpportunities, savePaperOpportunity } from "./paperOpportunityStore.ts";
import { syncLinkedOpportunities } from "./paperOpportunitySync.ts";
import { resolveSymbol, stockQuote } from "./stockService.ts";
import {
  loadTodaySwingScan,
  resolveSwingInstrumentKey,
  runLiveSwingScan,
  type SwingScanResult,
} from "../stockV2/swingLiveScanner.ts";

export const SWING_EOD_CUTOFF_MINUTES = 15 * 60 + 15; // 15:15 IST
export const SWING_PAPER_STRATEGY_KEY = "Swing-V1 Mode B";
export const SWING_PAPER_OPP_STRATEGY = "SWING_V1_MODE_B";

interface SwingEodState {
  lastRunDate: string;
  ranAt: string;
  openedTradeId: string | null;
  evaluatedOpenCount: number;
  closedCount: number;
}

export interface SwingQuoteLookupResult {
  price: number;
  open?: number;
  high?: number;
  low?: number;
  source: "LIVE" | "END_OF_DAY" | "STALE" | "UNAVAILABLE";
}

export interface SwingPaperHookResult {
  status: "COMPLETED" | "SKIPPED";
  date: string;
  reason?: string;
  evaluatedOpenCount: number;
  closedCount: number;
  openedTradeId: string | null;
  openedOpportunityId: string | null;
  openedSymbol: string | null;
  syncedCount: number;
}

export interface SwingPaperHookDeps {
  scanFn?: (now: Date) => Promise<SwingScanResult>;
  fetchQuoteFn?: (symbol: string, instrumentKey: string | null, now: Date) => Promise<SwingQuoteLookupResult | null>;
  stateFile?: string;
  forceRun?: boolean;
  allowInMock?: boolean;
}

function defaultStateFile(): string {
  if (process.env.PAPER_SWING_STATE_FILE) return process.env.PAPER_SWING_STATE_FILE;
  const isTest =
    process.env.NODE_ENV === "test" ||
    process.argv.some((a) => a.includes(".test.") || a.includes("/test/") || a.includes("test-runner"));
  return path.join(process.cwd(), isTest ? ".test-data" : ".data", "paper-swing-eod-state.json");
}

function readState(file: string): SwingEodState | null {
  try {
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, "utf8")) as SwingEodState;
  } catch {
    return null;
  }
}

function writeState(file: string, state: SwingEodState): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8");
  fs.renameSync(tmp, file);
}

async function fetchStockQuoteDefault(
  symbol: string,
  instrumentKey: string | null,
  now: Date,
): Promise<SwingQuoteLookupResult | null> {
  const resolvedKey = instrumentKey ?? resolveSwingInstrumentKey(symbol) ?? (await resolveSymbol(symbol).catch(() => null))?.instrumentKey ?? null;
  if (!resolvedKey) return null;
  const q = await stockQuote(
    { symbol, name: symbol, exchange: "NSE", instrumentKey: resolvedKey, kind: "EQUITY" },
    now,
  );
  if (q.ltp === null || !Number.isFinite(q.ltp) || q.ltp <= 0) return null;
  const source = q.freshness === "LIVE" || q.freshness === "END_OF_DAY" ? q.freshness : "STALE";
  return { price: q.ltp, open: q.open, high: q.high, low: q.low, source };
}

/**
 * Evaluates OPEN Swing-V1 Mode B positions in paperLedgerStore sequentially using verified quotes,
 * then syncs any newly closed trades onto their linked PaperOpportunity records.
 */
export async function evaluateOpenSwingPositions(
  now = new Date(),
  fetchQuoteFn: SwingPaperHookDeps["fetchQuoteFn"] = fetchStockQuoteDefault,
): Promise<{ evaluatedOpenCount: number; closedCount: number; syncedCount: number }> {
  const engine = getPaperTradingEngine();
  const openSwing = engine
    .getTrades()
    .filter((t) => t.status === "OPEN" && (t.instrumentType === "STOCK" || t.strategy === SWING_PAPER_STRATEGY_KEY));
  if (openSwing.length === 0) {
    return { evaluatedOpenCount: 0, closedCount: 0, syncedCount: 0 };
  }

  const quotesBySymbol: Record<string, SwingQuoteLookupResult> = {};
  for (const t of openSwing) {
    const sym = (t.symbol ?? t.index).toUpperCase();
    const key = t.legs[0]?.instrumentKey ?? null;
    try {
      const q = await fetchQuoteFn(sym, key, now);
      if (q) quotesBySymbol[sym] = q;
    } catch {
      // Skip unquoted stock safely; position stays OPEN.
    }
    await new Promise((r) => setImmediate(r));
  }

  const updated = engine.evaluateOpenSwingTrades(quotesBySymbol, now);
  const closedCount = updated.filter((t) => t.status !== "OPEN").length;
  const syncedCount = closedCount > 0 ? syncLinkedOpportunities() : 0;
  return { evaluatedOpenCount: openSwing.length, closedCount, syncedCount };
}

function wasScannedAfterCutoffToday(scan: SwingScanResult | null, todayYmd: string): boolean {
  if (!scan || scan.signalDate !== todayYmd) return false;
  const parsed = new Date(scan.scannedAt);
  if (!Number.isFinite(parsed.getTime()) || istToday(parsed) !== todayYmd) return false;
  return istMinutes(parsed).minutes >= SWING_EOD_CUTOFF_MINUTES;
}

/**
 * Once-per-trading-day EOD auto-paper hook for Swing-V1 Mode B stocks (after 15:15 IST).
 * Idempotent per IST date: repeated calls on the same date are safe no-ops.
 */
export async function runDailySwingPaperHook(
  now = new Date(),
  deps: SwingPaperHookDeps = {},
): Promise<SwingPaperHookResult> {
  const todayYmd = istToday(now);
  const { minutes } = istMinutes(now);

  if (!deps.forceRun) {
    if (!isTradingDay(todayYmd)) {
      return {
        status: "SKIPPED",
        date: todayYmd,
        reason: "NOT_TRADING_DAY",
        evaluatedOpenCount: 0,
        closedCount: 0,
        openedTradeId: null,
        openedOpportunityId: null,
        openedSymbol: null,
        syncedCount: 0,
      };
    }
    if (minutes < SWING_EOD_CUTOFF_MINUTES) {
      return {
        status: "SKIPPED",
        date: todayYmd,
        reason: "BEFORE_1515_IST",
        evaluatedOpenCount: 0,
        closedCount: 0,
        openedTradeId: null,
        openedOpportunityId: null,
        openedSymbol: null,
        syncedCount: 0,
      };
    }
  }

  if (!deps.allowInMock && !deps.scanFn && providerMode() !== "upstox") {
    return {
      status: "SKIPPED",
      date: todayYmd,
      reason: "MOCK_MODE",
      evaluatedOpenCount: 0,
      closedCount: 0,
      openedTradeId: null,
      openedOpportunityId: null,
      openedSymbol: null,
      syncedCount: 0,
    };
  }

  const stateFile = deps.stateFile ?? defaultStateFile();
  const prevState = readState(stateFile);
  if (prevState?.lastRunDate === todayYmd) {
    return {
      status: "SKIPPED",
      date: todayYmd,
      reason: "ALREADY_RAN_TODAY",
      evaluatedOpenCount: 0,
      closedCount: 0,
      openedTradeId: null,
      openedOpportunityId: null,
      openedSymbol: null,
      syncedCount: 0,
    };
  }

  const fetchQuoteFn = deps.fetchQuoteFn ?? fetchStockQuoteDefault;
  const evalSummary = await evaluateOpenSwingPositions(now, fetchQuoteFn);

  const engine = getPaperTradingEngine();
  const stillOpenSwing = engine
    .getTrades()
    .some((t) => t.status === "OPEN" && t.strategy === SWING_PAPER_STRATEGY_KEY);

  let openedTradeId: string | null = null;
  let openedOpportunityId: string | null = null;
  let openedSymbol: string | null = null;
  let reason: string | undefined;

  if (stillOpenSwing) {
    reason = "SWING_POSITION_ALREADY_OPEN";
  } else {
    const cachedScan = deps.scanFn ? null : loadTodaySwingScan();
    const scan = deps.scanFn
      ? await deps.scanFn(now)
      : wasScannedAfterCutoffToday(cachedScan, todayYmd)
        ? cachedScan!
        : await runLiveSwingScan(now);

    if (scan.status !== "PICK" || !scan.pick) {
      reason = scan.reason ?? "NO_SETUP";
    } else if (scan.pick.signalDate !== todayYmd) {
      reason = `STALE_SIGNAL_DATE_${scan.pick.signalDate}`;
    } else {
      const pick = scan.pick;
      const sym = pick.symbol.trim().toUpperCase();
      const instrumentKey =
        resolveSwingInstrumentKey(sym) ??
        (await resolveSymbol(sym).catch(() => null))?.instrumentKey ??
        null;

      const existingOpp = listPaperOpportunities().find(
        (o) =>
          o.instrumentType === "STOCK" &&
          o.strategyType === SWING_PAPER_OPP_STRATEGY &&
          o.symbol === sym &&
          o.expiry === pick.maxExitDate,
      );

      if (existingOpp?.openedPaperTradeId) {
        reason = "ALREADY_RECORDED_FOR_SIGNAL";
      } else {
        const opened = engine.openSwingStockTrade(
          {
            symbol: sym,
            instrumentKey,
            setupType: pick.setupType,
            signalDate: pick.signalDate,
            referenceEntry: pick.referenceEntry,
            qty: pick.qty,
            stopLoss: pick.stopLoss,
            target: pick.target,
            breakevenTrigger: pick.breakevenTrigger,
            maxExitDate: pick.maxExitDate,
            score: Math.min(100, Math.round(pick.score)),
            marketDataSource: "UPSTOX_LIVE",
          },
          now,
        );

        if (opened.created && opened.trade) {
          openedTradeId = opened.trade.id;
          openedSymbol = sym;
          const opp = createPaperOpportunity({
            instrumentType: "STOCK",
            underlying: sym,
            symbol: sym,
            instrumentKey,
            optionType: null,
            strike: null,
            expiry: pick.maxExitDate,
            strategyType: SWING_PAPER_OPP_STRATEGY,
            direction: "BULLISH",
            entry: opened.trade.entryPrice,
            stop: pick.stopLoss,
            target1: pick.target,
            target2: pick.target,
            spotAtEntry: pick.referenceEntry,
            volume: null,
            score: Math.min(100, Math.round(pick.score)),
            confidence: 75,
            grade: "A",
            signalAgreement: 1,
            regime: "BULLISH",
            reasons: [
              `Swing-V1 Mode B (${pick.setupType})`,
              `RS vs NIFTY +${pick.rsVsNiftyPct}% · Vol ${pick.volumeRatio}x`,
              `BE Trigger ₹${pick.breakevenTrigger} · Max Hold 15d (${pick.maxExitDate})`,
            ],
            reasonCodes: [SWING_PAPER_OPP_STRATEGY, pick.setupType],
            strategyVersion: "swing-v1-mode-b",
            source: "LIVE",
            provenance: "LIVE_COLLECTOR",
          });
          const linkedOpp = { ...opp, openedPaperTradeId: opened.trade.id };
          savePaperOpportunity(linkedOpp);
          // The fill came before its signal record: name the opportunity on the trade so the evidence joins them by id.
          engine.linkTradeToOpportunity(opened.trade.id, linkedOpp.id);
          openedOpportunityId = linkedOpp.id;
        } else {
          reason = opened.reason;
        }
      }
    }
  }

  writeState(stateFile, {
    lastRunDate: todayYmd,
    ranAt: now.toISOString(),
    openedTradeId,
    evaluatedOpenCount: evalSummary.evaluatedOpenCount,
    closedCount: evalSummary.closedCount,
  });

  return {
    status: "COMPLETED",
    date: todayYmd,
    ...(reason ? { reason } : {}),
    evaluatedOpenCount: evalSummary.evaluatedOpenCount,
    closedCount: evalSummary.closedCount,
    openedTradeId,
    openedOpportunityId,
    openedSymbol,
    syncedCount: evalSummary.syncedCount,
  };
}
