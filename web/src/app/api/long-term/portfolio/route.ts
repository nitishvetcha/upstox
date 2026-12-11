export const dynamic = "force-dynamic";

// My Portfolio Health: rates each held stock from the long-term evaluator's own numbers. Read-only: no order calls.
import { requireOperator } from "@/lib/operatorSession";
import { ALL_LIQUID_CONSTITUENTS } from "@/lib/services/breadthConstituents.generated";
import { resolveSymbol, stockQuote } from "@/lib/services/stockService";
import { evaluateLongTerm, DEFAULT_LONG_TERM_CAPITAL } from "@/lib/services/longTermEvaluator";
import { loadQuarterly } from "@/lib/services/longTermQuarterly";
import { fetchDailyBars, getFundamentals, tokenFor } from "@/lib/services/longTermProduction";
import { loadStockHoldings, type HeldStock } from "@/lib/services/portfolioHoldings";
import { ema200Of, eventNear, scoreHolding } from "@/lib/services/portfolioHealth";
import { matchesPreset, SCREENER_BADGE, SCREENER_PRESETS, type PresetId } from "@/lib/services/screenerPresets";
import { istToday } from "@/lib/time";

const MAX_HOLDINGS = 25; // one evaluation per stock, run one after another within the Upstox slot limits

async function evaluateHolding(h: HeldStock, token: string | null, now: Date) {
  const base = { symbol: h.symbol, quantity: h.quantity, avgPrice: h.avgPrice };
  const unrated = (reason: string) => ({ ...base, ltp: null, ema200: null, rating: null, reasons: [reason], presets: null });
  if (!token) return unrated("No Upstox connection: the rating needs live data");
  try {
    const inst = await resolveSymbol(h.symbol);
    if (!inst || inst.kind !== "EQUITY") return unrated("Not an NSE equity in the instrument list");
    const isin = ALL_LIQUID_CONSTITUENTS.find((c) => c.symbol === h.symbol)?.isin ?? inst.isin ?? null;
    if (!isin) return unrated("ISIN not available for this symbol yet");
    const fundamentals = await getFundamentals(isin, token, undefined, now).catch(() => null);
    const candles = await fetchDailyBars(token, inst.instrumentKey, now).catch(() => []);
    const quote = await stockQuote(inst, now).catch(() => null);
    const ltp = quote?.ltp != null && quote.ltp > 0 ? quote.ltp : null;
    const quarterly = loadQuarterly(isin);
    const result = evaluateLongTerm({ symbol: h.symbol, capital: DEFAULT_LONG_TERM_CAPITAL, now, ltp, fundamentals, candles, quarterly });
    const closes = candles.map((c) => c.close);
    const volumes = candles.map((c) => c.volume);
    const today = istToday(now);
    // A corporate event date that does not read as YYYY-MM-DD is ignored by the window check, so it is not treated as a match.
    const eventDays = result.corporateActions.upcoming.map((a) => a.expiryDate).filter((d) => /^\d{4}-\d{2}-\d{2}/.test(d)).map((d) => d.slice(0, 10));
    const score = scoreHolding({
      ltp: ltp ?? result.technicals.ltp,
      ema200: ema200Of(closes),
      pe: result.valuation.pe,
      sectorPe: result.valuation.sectorPe,
      pb: result.valuation.pb,
      sectorPb: result.valuation.sectorPb,
      pledgePct: quarterly?.promoterPledgePct ?? null,
      eventNear: eventNear(eventDays, today),
    });
    const presets = Object.fromEntries(
      SCREENER_PRESETS.map((p) => [p.id, matchesPreset(p.id as PresetId, { closes, volumes, roePct: quarterly?.roePct ?? null, debtToEquity: quarterly?.debtToEquity ?? null })]),
    );
    return { ...base, ltp, ema200: ema200Of(closes), rating: score.rating, reasons: score.reasons, presets };
  } catch (err) {
    return unrated(`Evaluation failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function GET(request: Request) {
  const refused = requireOperator(request);
  if (refused) return refused;
  const now = new Date();
  const token = await tokenFor().catch(() => null);
  const loaded = await loadStockHoldings(token);
  const rows = [];
  for (const h of loaded.holdings.slice(0, MAX_HOLDINGS)) rows.push(await evaluateHolding(h, token, now));
  return Response.json({
    generatedAt: now.toISOString(),
    tradingDay: istToday(now),
    source: loaded.source,
    error: loaded.error,
    truncated: loaded.holdings.length > MAX_HOLDINGS,
    badge: SCREENER_BADGE,
    presets: SCREENER_PRESETS,
    rows,
  });
}
