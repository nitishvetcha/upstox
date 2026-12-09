// Lab Stocks Intraday, live cycle: step the open equity positions on their newest completed 5m bar, then scan the live
// universe for new setups and open the best ones on the paper ledger. Every I/O comes in through `deps`, so the rules are
// testable without a feed. Runs only from the lab cycle, which is market-hours only (see live.ts).
//
// Upstox load: at most FETCH_CONCURRENCY requests in flight, and the whole stock lane stops for the cycle on the first 429,
// so the index and option feeds are never starved by it.
import type { Candle } from "../types.ts";
import type { PaperOpportunity } from "../services/paperOpportunityStore.ts";
import type { PaperTrade } from "../paperTypes.ts";
import { LAB_STOCK_LIVE } from "./stockUniverse.ts";
import { emptyStockGates, NO_PRIOR, scanStockBar, sessionVwap, STOCK_MAX_OPEN, type StockBar, type StockPrior, type StockSetup } from "./stocks.ts";
import { htfPasses, htfSeries } from "./htf.ts";
import { logEvent } from "../ops/structuredLog.ts";
import { recordStockLaneScan } from "./scanStatus.ts";

export const LAB_STOCKS_STRATEGY = "Lab Stocks Intraday";
// A completed bar older than this (its close plus the cycle slack) is stale data: no new entry is taken on it.
const STALE_BAR_MS = 6 * 60_000;
export const FETCH_CONCURRENCY = 3;
// Candle cache for the stock lane, longer than the index lanes' 20s: stock setups read 5m bars, not ticks.
export const STOCK_CANDLE_TTL_MS = 60_000;

export interface LabStocksLedger {
  trades(): PaperTrade[];
  openLabStockTrade(
    input: {
      symbol: string; instrumentKey: string; direction: "LONG" | "SHORT"; signalTime: string; entry: number; stop: number;
      target: number; atr: number; riskPerShare: number; quantity: number; score: number; opportunityId: string;
    },
    now: Date,
  ): { created: boolean; trade: PaperTrade | null; reason: string };
  evaluateOpenLabStockTrades(bars: Record<string, StockBar>, now: Date): PaperTrade[];
}

export interface LabStocksDeps {
  now: Date;
  universe?: readonly { symbol: string; instrumentKey: string }[];
  // Today's completed 5m bars, oldest first, for one instrument key.
  bars: (instrumentKey: string) => Promise<Candle[]>;
  // The previous session's closes for one instrument key (the EMA seed). Empty when unavailable.
  priorSession: (instrumentKey: string) => Promise<StockPrior>;
  // Today's completed NIFTY 5m bars, used only for the alignment gate.
  niftyBars: () => Promise<Candle[]>;
  ledger: LabStocksLedger;
  // Builds the opportunity record for a setup before the trade opens. It is saved only if the trade opens.
  makeOpportunity: (setup: StockSetup, symbol: string, instrumentKey: string) => PaperOpportunity;
  saveOpportunity: (opp: PaperOpportunity) => void;
}

export interface LabStocksCycleResult {
  opened: string[];   // symbols
  closed: string[];   // symbols whose position closed this cycle
  errors: string[];
  rateLimited: boolean; // a 429 stopped the stock lane for this cycle
}

// Which side of its session VWAP NIFTY sits on at its newest bar. Null when NIFTY has no volume to build VWAP from
// (fail closed: no stock is entered without the alignment check).
export function niftySideOf(bars: Candle[]): "LONG" | "SHORT" | null {
  if (bars.length === 0) return null;
  const i = bars.length - 1;
  const vwap = sessionVwap(bars, i);
  if (vwap === null) return null;
  const close = bars[i]!.close;
  return close > vwap ? "LONG" : close < vwap ? "SHORT" : null;
}

// Fallback when NIFTY has no volume for VWAP: the spot side of its session open, confirmed by the 15m EMA 20 (htf.ts).
// Before three 15m buckets have closed htfPasses is true, so the open alone decides, as it does for the candle scanners.
export function niftySpotSideOf(bars: Candle[]): "LONG" | "SHORT" | null {
  if (bars.length === 0) return null;
  const i = bars.length - 1;
  const close = bars[i]!.close;
  const open = bars[0]!.open;
  const htf = htfSeries(bars, 5)[i] ?? null;
  if (close > open && htfPasses(htf, "LONG")) return "LONG";
  if (close < open && htfPasses(htf, "SHORT")) return "SHORT";
  return null;
}

export function isRateLimited(err: unknown): boolean {
  const e = err as { status?: unknown; code?: unknown; message?: unknown } | null;
  return e?.status === 429 || e?.code === "UPSTOX_RATE_LIMITED" || (typeof e?.message === "string" && e.message.includes("429"));
}

export async function runLabStocksCycle(deps: LabStocksDeps): Promise<LabStocksCycleResult> {
  const { now, ledger } = deps;
  const universe = deps.universe ?? LAB_STOCK_LIVE;
  const result: LabStocksCycleResult = { opened: [], closed: [], errors: [], rateLimited: false };
  const cache = new Map<string, Promise<Candle[]>>();
  const barsFor = (key: string) => {
    if (!cache.has(key)) cache.set(key, deps.bars(key));
    return cache.get(key)!;
  };
  const priorCache = new Map<string, Promise<StockPrior>>();
  const priorFor = (key: string) => {
    // A missing seed is harmless (the 15m stack stays pending); a 429 is not, so it still propagates to the batch.
    if (!priorCache.has(key)) priorCache.set(key, deps.priorSession(key).catch((err) => { if (isRateLimited(err)) throw err; return NO_PRIOR; }));
    return priorCache.get(key)!;
  };
  // Records the error and trips the stock lane's breaker on a 429. Returns false once the lane is stopped.
  const note = (label: string, err: unknown): boolean => {
    if (isRateLimited(err)) {
      result.rateLimited = true;
      result.errors.push(`${label}: rate limited, stock lane stopped for this cycle`);
      return false;
    }
    result.errors.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
    return true;
  };

  // 1. Manage what is open: step each position on its newest completed bar.
  const open = ledger.trades().filter((t) => t.strategy === LAB_STOCKS_STRATEGY && t.status === "OPEN");
  const quotes: Record<string, StockBar> = {};
  for (const trade of open) {
    if (result.rateLimited) break;
    const sym = (trade.symbol ?? trade.index).toUpperCase();
    const key = trade.legs[0]?.instrumentKey;
    if (!key) continue;
    try {
      const last = (await barsFor(key)).at(-1);
      if (last) quotes[sym] = last;
    } catch (err) {
      if (!note(sym, err)) break;
    }
  }
  if (open.length > 0) {
    result.closed = ledger.evaluateOpenLabStockTrades(quotes, now).filter((t) => t.status !== "OPEN").map((t) => (t.symbol ?? t.index).toUpperCase());
  }

  // 2. Entries: only while there is room under the cap, and only while Upstox is not rate limiting.
  let openCount = ledger.trades().filter((t) => t.strategy === LAB_STOCKS_STRATEGY && t.status === "OPEN").length;
  const blockedScan = (blocked: string) => {
    recordStockLaneScan({ at: now.toISOString(), scanned: 0, candidates: 0, gates: null, blocked });
  };
  if (result.rateLimited) { blockedScan("rate limited by Upstox (429)"); return result; }
  if (openCount >= STOCK_MAX_OPEN) { blockedScan(`open position cap reached (${STOCK_MAX_OPEN})`); return result; }

  let niftySide: "LONG" | "SHORT" | null = null;
  try {
    const niftyTape = await deps.niftyBars();
    niftySide = niftySideOf(niftyTape);
    // No NIFTY volume means no VWAP: fall back to the spot trend, and say so in the log every cycle it is used.
    if (niftySide === null && niftyTape.length > 0) {
      niftySide = niftySpotSideOf(niftyTape);
      logEvent("warn", "lab_stocks_nifty_fallback", { reason: "NIFTY futures volume missing; using spot trend fallback", side: niftySide });
    }
  } catch (err) {
    note("NIFTY", err);
    blockedScan("NIFTY bars unavailable, so the alignment gate cannot run");
    return result;
  }
  // The gate: NIFTY on the same side of its VWAP as the trade.
  const aligned = (dir: "LONG" | "SHORT") => niftySide === dir;

  const candidates: { symbol: string; instrumentKey: string; setup: StockSetup }[] = [];
  const gates = emptyStockGates();
  let scanned = 0;
  for (let start = 0; start < universe.length && !result.rateLimited; start += FETCH_CONCURRENCY) {
    const batch = universe.slice(start, start + FETCH_CONCURRENCY);
    await Promise.all(batch.map(async ({ symbol, instrumentKey }) => {
      if (result.rateLimited) return;
      let bars: Candle[];
      try {
        bars = await barsFor(instrumentKey);
      } catch (err) {
        note(symbol, err);
        return;
      }
      const i = bars.length - 1;
      if (i < 0) return;
      const barEnd = Date.parse(bars[i]!.timestamp) + 5 * 60_000;
      if (now.getTime() - barEnd > STALE_BAR_MS) return;
      let prior: StockPrior;
      try {
        prior = await priorFor(instrumentKey);
      } catch (err) {
        note(symbol, err);
        return;
      }
      scanned++;
      const setup = scanStockBar(bars, i, aligned, prior, gates);
      if (setup) candidates.push({ symbol, instrumentKey, setup });
    }));
  }
  logEvent("info", "lab_stocks_gates", { candidates: candidates.length, ...gates });
  recordStockLaneScan({
    at: now.toISOString(), scanned, candidates: candidates.length, gates: { ...gates },
    blocked: result.rateLimited ? "rate limited during the scan: partial" : null,
  });
  candidates.sort((a, b) => b.setup.score - a.setup.score);

  for (const c of candidates) {
    if (openCount >= STOCK_MAX_OPEN) break;
    const opp = deps.makeOpportunity(c.setup, c.symbol, c.instrumentKey);
    const res = ledger.openLabStockTrade(
      {
        symbol: c.symbol,
        instrumentKey: c.instrumentKey,
        direction: c.setup.direction,
        signalTime: c.setup.signalTime,
        entry: c.setup.entry,
        stop: c.setup.stop,
        target: c.setup.target,
        atr: c.setup.atr,
        riskPerShare: c.setup.riskPerShare,
        quantity: c.setup.quantity,
        score: c.setup.score,
        opportunityId: opp.id,
      },
      now,
    );
    if (!res.created || !res.trade) continue;
    // The record is saved only with its trade attached, so no opportunity is left OPEN without a position.
    deps.saveOpportunity({ ...opp, openedPaperTradeId: res.trade.id });
    result.opened.push(c.symbol);
    openCount++;
  }
  return result;
}
