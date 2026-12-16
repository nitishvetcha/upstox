// Live inputs for the 08:50 digest: India VIX, the paper ledger, held stocks with an event today, and the Telegram send.
// Only runPreMarketDigestLive is called from the bot loop; it does nothing outside the 08:50–09:05 window.
import { VIX_KEY } from "./historicalContext.ts";
import { getFundamentals, tokenFor } from "./longTermProduction.ts";
import { resolveCredential } from "./upstoxAuth.ts";
import { upstoxProvider } from "./upstoxMarket.ts";
import { getPaperTradingEngine } from "./paperStore.ts";
import { loadStockHoldings } from "./portfolioHoldings.ts";
import { eventNear } from "./portfolioHealth.ts";
import { inDigestWindow, runPreMarketDigest } from "./preMarketDigest.ts";
import { ALL_LIQUID_CONSTITUENTS } from "./breadthConstituents.generated.ts";
import { istToday } from "../time.ts";

const QUOTE_MAX_AGE_MS = 5 * 60_000; // same freshness rule as the lab's candle gate

export async function fetchIndiaVix(): Promise<number | null> {
  const credential = await resolveCredential().catch(() => null);
  if (!credential) return null;
  const provider = upstoxProvider(credential.token);
  const q = provider.getIndexLtp ? await provider.getIndexLtp(VIX_KEY).catch(() => null) : null;
  return q?.lastTradeTime && Date.now() - Date.parse(q.lastTradeTime) <= QUOTE_MAX_AGE_MS ? q.ltp : null;
}

// Held stocks whose corporate event falls inside the caution window today. Stocks whose fundamentals cannot be read are skipped
// and not shown as cautioned: the digest reports only what the app can confirm.
export async function longTermCautionToday(now: Date): Promise<string[]> {
  const token = await tokenFor().catch(() => null);
  if (!token) return [];
  const loaded = await loadStockHoldings(token);
  const today = istToday(now);
  const out: string[] = [];
  for (const h of loaded.holdings.slice(0, 25)) {
    const isin = ALL_LIQUID_CONSTITUENTS.find((c) => c.symbol === h.symbol)?.isin ?? null;
    if (!isin) continue;
    const f = await getFundamentals(isin, token, undefined, now).catch(() => null);
    if (!f) continue;
    const days = (f.corporateActions ?? []).map((a) => a.expiryDate).filter((d) => /^\d{4}-\d{2}-\d{2}/.test(d)).map((d) => d.slice(0, 10));
    if (eventNear(days, today)) out.push(h.symbol);
  }
  return out;
}

export async function runPreMarketDigestLive(now: Date = new Date()): Promise<boolean> {
  if (!inDigestWindow(now)) return false;
  return runPreMarketDigest(now, {
    trades: getPaperTradingEngine().getTrades(),
    vix: fetchIndiaVix,
    cautionSymbols: () => longTermCautionToday(now),
    // Not sent to Telegram: a pre-market status digest is not actionable. true marks the day done so it does not retry.
    send: async () => true,
  });
}
