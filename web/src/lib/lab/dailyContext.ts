// Live daily context for the lab's candle and runner gates: prior 3 sessions' high and low, and ATR(14), per index.
// One daily-history request per index per IST day once it succeeds, held in memory. Any other outcome (failed request, empty
// response, too few bars, no provider support) is retried no sooner than RETRY_MS later, so a broken feed is never polled every
// cycle. No Supabase writes: the cache lives in this process. Each attempt logs once and updates the status rows for the page.
import type { Candle, UnderlyingId } from "../types.ts";
import { dailyContextFromDays, istDate, type DailyContext } from "./bars.ts";
import { recordDailyContextRows, type DailyContextRow } from "./scanStatus.ts";
import { istToday } from "../time.ts";
import { logEvent } from "../ops/structuredLog.ts";

export interface DailyCandleSource {
  getDailyCandles?(instrumentKey: string, from: string, to: string, index: UnderlyingId): Promise<Candle[]>;
}

const RETRY_MS = 15 * 60_000;
// Calendar days requested: about 27 sessions, enough for the 15 prior sessions the context needs.
const LOOKBACK_DAYS = 40;

interface Entry {
  name: string;                       // "NIFTY"
  date: string;                       // IST date of the attempt
  state: "LOADED" | "EMPTY" | "FAILED";
  ctx: DailyContext | null;
  bars: number;                       // completed daily bars the attempt had
  error: string | null;
  attemptedAtMs: number;
}
const cache = new Map<UnderlyingId, Entry>();

const isUsable = (c: Candle) => Number.isFinite(c.high) && Number.isFinite(c.low) && Number.isFinite(c.close) && Boolean(c.timestamp);

// Fetches and caches the context for `index` for today. Resolves null unless the attempt loaded a complete context.
export async function refreshDailyContext(source: DailyCandleSource, index: UnderlyingId, instrumentKey: string, now: Date): Promise<DailyContext | null> {
  const today = istToday(now);
  const hit = cache.get(index);
  if (hit && hit.date === today && (hit.state === "LOADED" || now.getTime() - hit.attemptedAtMs < RETRY_MS)) return hit.ctx;

  const name = index.toUpperCase();
  const from = new Date(Date.parse(`${today}T00:00:00Z`) - LOOKBACK_DAYS * 86_400_000).toISOString().slice(0, 10);
  const attemptedAtMs = now.getTime();
  let entry: Entry;
  try {
    if (!instrumentKey) throw new Error("no instrument key for this index");
    if (!source.getDailyCandles) throw new Error("provider has no daily history");
    const raw = await source.getDailyCandles(instrumentKey, from, today, index);
    // Today's own partial bar is dropped: the context is the completed sessions before today. Malformed bars are dropped too.
    const days = raw
      .filter((c) => isUsable(c) && istDate(c.timestamp) < today)
      .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp))
      .map((c) => ({ high: c.high, low: c.low, close: c.close }));
    const ctx = dailyContextFromDays(days);
    if (ctx) {
      entry = { name, date: today, state: "LOADED", ctx, bars: days.length, error: null, attemptedAtMs };
    } else {
      const error = raw.length === 0 ? "no daily bars returned" : `${days.length} completed daily bars, need 15`;
      entry = { name, date: today, state: "EMPTY", ctx: null, bars: days.length, error, attemptedAtMs };
    }
  } catch (err) {
    entry = { name, date: today, state: "FAILED", ctx: null, bars: 0, error: err instanceof Error ? err.message : String(err), attemptedAtMs };
  }
  cache.set(index, entry);
  logAttempt(entry);
  recordDailyContextRows(statusRows());
  return entry.ctx;
}

// The context cached for today, synchronously. Null until an attempt has loaded it for this index today.
export function cachedDailyContext(index: UnderlyingId, now: Date): DailyContext | null {
  const hit = cache.get(index);
  return hit && hit.date === istToday(now) && hit.state === "LOADED" ? hit.ctx : null;
}

// One line per attempt (not per cycle): loaded values on success, the reason and the retry time otherwise.
function logAttempt(e: Entry): void {
  if (e.state === "LOADED") {
    logEvent("info", "dailyContext.loaded", {
      component: "dailyContext", index: e.name, date: e.date, bars: e.bars,
      atr14: e.ctx!.atr14, prev3DayHigh: e.ctx!.priorHigh, prev3DayLow: e.ctx!.priorLow,
    });
  } else {
    logEvent("warn", "dailyContext.failed", {
      component: "dailyContext", index: e.name, date: e.date, state: e.state, bars: e.bars, error: e.error, retryInMinutes: RETRY_MS / 60_000,
    });
  }
}

function statusRows(): DailyContextRow[] {
  return [...cache.values()].map((e) => ({
    index: e.name, date: e.date, state: e.state, bars: e.bars,
    atr14: e.ctx?.atr14 ?? null, prev3DayHigh: e.ctx?.priorHigh ?? null, prev3DayLow: e.ctx?.priorLow ?? null,
    error: e.error, attemptedAt: new Date(e.attemptedAtMs).toISOString(),
  }));
}
