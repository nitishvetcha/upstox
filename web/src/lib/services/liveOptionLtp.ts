// Fresh Upstox V3 LTP for option contracts shown on /opportunities. Display-only: the engine decision stays on the
// cached snapshot. This only refreshes the "Live LTP" figure so it is not older than the page refresh.
import type { OptionsOpportunityResult } from "../engine/opportunityEngine.ts";
import { UPSTOX_API_BASE } from "./upstoxEndpoints.ts";
import { assertUpstoxNetworkAllowed } from "./upstoxNetworkGate.ts";

const CHUNK = 100;
const TIMEOUT_MS = 4_000;

export interface LtpFetchResult {
  prices: Map<string, number>;
  error: string | null;
}

// One batched read per 100 keys. Failures are returned, never thrown: a missing LTP must not break the page.
export async function fetchOptionLtps(token: string, keys: string[], fetchImpl: typeof fetch = fetch): Promise<LtpFetchResult> {
  const unique = [...new Set(keys)];
  const prices = new Map<string, number>();
  if (unique.length === 0) return { prices, error: null };
  try {
    assertUpstoxNetworkAllowed("/v3/market-quote/ltp");
    for (let i = 0; i < unique.length; i += CHUNK) {
      const url = new URL(`${UPSTOX_API_BASE}/v3/market-quote/ltp`);
      url.searchParams.set("instrument_key", unique.slice(i, i + CHUNK).join(","));
      const res = await fetchImpl(url.toString(), {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        cache: "no-store",
      });
      if (!res.ok) return { prices, error: `Live LTP request failed (HTTP ${res.status})` };
      const body = (await res.json()) as { data?: Record<string, { instrument_token?: string; last_price?: number }> };
      for (const [key, quote] of Object.entries(body.data ?? {})) {
        const price = quote?.last_price;
        if (typeof price !== "number" || !Number.isFinite(price) || price <= 0) continue;
        // Index by the pipe form (NSE_FO|token) used by instrumentKey, and keep the response key as an alias.
        const instrumentToken = quote.instrument_token ?? key.replace(":", "|");
        prices.set(instrumentToken, price);
        prices.set(key.replace(":", "|"), price);
      }
    }
    return { prices, error: null };
  } catch (err) {
    return { prices, error: `Live LTP unavailable: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export function instrumentKeysOf(indexOptions: OptionsOpportunityResult[]): string[] {
  return indexOptions.flatMap((r) => r.topOpportunities.flatMap((c) => (c.instrumentKey ? [c.instrumentKey] : [])));
}

// Returns a copy with liveLtp set on every candidate that has a fresh price. The input is not mutated (it is cached).
export function withLiveLtp(result: OptionsOpportunityResult, prices: Map<string, number>, at: string): OptionsOpportunityResult {
  return {
    ...result,
    topOpportunities: result.topOpportunities.map((c) => {
      const price = c.instrumentKey ? prices.get(c.instrumentKey) : undefined;
      return price === undefined ? c : { ...c, liveLtp: price, liveLtpAt: at };
    }),
  };
}
