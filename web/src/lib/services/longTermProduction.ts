// Production wiring for the long-term module: Upstox candles and fundamentals, Supabase store, Telegram.
// Only the routes and the weekly trigger import this file. Nothing here runs in the 60-second loop.
import { ALL_LIQUID_CONSTITUENTS } from "./breadthConstituents.generated.ts";
import { getAccessToken } from "./upstoxAuth.ts";
import { UPSTOX_API_BASE } from "./upstoxEndpoints.ts";
import { assertUpstoxNetworkAllowed } from "./upstoxNetworkGate.ts";
import { getFundamentals } from "./longTermFundamentals.ts";
import { loadLongTermSavedHoldings, loadLongTermSnapshot, saveLongTermSavedHoldings, saveLongTermSnapshot, supabaseEnabled } from "./supabasePersistence.ts";
import { sendTelegramMessage } from "./notificationService.ts";
import type { ScanCandidate, ScanDeps, StoreDeps } from "./longTermScanner.ts";
import type { HoldingsIo } from "./longTermSavedStore.ts";
import type { DailyBar } from "../stockV2/swingV1.ts";
import { istToday } from "../time.ts";

export const CANDLE_THROTTLE_MS = 250; // 240 candle calls per minute, under the 500/min limit
export const CANDLE_DAYS = 420;

const isoDaysAgo = (now: Date, days: number) => new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10);

export async function fetchDailyBars(token: string, instrumentKey: string, now: Date): Promise<DailyBar[]> {
  const endpoint = `/v3/historical-candle/${encodeURIComponent(instrumentKey)}/days/1/${istToday(now)}/${isoDaysAgo(now, CANDLE_DAYS)}`;
  assertUpstoxNetworkAllowed(endpoint);
  const res = await fetch(`${UPSTOX_API_BASE}${endpoint}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    signal: AbortSignal.timeout(8_000),
    cache: "no-store",
  });
  if (!res.ok) return [];
  const body = (await res.json().catch(() => null)) as { data?: { candles?: unknown[][] } } | null;
  const rows = body?.data?.candles;
  if (!Array.isArray(rows)) return [];
  return rows
    .map((r) => ({ date: String(r[0]).slice(0, 10), open: Number(r[1]), high: Number(r[2]), low: Number(r[3]), close: Number(r[4]), volume: Number(r[5]) }))
    .filter((b) => Number.isFinite(b.close) && b.close > 0)
    .sort((a, b) => a.date.localeCompare(b.date));
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// The scan needs a connected Upstox session. Returns null if not connected, so the caller can refuse cleanly.
export async function scanDepsFor(capital: number): Promise<ScanDeps | null> {
  const token = await getAccessToken().catch(() => null);
  if (!token) return null;
  return {
    capital,
    now: () => new Date(),
    sleep,
    candidates: async (): Promise<ScanCandidate[]> => {
      const out: ScanCandidate[] = [];
      for (let i = 0; i < ALL_LIQUID_CONSTITUENTS.length; i++) {
        const c = ALL_LIQUID_CONSTITUENTS[i]!;
        if (i > 0) await sleep(CANDLE_THROTTLE_MS);
        const bars = await fetchDailyBars(token, c.instrumentKey, new Date()).catch(() => [] as DailyBar[]);
        out.push({ symbol: c.symbol, name: c.name, isin: c.isin, instrumentKey: c.instrumentKey, bars });
      }
      return out;
    },
    fundamentals: (isin) => getFundamentals(isin, token),
  };
}

export const productionStore: StoreDeps = {
  load: async () => {
    const r = await loadLongTermSnapshot();
    if (!r.ok) return { ok: false };
    return { ok: true, snapshot: (r.snapshot as never) ?? null };
  },
  save: (s) => saveLongTermSnapshot(s),
};

export const productionSend = (text: string) => sendTelegramMessage(text);

export function tokenFor(): Promise<string | null> {
  return getAccessToken().catch(() => null);
}

export { getFundamentals };

export const holdingsIo: HoldingsIo = {
  enabled: supabaseEnabled,
  load: () => loadLongTermSavedHoldings(),
  save: (h) => saveLongTermSavedHoldings(h),
};
