// Live wiring for the lab collector: index bars with futures volume, snapshots and the paper store. Runs only in Upstox
// mode during market hours; anything else returns no signals (fail closed).
import type { Candle, UnderlyingId } from "../types.ts";
import { buildSnapshot, getSnapshot, providerMode } from "../services/market.ts";
import { upstoxProvider } from "../services/upstoxMarket.ts";
import { getUnderlyingInstrument } from "../services/instrumentRegistry.ts";
import { resolveCredential } from "../services/upstoxAuth.ts";
import { listPaperOpportunities, savePaperOpportunity } from "../services/paperOpportunityStore.ts";
import { createPaperOpportunity } from "../services/paperOpportunityMonitor.ts";
import { getPaperTradingEngine } from "../services/paperStore.ts";
import { syncLinkedOpportunities } from "../services/paperOpportunitySync.ts";
import { serverProvenance } from "../services/paperOpportunityProvenance.ts";
import { marketStatus } from "../time.ts";
import { completedBars, istDate, resampleSessions, spotWithFuturesVolume } from "./bars.ts";
import { istToday } from "../time.ts";
import { collectLabOpportunities, LAB_LIVE_INDEXES, type LabCollectResult } from "./collector.ts";
import { labCircuitBreakers } from "../services/portfolioCircuitBreaker.ts";
import { cachedDailyContext, refreshDailyContext } from "./dailyContext.ts";
import { LAB_STOCKS_STRATEGY, runLabStocksCycle, STOCK_CANDLE_TTL_MS } from "./stocksLive.ts";
import { closes15mOf, STOCK_MAX_OPEN, type StockPrior } from "./stocks.ts";
import { recordPremiumObservations } from "./premiumObservations.ts";
import { recordRegimeEvent } from "./regimeLog.ts";
import { confluenceWatchText, priorSessionSeed } from "./niftyConfluence.ts";
import { getNotificationConfig, sendTelegramMessage } from "../services/notificationService.ts";
import { VIX_KEY } from "../services/historicalContext.ts";
import { logEvent } from "../ops/structuredLog.ts";

type Provider = ReturnType<typeof upstoxProvider>;

export async function runLabCollection(now: Date = new Date()): Promise<LabCollectResult> {
  if (providerMode() !== "upstox" || marketStatus(now) !== "OPEN") return { created: [], errors: [], blocked: [] };
  const credential = await resolveCredential().catch(() => null);
  const provider = credential ? upstoxProvider(credential.token, () => now) : null;
  // Daily context for the candle and runner gates: one request per index per IST day (dailyContext.ts), then a sync read.
  if (provider) {
    await Promise.all(LAB_LIVE_INDEXES.map((index) => {
      const key = getUnderlyingInstrument(index)?.underlyingKey;
      return key ? refreshDailyContext(provider, index, key, now) : null;
    }));
  }
  const collected = await collectLabOpportunities({
    now: () => now,
    dailyContext: (index) => cachedDailyContext(index, now),
    candles: async (index, barMinutes) => {
      if (!provider) throw new Error("UPSTOX_NOT_CONNECTED");
      return laneBars(provider, index, barMinutes, now.getTime());
    },
    snapshot: (index) => getSnapshot(index),
    nextExpirySnapshot: async (index, currentExpiry) => {
      if (!provider) return null;
      const { expiries } = await provider.getExpiries(index);
      const next = expiries.find((e) => e > currentExpiry);
      return next ? buildSnapshot(provider, index, now, next) : null;
    },
    provenanceOk: (snapshot) =>
      serverProvenance({ ...snapshot.sources, breadth: { status: snapshot.breadth?.status ?? null, source: snapshot.sources.breadth } } as never).ok,
    existing: () => listPaperOpportunities(),
    save: (opportunity) => savePaperOpportunity(opportunity),
    recordPremium: (rows) => {
      // Observation logging is best-effort: a disk fault is logged and never stops collection.
      try {
        recordPremiumObservations(rows, now);
      } catch (err) {
        logEvent("warn", "lab_premium_record_failed", { error: err instanceof Error ? err.message : String(err) });
      }
    },
    // Focused NIFTY ORB: its breaker's verdict on a new trade. Open positions are counted again at open (paperOpportunityOpenFlow.ts).
    focusedBreakerBlock: () => {
      const r = labCircuitBreakers["lab-focused-nifty-orb"].canOpenTrade(0, now, 0);
      return r.allowed ? null : (r.reason ?? "circuit breaker active");
    },
    // NIFTY Confluence: its breaker's verdict on a new trade. One position at a time is enforced at open (paperOpportunityOpenFlow.ts).
    confluenceBreakerBlock: () => {
      const r = labCircuitBreakers["lab-nifty-confluence"].canOpenTrade(0, now, 0);
      return r.allowed ? null : (r.reason ?? "circuit breaker active");
    },
    confluenceSeedBars: (index) => (provider ? confluenceSeedBars(provider, index, now) : Promise.resolve([])),
    // NIFTY Confluence 2nd signal: a watch alert only, gated like the other lab alerts. The decision dedupes per bar upstream.
    confluenceWatch: (d) => {
      if (!getNotificationConfig().enabled) return;
      sendTelegramMessage(confluenceWatchText(d)).then((r) => {
        if (!r.success) logEvent("warn", "lab_confluence_watch_send_failed", { error: r.error ?? "unknown" });
      }).catch((err: unknown) => logEvent("warn", "lab_confluence_watch_send_failed", { error: err instanceof Error ? err.message : String(err) }));
    },
    // Live India VIX from the index quote. No trade time, or one older than 5 minutes, is unavailable and the candle gate fails open.
    vixLevel: async () => {
      const q = provider?.getIndexLtp ? await provider.getIndexLtp(VIX_KEY).catch(() => null) : null;
      return q?.lastTradeTime && now.getTime() - Date.parse(q.lastTradeTime) <= 5 * 60_000 ? q.ltp : null;
    },
    regimeLog: {
      record: (day, key, code) => {
        // Best-effort like the premium log: a disk fault is logged and never stops collection.
        try {
          recordRegimeEvent(day, key, code);
        } catch (err) {
          logEvent("warn", "lab_regime_record_failed", { error: err instanceof Error ? err.message : String(err) });
        }
      },
    },
  });
  // Equities run on the same cycle: intraday stock positions on the paper ledger, not index options.
  if (!provider) return collected;
  try {
    const stocks = await runLabStocksCycle({
      now,
      bars: (key) => provider.getMinuteCandles!(key, 5, "nifty", STOCK_CANDLE_TTL_MS),
      priorSession: (key) => priorSession(provider, key, now),
      niftyBars: () => laneBars(provider, "nifty", 5, now.getTime()),
      ledger: {
        trades: () => getPaperTradingEngine().getTrades(),
        openLabStockTrade: (input, at) => getPaperTradingEngine().openLabStockTrade(input, at),
        evaluateOpenLabStockTrades: (bars, at) => getPaperTradingEngine().evaluateOpenLabStockTrades(bars, at),
      },
      makeOpportunity: (setup, symbol, instrumentKey) => createPaperOpportunity({
        instrumentType: "STOCK",
        underlying: symbol,
        symbol,
        instrumentKey,
        optionType: null,
        strike: null,
        expiry: null,
        strategyType: LAB_STOCKS_STRATEGY,
        direction: setup.direction === "LONG" ? "BULLISH" : "BEARISH",
        entry: setup.entry,
        stop: setup.stop,
        target1: setup.target,
        target2: setup.target,
        spotAtEntry: setup.entry,
        iv: null,
        delta: null,
        oi: null,
        volume: null,
        spread: null,
        score: setup.score,
        confidence: 70,
        grade: setup.grade,
        signalAgreement: 0,
        regime: "UNCLASSIFIED",
        eventRisk: null,
        reasons: setup.reasons,
        reasonCodes: [],
        strategyVersion: "LAB_STOCKS_INTRADAY_V1",
        source: "LIVE",
        provenance: "LIVE_COLLECTOR",
        strategyProfile: "lab-stocks-intraday",
      }),
      saveOpportunity: (opp) => savePaperOpportunity(opp),
    });
    if (stocks.opened.length > 0 || stocks.closed.length > 0) syncLinkedOpportunities();
    for (const e of stocks.errors) collected.errors.push(`stocks ${e}`);
    if (stocks.opened.length > 0) logEvent("info", "lab_stocks_opened", { opened: stocks.opened.length, open_cap: STOCK_MAX_OPEN });
  } catch (err) {
    collected.errors.push(`stocks: ${err instanceof Error ? err.message : String(err)}`);
  }
  return collected;
}

// The previous session's 5m and 15m closes for one stock: the seed for its EMAs and RSI. One historical request per key per IST day.
const priorSeeds = new Map<string, { date: string; seed: StockPrior }>();
async function priorSession(provider: Provider, key: string, now: Date): Promise<StockPrior> {
  const today = istToday(now);
  const hit = priorSeeds.get(key);
  if (hit?.date === today) return hit.seed;
  const from = new Date(Date.parse(`${today}T00:00:00Z`) - 10 * 86_400_000).toISOString().slice(0, 10);
  const bars = (await provider.getHistoricalMinuteCandles!(key, 5, from, today, "nifty")).filter((c) => istDate(c.timestamp) < today);
  const lastDay = bars.map((c) => istDate(c.timestamp)).sort().at(-1);
  const session = lastDay ? bars.filter((c) => istDate(c.timestamp) === lastDay) : [];
  const seed: StockPrior = { m5: session.map((c) => c.close), m15: closes15mOf(session) };
  priorSeeds.set(key, { date: today, seed });
  return seed;
}

// NIFTY Confluence volume baseline: the prior session's last 10 bars, spot OHLC with futures volume (same join as laneBars).
// Two historical requests per IST day, cached once they return bars. A failure throws (the collector fails closed) and is retried next cycle.
const confluenceSeeds = new Map<string, { date: string; bars: Candle[] }>();
async function confluenceSeedBars(provider: Provider, index: UnderlyingId, now: Date): Promise<Candle[]> {
  const spotKey = getUnderlyingInstrument(index)?.underlyingKey;
  const futuresKey = await provider.getFuturesKey!(index).catch(() => null);
  if (!spotKey || !futuresKey) return [];
  const today = istToday(now);
  const cacheKey = `${index}|${futuresKey}`;
  const hit = confluenceSeeds.get(cacheKey);
  if (hit?.date === today) return hit.bars;
  const from = new Date(Date.parse(`${today}T00:00:00Z`) - 10 * 86_400_000).toISOString().slice(0, 10);
  const [spot, futures] = await Promise.all([
    provider.getHistoricalMinuteCandles!(spotKey, 5, from, today, index),
    provider.getHistoricalMinuteCandles!(futuresKey, 5, from, today, index),
  ]);
  const bars = priorSessionSeed(spotWithFuturesVolume(spot, futures), today);
  if (bars.length) confluenceSeeds.set(cacheKey, { date: today, bars });
  return bars;
}

// Completed bars for one index at barMinutes: spot OHLC with the front-month futures volume copied in. Index spot carries
// no volume, so a missing futures contract fails the index closed rather than silently disabling the volume rules.
// Only completed bars leave this function: a bar still forming (its interval has not ended) is dropped, so no scan sees
// partial volume. The 1-minute fallback can build a bucket from the minutes already closed; that bucket is dropped too.
// Futures volume is optional: without a futures contract or series the lane scans on EMA, RSI and ATR (see spotWithFuturesVolume).
async function laneBars(provider: Provider, index: UnderlyingId, barMinutes: number, nowMs: number): Promise<Candle[]> {
  const spotKey = getUnderlyingInstrument(index)?.underlyingKey;
  if (!spotKey) throw new Error(`no instrument key for ${index}`);
  const futuresKey = await provider.getFuturesKey!(index).catch(() => null);
  const [spot, futures] = await Promise.all([
    minuteBars(provider, spotKey, barMinutes, index),
    futuresKey ? minuteBars(provider, futuresKey, barMinutes, index).catch(() => null) : Promise.resolve(null),
  ]);
  return completedBars(spotWithFuturesVolume(spot, futures), barMinutes, nowMs);
}

// Direct V3 minutes/N first. If that call fails, 1-minute bars are fetched and aggregated locally on the 09:15 grid.
async function minuteBars(provider: Provider, key: string, barMinutes: number, index: UnderlyingId): Promise<Candle[]> {
  try {
    return await provider.getMinuteCandles!(key, barMinutes, index);
  } catch (err) {
    if (barMinutes === 1) throw err;
    const oneMinute = await provider.getMinuteCandles!(key, 1, index);
    return resampleSessions(oneMinute, barMinutes).flat();
  }
}
