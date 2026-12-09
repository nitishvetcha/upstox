import * as fs from "node:fs";
import * as path from "node:path";
import { fetchUpstoxDailyBars } from "../../../../lib/services/upstoxCandles.ts";
// POST /api/stocks/swing-check handler with dependency injection for offline unit tests.
import { adjustDailyBackward, verifiedCorporateActions, type CorporateActionEvent } from "../../../../lib/stockV2/dataset.ts";
import { requireOperator } from "../../../../lib/operatorSession.ts";
import { resolveSymbol, stockQuote, type StockInstrument } from "../../../../lib/services/stockService.ts";
import { getAccessToken } from "../../../../lib/services/upstoxAuth.ts";
import { cached } from "../../../../lib/services/cache.ts";
import { istToday } from "../../../../lib/time.ts";
import {
  evaluateSingleStockSwingModeB,
  type SwingCheckEvaluation,
  type SwingCheckLiveQuote,
} from "../../../../lib/stockV2/swingCheck.ts";
import type { DailyBar } from "../../../../lib/stockV2/swingV1.ts";
import {
  defaultSavedPicksFile,
  findSwingPickMatch,
  loadPicks,
  statusLabel,
} from "../../../../lib/savedPicks.ts";
import { restoreSavedPicksIfMissing } from "../../../../lib/services/savedPicksPersistence.ts";

const CACHE_TTL_MS = 60_000;
// Verified split/bonus records. Only rows with verdict VERIFIED are read; the validation file currently holds none.
const CORP_ACTIONS_FILE = path.join(process.cwd(), ".research-data", "corporate-actions-verified-2026-11-08", "corporate-actions-validation.json");
let verifiedActions: { events: CorporateActionEvent[]; source: string } | null = null;
function loadVerifiedActions(): { events: CorporateActionEvent[]; source: string } {
  if (!verifiedActions) {
    try {
      verifiedActions = { events: verifiedCorporateActions(JSON.parse(fs.readFileSync(CORP_ACTIONS_FILE, "utf8"))), source: "corporate-actions-validation.json" };
    } catch {
      verifiedActions = { events: [], source: "validation file unreadable" };
    }
  }
  return verifiedActions;
}
const MAX_CHECK_CACHE = 25;

type CacheEntry = { expiresAt: number; result: SwingCheckEvaluation };
const gCheck = globalThis as typeof globalThis & { __swingCheckCache?: Map<string, CacheEntry> };

export function clearSwingCheckCache(): void {
  gCheck.__swingCheckCache?.clear();
}

export function normalizeEquitySymbolInput(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw
    .trim()
    .toUpperCase()
    .replace(/\.(NS|NSE|BO|BSE)$/i, "")
    .replace(/[^A-Z0-9&-]/g, "");
}


export interface SwingCheckDeps {
  resolveSymbolFn?: (symbol: string) => Promise<StockInstrument | null>;
  fetchMarketInputsFn?: (inst: StockInstrument, now: Date) => Promise<{
    stockBars: DailyBar[];
    niftyBars: DailyBar[];
    liveQuote: SwingCheckLiveQuote | null;
  }>;
  now?: Date;
}

export async function handleSwingCheck(
  request: Request,
  deps: SwingCheckDeps = {},
): Promise<Response> {
  const refused = requireOperator(request);
  if (refused) return refused;

  let body: { symbol?: unknown } | null = null;
  try {
    body = (await request.json()) as { symbol?: unknown };
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const symbol = normalizeEquitySymbolInput(body?.symbol);
  if (!symbol || symbol.length < 2 || symbol.length > 24) {
    return Response.json({ error: "Valid NSE equity symbol required (e.g. BEL, RELIANCE)" }, { status: 400 });
  }

  const resolveFn = deps.resolveSymbolFn ?? resolveSymbol;
  const inst = await resolveFn(symbol);
  if (!inst || inst.kind !== "EQUITY") {
    return Response.json({ error: `Unknown NSE equity symbol: ${symbol}` }, { status: 404 });
  }

  const now = deps.now ?? new Date();
  const useCache = !deps.fetchMarketInputsFn;
  const cacheMap = (gCheck.__swingCheckCache ??= new Map<string, CacheEntry>());
  const cacheKey = `${inst.symbol}:${istToday(now)}`;

  let evaluation: SwingCheckEvaluation | null = null;
  if (useCache) {
    const hit = cacheMap.get(cacheKey);
    if (hit && hit.expiresAt > now.getTime()) {
      evaluation = hit.result;
    } else if (hit) {
      cacheMap.delete(cacheKey);
    }
  }

  if (!evaluation) {
    let stockBars: DailyBar[];
    let niftyBars: DailyBar[];
    let liveQuote: SwingCheckLiveQuote | null;

    if (deps.fetchMarketInputsFn) {
      const data = await deps.fetchMarketInputsFn(inst, now);
      stockBars = data.stockBars;
      niftyBars = data.niftyBars;
      liveQuote = data.liveQuote;
    } else {
      if (process.env.MARKET_DATA_PROVIDER !== "upstox") {
        return Response.json(
          { error: "Live Upstox connection required to fetch daily candles", reason: "UPSTOX_NOT_CONNECTED" },
          { status: 503 },
        );
      }
      const token = await getAccessToken();
      if (!token) {
        return Response.json(
          { error: "Upstox access token unavailable — connect Upstox first", reason: "UPSTOX_NOT_CONNECTED" },
          { status: 503 },
        );
      }

      const toDate = istToday(now);
      const fromDate = new Date(now.getTime() - 140 * 86_400_000).toISOString().slice(0, 10);

      const [fetchedNiftyBars, fetchedStockBars, quote] = await Promise.all([
        cached(`swing-check:nifty-daily:${toDate}`, 15 * 60_000, () =>
          fetchUpstoxDailyBars(token, "NSE_INDEX|Nifty 50", toDate, fromDate),
        ),
        fetchUpstoxDailyBars(token, inst.instrumentKey, toDate, fromDate),
        stockQuote(inst).catch(() => null),
      ]);

      stockBars = fetchedStockBars;
      niftyBars = fetchedNiftyBars;
      liveQuote = quote
        ? {
            ltp: quote.ltp,
            open: quote.open,
            high: quote.high,
            low: quote.low,
            volume: quote.volume,
            exchangeTimestamp: quote.exchangeTimestamp,
            sessionDate: quote.sessionDate,
            freshness: quote.freshness,
          }
        : null;
    }

    // Adjust before the EMAs and ATR see the bars. The fail-closed gap guard in the evaluator still runs on the result.
    const actions = loadVerifiedActions();
    const adjusted = adjustDailyBackward(stockBars, inst.symbol, actions.events);

    evaluation = evaluateSingleStockSwingModeB({
      symbol: inst.symbol,
      name: inst.name,
      instrumentKey: inst.instrumentKey,
      stockBars: adjusted.bars,
      niftyBars,
      liveQuote,
      now,
      corporateActions: { source: actions.source, applied: adjusted.applied },
    });

    if (useCache) {
      for (const [k, v] of cacheMap) {
        if (v.expiresAt <= now.getTime()) cacheMap.delete(k);
      }
      while (cacheMap.size >= MAX_CHECK_CACHE) {
        const oldest = cacheMap.keys().next().value;
        if (oldest) cacheMap.delete(oldest);
      }
      cacheMap.set(cacheKey, { expiresAt: now.getTime() + CACHE_TTL_MS, result: evaluation });
    }
  }

  const file = defaultSavedPicksFile();
  await restoreSavedPicksIfMissing(file);
  const matched = findSwingPickMatch(loadPicks(file), {
    symbol: evaluation.symbol,
    referenceEntry: evaluation.entryPrice,
    stopLoss: evaluation.stopLoss,
    target: evaluation.targetPrice,
    signalDate: evaluation.signalDate,
  });

  return Response.json({
    ...evaluation,
    savedPick: matched
      ? {
          id: matched.id,
          savedAt: matched.savedAt,
          validation: matched.validation,
          source: matched.source,
          statusLabel: statusLabel(matched),
        }
      : null,
  });
}
