// Lab Stocks Intraday, live cycle: step the open equity positions on their newest completed 5m bar, then scan the 50-stock
// universe for new setups and open the best ones on the paper ledger. Every I/O comes in through `deps`, so the rules are
// testable without a feed. Runs only from the lab cycle, which is market-hours only (see live.ts).
import type { Candle } from "../types.ts";
import type { PaperOpportunity } from "../services/paperOpportunityStore.ts";
import type { PaperTrade } from "../paperTypes.ts";
import { LAB_STOCK_UNIVERSE } from "./stockUniverse.ts";
import { scanStockBar, sessionVwap, STOCK_MAX_OPEN, type StockBar, type StockSetup } from "./stocks.ts";

export const LAB_STOCKS_STRATEGY = "Lab Stocks Intraday";
// A completed bar older than this (its close plus the cycle slack) is stale data: no new entry is taken on it.
const STALE_BAR_MS = 6 * 60_000;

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

export async function runLabStocksCycle(deps: LabStocksDeps): Promise<LabStocksCycleResult> {
  const { now, ledger } = deps;
  const universe = deps.universe ?? LAB_STOCK_UNIVERSE;
  const result: LabStocksCycleResult = { opened: [], closed: [], errors: [] };
  const cache = new Map<string, Promise<Candle[]>>();
  const barsFor = (key: string) => {
    if (!cache.has(key)) cache.set(key, deps.bars(key));
    return cache.get(key)!;
  };

  // 1. Manage what is open: step each position on its newest completed bar.
  const open = ledger.trades().filter((t) => t.strategy === LAB_STOCKS_STRATEGY && t.status === "OPEN");
  const quotes: Record<string, StockBar> = {};
  for (const trade of open) {
    const sym = (trade.symbol ?? trade.index).toUpperCase();
    const key = trade.legs[0]?.instrumentKey;
    if (!key) continue;
    try {
      const bars = await barsFor(key);
      const last = bars[bars.length - 1];
      if (last) quotes[sym] = last;
    } catch (err) {
      result.errors.push(`${sym}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (open.length > 0) {
    result.closed = ledger.evaluateOpenLabStockTrades(quotes, now).filter((t) => t.status !== "OPEN").map((t) => (t.symbol ?? t.index).toUpperCase());
  }

  // 2. Entries: only while there is room under the cap.
  let openCount = ledger.trades().filter((t) => t.strategy === LAB_STOCKS_STRATEGY && t.status === "OPEN").length;
  if (openCount >= STOCK_MAX_OPEN) return result;

  let niftySide: "LONG" | "SHORT" | null = null;
  try {
    niftySide = niftySideOf(await deps.niftyBars());
  } catch (err) {
    result.errors.push(`NIFTY: ${err instanceof Error ? err.message : String(err)}`);
    return result;
  }
  const aligned = (dir: "LONG" | "SHORT") => niftySide === dir;

  const candidates: { symbol: string; instrumentKey: string; setup: StockSetup }[] = [];
  for (const { symbol, instrumentKey } of universe) {
    let bars: Candle[];
    try {
      bars = await barsFor(instrumentKey);
    } catch (err) {
      result.errors.push(`${symbol}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    const i = bars.length - 1;
    if (i < 0) continue;
    const barEnd = Date.parse(bars[i]!.timestamp) + 5 * 60_000;
    if (now.getTime() - barEnd > STALE_BAR_MS) continue;
    const setup = scanStockBar(bars, i, aligned);
    if (setup) candidates.push({ symbol, instrumentKey, setup });
  }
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
