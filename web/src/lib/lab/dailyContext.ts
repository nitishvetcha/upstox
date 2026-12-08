// Live daily context for the lab's candle and runner gates: prior 3 sessions' high and low, and ATR(14), per index.
// One daily-history request per index per IST day, held in memory. A failed request is retried no sooner than RETRY_MS later,
// so a broken feed is never polled every cycle. No Supabase writes: the cache lives in this process.
import type { Candle, UnderlyingId } from "../types.ts";
import { dailyContextFromDays, istDate, type DailyContext } from "./bars.ts";
import { istToday } from "../time.ts";

export interface DailyCandleSource {
  getDailyCandles?(instrumentKey: string, from: string, to: string, index: UnderlyingId): Promise<Candle[]>;
}

const RETRY_MS = 15 * 60_000;
// Calendar days fetched: about 27 sessions, enough for the 15 prior sessions the context needs.
const LOOKBACK_DAYS = 40;

interface Entry { date: string; ctx: DailyContext | null; failedAt: number | null }
const cache = new Map<UnderlyingId, Entry>();

// Fetches and caches the context for `index` for today. Resolves null when the feed fails or there is too little history.
export async function refreshDailyContext(source: DailyCandleSource, index: UnderlyingId, instrumentKey: string, now: Date): Promise<DailyContext | null> {
  const today = istToday(now);
  const hit = cache.get(index);
  if (hit && hit.date === today && (hit.failedAt === null || now.getTime() - hit.failedAt < RETRY_MS)) return hit.ctx;
  const from = new Date(Date.parse(`${today}T00:00:00Z`) - LOOKBACK_DAYS * 86_400_000).toISOString().slice(0, 10);
  try {
    // Today's own (partial) bar is dropped: the context is the completed sessions before today.
    // A provider without daily history gives no context: the gates then block, as they do when the request fails.
    const bars = source.getDailyCandles ? await source.getDailyCandles(instrumentKey, from, today, index) : [];
    const days = bars
      .filter((c) => istDate(c.timestamp) < today)
      .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp))
      .map((c) => ({ high: c.high, low: c.low, close: c.close }));
    const ctx = dailyContextFromDays(days);
    cache.set(index, { date: today, ctx, failedAt: null });
    return ctx;
  } catch {
    cache.set(index, { date: today, ctx: null, failedAt: now.getTime() });
    return null;
  }
}

// The context cached for today, synchronously. Null until refreshDailyContext has succeeded for this index today.
export function cachedDailyContext(index: UnderlyingId, now: Date): DailyContext | null {
  const hit = cache.get(index);
  return hit && hit.date === istToday(now) ? hit.ctx : null;
}
