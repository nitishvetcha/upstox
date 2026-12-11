export const dynamic = "force-dynamic";

// Market Screener over the /long-term NSE universe. Read-only: daily bars and quotes only, no order calls.
//
// Coverage is capped per request. Each stock costs one bars call plus one quote call, so scanning all of the
// universe in one request would blow the Upstox rate limit and the request timeout. The response always reports
// `scanned` against `universe`, so the page can state what it actually looked at.
import { requireOperator } from "@/lib/operatorSession";
import { tokenFor } from "@/lib/services/longTermProduction";
import { screenUniverse, badgeCounts, SCREENER_UNIVERSE_LABEL } from "@/lib/services/marketScreener";
import {
  loadScreenerSlice, SCREENER_DEFAULT_LIMIT, SCREENER_MAX_LIMIT, SCREENER_UNIVERSE_SIZE,
} from "@/lib/services/screenerLoad";
import { SCREENER_BADGE, SCREENER_PRESETS } from "@/lib/services/screenerPresets";
import { istToday } from "@/lib/time";

export async function GET(request: Request) {
  const refused = requireOperator(request);
  if (refused) return refused;
  const now = new Date();
  const url = new URL(request.url);
  const limit = Math.min(SCREENER_MAX_LIMIT, Math.max(1, Number(url.searchParams.get("limit")) || SCREENER_DEFAULT_LIMIT));
  const offset = Math.max(0, Number(url.searchParams.get("offset")) || 0);

  const base = {
    generatedAt: now.toISOString(),
    tradingDay: istToday(now),
    label: SCREENER_UNIVERSE_LABEL,
    badge: SCREENER_BADGE,
    presets: SCREENER_PRESETS,
    universe: SCREENER_UNIVERSE_SIZE,
    offset,
  };

  const token = await tokenFor().catch(() => null);
  if (!token) {
    return Response.json({
      ...base, scanned: 0, requested: 0, rows: [], counts: { BUY: 0, HOLD: 0, AVOID: 0 },
      error: "No Upstox connection: the screen needs live daily bars.",
    });
  }

  const { stocks, requested } = await loadScreenerSlice(token, now, limit, offset);
  const rows = screenUniverse(stocks);
  return Response.json({
    ...base,
    scanned: stocks.length,
    requested,
    counts: badgeCounts(rows),
    rows: rows.map((r) => ({
      symbol: r.symbol,
      ltp: r.ltp,
      score: r.qvm.score,
      badge: r.qvm.badge,
      rationale: r.qvm.rationale,
      swing: r.qvm.swing,
      presets: r.presets,
      digestWorthy: r.digestWorthy,
    })),
    error: null,
  });
}
