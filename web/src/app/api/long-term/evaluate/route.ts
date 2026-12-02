export const dynamic = "force-dynamic";

// On-demand calculator for any NSE equity symbol. Cached fundamentals (24h per ISIN); no background work.
import { requireOperator } from "@/lib/operatorSession";
import { ALL_LIQUID_CONSTITUENTS } from "@/lib/services/breadthConstituents.generated";
import { resolveSymbol } from "@/lib/services/stockService";
import { evaluateLongTerm, DEFAULT_LONG_TERM_CAPITAL } from "@/lib/services/longTermEvaluator";
import { fetchDailyBars, getFundamentals, tokenFor } from "@/lib/services/longTermProduction";
import { normalizeEquitySymbolInput } from "@/app/api/stocks/swing-check/swingCheckHandler";
import { istToday } from "@/lib/time";

export async function GET(request: Request) {
  const refused = requireOperator(request);
  if (refused) return refused;
  const url = new URL(request.url);
  const symbol = normalizeEquitySymbolInput(url.searchParams.get("symbol"));
  if (!symbol) return Response.json({ error: "NSE symbol required (e.g. TCS)" }, { status: 400 });
  const capRaw = Number(url.searchParams.get("capital") ?? DEFAULT_LONG_TERM_CAPITAL);
  const capital = Number.isFinite(capRaw) ? Math.min(Math.max(capRaw, 1_000), 10_000_000) : DEFAULT_LONG_TERM_CAPITAL;

  const inst = await resolveSymbol(symbol);
  if (!inst || inst.kind !== "EQUITY") return Response.json({ error: `Unknown NSE equity symbol: ${symbol}` }, { status: 404 });
  const constituent = ALL_LIQUID_CONSTITUENTS.find((c) => c.symbol === symbol);
  const isin = constituent?.isin ?? inst.isin ?? null;
  if (!isin) return Response.json({ error: "ISIN not available for this symbol yet" }, { status: 422 });

  const token = await tokenFor();
  if (!token) return Response.json({ error: "Upstox connection required", reason: "UPSTOX_NOT_CONNECTED" }, { status: 503 });

  const now = new Date();
  const [fundamentals, candles] = await Promise.all([
    getFundamentals(isin, token, undefined, now).catch(() => null),
    fetchDailyBars(token, inst.instrumentKey, now).catch(() => []),
  ]);
  const result = evaluateLongTerm({ symbol, capital, now, ltp: null, fundamentals, candles });
  return Response.json({ generatedAt: now.toISOString(), tradingDay: istToday(now), result });
}
