// Live inputs for the 15:40 stock digest: the NSE universe screen, the held-stock downgrades, and the Telegram send.
// Only runStockDigestLive is called from the bot loop, and it does nothing outside the 15:40-15:55 window, so the
// universe scan runs at most once a day.
import { fetchDailyBars, getFundamentals, tokenFor } from "./longTermProduction.ts";
import { loadScreenerSlice, loadScreenerStock, SCREENER_UNIVERSE_SIZE } from "./screenerLoad.ts";
import { screenUniverse } from "./marketScreener.ts";
import { loadStockHoldings } from "./portfolioHoldings.ts";
import { ALL_LIQUID_CONSTITUENTS } from "./breadthConstituents.generated.ts";
import { eventNear, scoreHolding } from "./portfolioHealth.ts";
import { loadQuarterly } from "./longTermQuarterly.ts";
import { sendTelegramMessage } from "./notificationService.ts";
import { inStockDigestWindow, runStockDigest, type HeldAction } from "./stockDigest.ts";
import { istToday } from "../time.ts";
import { laneStatus, positionalPicks, swingRegime, type SwingRegime } from "./positionalSwingLane.ts";
import { savePositionalSnapshot } from "./positionalSwingStore.ts";

const NIFTY_KEY = "NSE_INDEX|Nifty 50";

// NIFTY 50 against its 200-DMA. A failed fetch is UNKNOWN, which closes the positional lane rather than opening it.
export async function niftyRegime(token: string, now: Date): Promise<SwingRegime> {
  const bars = await fetchDailyBars(token, NIFTY_KEY, now).catch(() => []);
  return swingRegime(bars.map((b) => b.close));
}

const DIGEST_SCAN_LIMIT = 60; // one post-market pass: wider than a page view, still inside the rate limit
const MAX_HELD = 25;

// Held stocks that have dropped to TRIM / EXIT, or that are inside an earnings caution window.
export async function heldActionsNow(token: string, now: Date): Promise<HeldAction[]> {
  const loaded = await loadStockHoldings(token);
  const today = istToday(now);
  const out: HeldAction[] = [];
  for (const h of loaded.holdings.slice(0, MAX_HELD)) {
    const entry = ALL_LIQUID_CONSTITUENTS.find((c) => c.symbol === h.symbol);
    if (!entry) continue;
    const stock = await loadScreenerStock(h.symbol, entry.isin, token, now).catch(() => null);
    if (!stock) continue;
    const fundamentals = await getFundamentals(entry.isin, token, undefined, now).catch(() => null);
    const days = (fundamentals?.corporateActions ?? [])
      .map((a) => a.expiryDate)
      .filter((d) => /^\d{4}-\d{2}-\d{2}/.test(d))
      .map((d) => d.slice(0, 10));
    const near = eventNear(days, today);
    const quarterly = loadQuarterly(entry.isin);
    const score = scoreHolding({
      ltp: stock.ltp, ema200: stock.ema200,
      pe: stock.pe, sectorPe: stock.sectorPe, pb: stock.pb, sectorPb: stock.sectorPb,
      pledgePct: quarterly?.promoterPledgePct ?? null,
      eventNear: near,
    });
    // Only a downgrade or an event is worth a message; a WATCH on missing data alone is noise.
    if (score.rating === "TRIM") out.push({ symbol: h.symbol, rating: "TRIM", reason: score.reasons[0] ?? "downgraded to TRIM" });
    else if (near) out.push({ symbol: h.symbol, rating: "WATCH", reason: "corporate event within 3 trading sessions" });
  }
  return out;
}

export async function runStockDigestLive(now: Date = new Date()): Promise<boolean> {
  // Checked before anything else: the bot ticks every 20 seconds and must not fetch a token or scan outside the window.
  if (!inStockDigestWindow(now)) return false;
  const token = await tokenFor().catch(() => null);
  if (!token) return false;
  let scanned = 0;
  let rows: Awaited<ReturnType<typeof screenUniverse>> = [];
  const regime = await niftyRegime(token, now);
  const status = laneStatus();
  const sent = await runStockDigest(now, {
    rows: async () => {
      const { stocks } = await loadScreenerSlice(token, now, DIGEST_SCAN_LIMIT);
      scanned = stocks.length;
      rows = screenUniverse(stocks);
      return rows;
    },
    heldActions: () => heldActionsNow(token, now),
    coverage: () => ({ scanned, universe: SCREENER_UNIVERSE_SIZE }),
    send: async (text) => (await sendTelegramMessage(text)).success,
    regime,
    status,
  });
  // /overview reads this snapshot, so the home page never runs a universe scan on page load.
  if (rows.length > 0) {
    savePositionalSnapshot({
      generatedAt: now.toISOString(),
      tradingDay: istToday(now),
      regime,
      status,
      picks: positionalPicks(rows, regime),
      scanned,
      universe: SCREENER_UNIVERSE_SIZE,
    });
  }
  return sent;
}
