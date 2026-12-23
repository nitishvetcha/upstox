// Stale-While-Revalidate cache for /opportunities so navigation and auto-refresh respond in <2s
// instead of blocking HTTP requests on 10-underlying snapshots + full equity scans.
import { getCachedSnapshot, getSnapshot } from "./market.ts";
import { ALL_UNDERLYINGS, INDICES, INSTRUMENTS, COMMODITY_IDS, COMMODITIES } from "./instrumentRegistry.ts";
import { type OptionsOpportunityResult } from "../engine/opportunityEngine.ts";
import { evaluateVerifiedOptions } from "./optionLegGuard.ts";
import { scanStocks, STOCK_OPPORTUNITY_VERSION, type StockOpportunityResult } from "../engine/stockOpportunityEngine.ts";
import { commodityMarketStatus } from "../time.ts";

export interface OpportunitiesDataPayload {
  indexOptions: OptionsOpportunityResult[];
  failedIndices: string[];
  intradayResult: StockOpportunityResult;
  swingResult: StockOpportunityResult;
  // Sub-scan failures for this payload. A failed scan keeps the last good result visible, and its error is listed here.
  scanErrors: string[];
  now: Date;
  warming?: boolean;
  liveLtpError?: string | null;
}

export interface OpportunitiesDeps {
  scanStocks?: typeof scanStocks;
  getSnapshot?: typeof getSnapshot;
}

export interface OpportunitiesRequest extends OpportunitiesDeps {
  // Page refresh stamp (epoch ms). A stamp newer than the last forced one bypasses the fresh TTL once.
  // Repeated auto-refreshes carry the same stamp, so they stay on the cache.
  refreshStamp?: number;
}

const OPPS_FRESH_MS = 20_000;
const OPPS_STALE_MS = 10 * 60_000;
const OPPS_COLD_BUDGET_MS = 1_500;
// Minimum gap between forced scans, so repeated ?refresh= stamps cannot drive back-to-back upstream scans.
const FORCED_REFRESH_COOLDOWN_MS = 5_000;

const gOpps = globalThis as typeof globalThis & {
  __warmOpportunities?: { data: OpportunitiesDataPayload; updatedAt: number };
  __refreshingOpportunities?: Promise<OpportunitiesDataPayload> | null;
  __lastForcedRefreshStamp?: number;
  __lastForcedRunAt?: number;
};

function warmingStockResult(kind: "intraday" | "swing", now: Date): StockOpportunityResult {
  return {
    timestamp: now.toISOString(),
    engineVersion: STOCK_OPPORTUNITY_VERSION,
    kind,
    source: "UNAVAILABLE",
    freshness: "WARMING",
    universe: "NIFTY_50",
    stocksScanned: 0,
    stocksAvailable: 0,
    stocksRejected: 0,
    niftyChange: null,
    topOpportunities: [],
    noOpportunityReason: "Live stock scan warming in background — auto-refreshing shortly.",
  };
}

type Outcome<T> = { ok: true; value: T } | { ok: false; error: string };

// Turns a scan into an outcome, including a synchronous throw, so one failing scan cannot reject the whole refresh.
function settle<T>(run: () => Promise<T>): Promise<Outcome<T>> {
  return Promise.resolve()
    .then(run)
    .then(
      (value): Outcome<T> => ({ ok: true, value }),
      (err: unknown): Outcome<T> => ({ ok: false, error: err instanceof Error ? err.message : String(err) }),
    );
}

function stockOrFallback(
  kind: "intraday" | "swing",
  outcome: Outcome<StockOpportunityResult>,
  previous: StockOpportunityResult | undefined,
  now: Date,
  scanErrors: string[],
): StockOpportunityResult {
  if (outcome.ok) return outcome.value;
  const label = kind === "intraday" ? "Intraday" : "Swing";
  scanErrors.push(`${label} stock scan failed: ${outcome.error}`);
  // Keep the last good scan visible rather than blanking it; the error above is shown alongside it.
  return previous ?? { ...warmingStockResult(kind, now), freshness: "UNAVAILABLE", noOpportunityReason: `${label} scan failed: ${outcome.error}` };
}

async function computeOpportunitiesFresh(deps: OpportunitiesDeps = {}): Promise<OpportunitiesDataPayload> {
  const scan = deps.scanStocks ?? scanStocks;
  const snapshotOf = deps.getSnapshot ?? getSnapshot;
  const now = new Date();
  const previous = gOpps.__warmOpportunities?.data;
  const activeCommodities = commodityMarketStatus(now) === "OPEN" ? COMMODITY_IDS : [];
  const [snaps, commSnaps, intraday, swing] = await Promise.all([
    Promise.allSettled(INDICES.map((i) => snapshotOf(i))),
    Promise.allSettled(activeCommodities.map((c) => snapshotOf(c))),
    settle(() => scan("intraday", now)),
    settle(() => scan("swing", now)),
  ]);
  const allSnaps = [
    ...snaps.map((r, k) => ({ r, sym: INSTRUMENTS[INDICES[k]].symbol })),
    ...commSnaps.map((r, k) => ({ r, sym: COMMODITIES[activeCommodities[k]].symbol })),
  ];
  const indexOptions = allSnaps.flatMap(({ r, sym }) =>
    r.status === "fulfilled" ? [evaluateVerifiedOptions(r.value, sym, now)] : [],
  );
  const failedIndices = allSnaps.flatMap(({ r, sym }) =>
    r.status === "rejected" ? [`${sym}: ${(r.reason as Error)?.message ?? "failed"}`] : [],
  );
  const scanErrors: string[] = [];
  const payload: OpportunitiesDataPayload = {
    indexOptions,
    failedIndices,
    intradayResult: stockOrFallback("intraday", intraday, previous?.intradayResult, now, scanErrors),
    swingResult: stockOrFallback("swing", swing, previous?.swingResult, now, scanErrors),
    scanErrors,
    now,
    warming: false,
  };
  gOpps.__warmOpportunities = { data: payload, updatedAt: Date.now() };
  return payload;
}

export function triggerOpportunitiesRevalidate(deps: OpportunitiesDeps = {}): Promise<OpportunitiesDataPayload> {
  if (gOpps.__refreshingOpportunities) return gOpps.__refreshingOpportunities;
  gOpps.__refreshingOpportunities = computeOpportunitiesFresh(deps).finally(() => {
    gOpps.__refreshingOpportunities = null;
  });
  return gOpps.__refreshingOpportunities;
}

// Counter-direction scenario for one symbol, computed only when a user asks for it.
export async function computeAlternativeScenario(symbol: string): Promise<OptionsOpportunityResult | null> {
  const id = ALL_UNDERLYINGS.find((i) => (i in INSTRUMENTS ? INSTRUMENTS[i as keyof typeof INSTRUMENTS].symbol : COMMODITIES[i as keyof typeof COMMODITIES].symbol) === symbol);
  if (!id) return null;
  const snap = await getSnapshot(id).catch(() => null);
  if (!snap) return null;
  const now = new Date();
  const primary = evaluateVerifiedOptions(snap, symbol, now);
  const counterType: "CE" | "PE" = primary.marketDirection === "BEARISH" ? "CE" : "PE";
  const counter = evaluateVerifiedOptions(snap, symbol, now, counterType);
  counter.isAlternativeScenario = true;
  return counter;
}

export async function getOpportunitiesSWR(req: OpportunitiesRequest = {}): Promise<OpportunitiesDataPayload> {
  const deps: OpportunitiesDeps = { scanStocks: req.scanStocks, getSnapshot: req.getSnapshot };
  const nowMs = Date.now();
  const cached = gOpps.__warmOpportunities;

  // A new manual refresh stamp forces one fresh scan and is awaited, so the user sees the new numbers.
  // The stamp is consumed even when the cooldown blocks the scan, so it cannot force a scan later.
  if (req.refreshStamp !== undefined && req.refreshStamp > (gOpps.__lastForcedRefreshStamp ?? 0)) {
    gOpps.__lastForcedRefreshStamp = req.refreshStamp;
    if (nowMs - (gOpps.__lastForcedRunAt ?? -Infinity) >= FORCED_REFRESH_COOLDOWN_MS) {
      gOpps.__lastForcedRunAt = nowMs;
      return triggerOpportunitiesRevalidate(deps);
    }
  }

  if (cached && nowMs - cached.updatedAt <= OPPS_FRESH_MS) {
    return cached.data;
  }

  if (cached && nowMs - cached.updatedAt <= OPPS_STALE_MS) {
    void triggerOpportunitiesRevalidate(deps).catch(() => {});
    return cached.data;
  }

  const refreshPromise = triggerOpportunitiesRevalidate(deps);
  const completed = await Promise.race<OpportunitiesDataPayload | null>([
    refreshPromise,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), OPPS_COLD_BUDGET_MS)),
  ]);

  if (completed) return completed;
  // Never an expired scan: on the first open of the day this used to show yesterday's as if it were current.
  const latest = gOpps.__warmOpportunities;
  if (latest && Date.now() - latest.updatedAt <= OPPS_STALE_MS) return latest.data;

  // Cold boot beyond 1.5s: render immediately with any already-cached snapshots; the full scan keeps running.
  const now = new Date();
  const wanted = [
    ...INDICES.map((id) => ({ id, sym: INSTRUMENTS[id].symbol })),
    ...(commodityMarketStatus(now) === "OPEN"
      ? COMMODITY_IDS.map((id) => ({ id, sym: COMMODITIES[id].symbol }))
      : []),
  ].map(({ id, sym }) => ({ snap: getCachedSnapshot(id), sym }));
  const partialSnaps = wanted.filter((x): x is { snap: NonNullable<ReturnType<typeof getCachedSnapshot>>; sym: string } => x.snap !== null);
  const failedIndices = wanted.filter((x) => x.snap === null).map((x) => `${x.sym}: not loaded yet`);

  const indexOptions = partialSnaps.map(({ snap, sym }) => evaluateVerifiedOptions(snap, sym, now));

  return {
    indexOptions,
    failedIndices,
    intradayResult: warmingStockResult("intraday", now),
    swingResult: warmingStockResult("swing", now),
    scanErrors: [],
    now,
    warming: true,
  };
}
