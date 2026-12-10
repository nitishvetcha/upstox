// Fresh Upstox full quotes for option contracts shown on /opportunities. Display-only: the engine decision stays on the
// cached snapshot. Each page load (and each manual Refresh) re-reads LTP, best bid/ask and the last trade time, and stamps
// when the response arrived, so the card's quote age follows the feed, not the scan cache.
import type { OptionsOpportunityResult } from "../engine/opportunityEngine.ts";
import { UPSTOX_API_BASE } from "./upstoxEndpoints.ts";
import { assertUpstoxNetworkAllowed } from "./upstoxNetworkGate.ts";

const CHUNK = 100;
const TIMEOUT_MS = 4_000;

export interface LiveQuote {
  ltp: number;
  bid: number | null;          // best bid from the depth; null when the book has none
  ask: number | null;
  lastTradeTime: string | null; // exchange time of the last print, ISO
}

export interface LtpFetchResult {
  quotes: Map<string, LiveQuote>;
  error: string | null;
}

type RawQuote = { instrument_token?: string; last_price?: number; last_trade_time?: string | number; depth?: { buy?: { price?: number }[]; sell?: { price?: number }[] } };
const positive = (n: unknown) => (typeof n === "number" && Number.isFinite(n) && n > 0 ? n : null);
const bestOf = (levels: { price?: number }[] | undefined) => (levels ?? []).map((l) => positive(l?.price)).find((p) => p !== null) ?? null;

// One batched read per 100 keys. Failures are returned, never thrown: a missing quote must not break the page.
export async function fetchOptionLtps(token: string, keys: string[], fetchImpl: typeof fetch = fetch): Promise<LtpFetchResult> {
  const unique = [...new Set(keys)];
  const quotes = new Map<string, LiveQuote>();
  if (unique.length === 0) return { quotes, error: null };
  try {
    assertUpstoxNetworkAllowed("/v2/market-quote/quotes");
    for (let i = 0; i < unique.length; i += CHUNK) {
      const url = new URL(`${UPSTOX_API_BASE}/v2/market-quote/quotes`);
      url.searchParams.set("instrument_key", unique.slice(i, i + CHUNK).join(","));
      const res = await fetchImpl(url.toString(), {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        cache: "no-store",
      });
      if (!res.ok) return { quotes, error: `Live quote request failed (HTTP ${res.status})` };
      const body = (await res.json()) as { data?: Record<string, RawQuote> };
      for (const [key, raw] of Object.entries(body.data ?? {})) {
        const ltp = positive(raw?.last_price);
        if (ltp === null) continue;
        const ltt = Number(raw.last_trade_time);
        const quote: LiveQuote = {
          ltp,
          bid: bestOf(raw.depth?.buy),
          ask: bestOf(raw.depth?.sell),
          lastTradeTime: Number.isFinite(ltt) && ltt > 0 ? new Date(ltt).toISOString() : null,
        };
        // Index by the pipe form (NSE_FO|token) used by instrumentKey, and keep the response key as an alias.
        quotes.set(raw.instrument_token ?? key.replace(":", "|"), quote);
        quotes.set(key.replace(":", "|"), quote);
      }
    }
    return { quotes, error: null };
  } catch (err) {
    return { quotes, error: `Live quote unavailable: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export function instrumentKeysOf(indexOptions: OptionsOpportunityResult[]): string[] {
  return indexOptions.flatMap((r) => r.topOpportunities.flatMap((c) => (c.instrumentKey ? [c.instrumentKey] : [])));
}

// Returns a copy with the live quote set on every candidate that has one; `at` is when the response arrived. The input is
// not mutated (it is cached). A candidate without a live quote keeps no live fields, so the card falls back to the scan.
export function withLiveLtp(result: OptionsOpportunityResult, quotes: Map<string, LiveQuote>, at: string): OptionsOpportunityResult {
  return {
    ...result,
    topOpportunities: result.topOpportunities.map((c) => {
      const q = c.instrumentKey ? quotes.get(c.instrumentKey) : undefined;
      return q === undefined ? c : { ...c, liveLtp: q.ltp, liveLtpAt: at, liveBid: q.bid, liveAsk: q.ask, liveLastTradeTime: q.lastTradeTime };
    }),
  };
}
