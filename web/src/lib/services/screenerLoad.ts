// Server-side loader for the Market Screener: turns a slice of the NSE universe into ScreenerStock rows.
// Read-only Upstox calls (daily bars, quotes) plus the cached fundamentals. Shared by the /api/long-term/screener
// route and the 15:40 digest, so the fetch rules live in one place.
import { ALL_LIQUID_CONSTITUENTS } from "./breadthConstituents.generated.ts";
import { resolveSymbol, stockQuote } from "./stockService.ts";
import { loadQuarterly } from "./longTermQuarterly.ts";
import { fetchDailyBars, getFundamentals } from "./longTermProduction.ts";
import { evaluateLongTerm, DEFAULT_LONG_TERM_CAPITAL } from "./longTermEvaluator.ts";
import { ema200Of } from "./portfolioHealth.ts";
import type { ScreenerStock } from "./marketScreener.ts";

export const SCREENER_DEFAULT_LIMIT = 30;
export const SCREENER_MAX_LIMIT = 80;
export const SCREENER_CONCURRENCY = 4; // stays inside the Upstox per-second allowance
export const SCREENER_UNIVERSE_SIZE = ALL_LIQUID_CONSTITUENTS.length;

export function atrOf(candles: readonly { high: number; low: number; close: number }[], period = 14): number | null {
  if (candles.length < period + 1) return null;
  let sum = 0;
  for (let i = candles.length - period; i < candles.length; i++) {
    const c = candles[i]!, prev = candles[i - 1]!;
    sum += Math.max(c.high - c.low, Math.abs(c.high - prev.close), Math.abs(c.low - prev.close));
  }
  return sum / period;
}

export async function loadScreenerStock(symbol: string, isin: string, token: string, now: Date): Promise<ScreenerStock | null> {
  const inst = await resolveSymbol(symbol).catch(() => null);
  if (!inst || inst.kind !== "EQUITY") return null;
  const candles = await fetchDailyBars(token, inst.instrumentKey, now).catch(() => []);
  if (candles.length === 0) return null;
  const fundamentals = await getFundamentals(isin, token, undefined, now).catch(() => null);
  const quote = await stockQuote(inst, now).catch(() => null);
  const quarterly = loadQuarterly(isin);
  const closes = candles.map((c) => c.close);
  const ltp = quote?.ltp != null && quote.ltp > 0 ? quote.ltp : (candles.at(-1)?.close ?? null);
  const valuation = fundamentals
    ? evaluateLongTerm({ symbol, capital: DEFAULT_LONG_TERM_CAPITAL, now, ltp, fundamentals, candles, quarterly }).valuation
    : null;
  return {
    symbol,
    closes,
    volumes: candles.map((c) => c.volume),
    ltp,
    ema200: ema200Of(closes),
    atr: atrOf(candles),
    pe: valuation?.pe ?? null,
    sectorPe: valuation?.sectorPe ?? null,
    pb: valuation?.pb ?? null,
    sectorPb: valuation?.sectorPb ?? null,
    roePct: quarterly?.roePct ?? null,
    debtToEquity: quarterly?.debtToEquity ?? null,
    pledgePct: quarterly?.promoterPledgePct ?? null,
  };
}

// One slice of the universe, fetched a few at a time. A stock that fails to load is skipped, never guessed at.
export async function loadScreenerSlice(token: string, now: Date, limit: number, offset = 0): Promise<{ stocks: ScreenerStock[]; requested: number }> {
  const slice = ALL_LIQUID_CONSTITUENTS.slice(offset, offset + limit);
  const stocks: ScreenerStock[] = [];
  for (let i = 0; i < slice.length; i += SCREENER_CONCURRENCY) {
    const batch = slice.slice(i, i + SCREENER_CONCURRENCY);
    const got = await Promise.all(batch.map((c) => loadScreenerStock(c.symbol, c.isin, token, now).catch(() => null)));
    for (const g of got) if (g) stocks.push(g);
  }
  return { stocks, requested: slice.length };
}
