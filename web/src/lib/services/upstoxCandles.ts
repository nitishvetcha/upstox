// The one Upstox daily-candle fetch used by swing scanning, the swing checker and the long-term module.
// Returns [] on any failure so callers degrade to partial data instead of throwing.
import type { DailyBar } from "../stockV2/swingV1.ts";
import { UPSTOX_API_BASE } from "./upstoxEndpoints.ts";
import { assertUpstoxNetworkAllowed } from "./upstoxNetworkGate.ts";

export async function fetchUpstoxDailyBars(
  token: string,
  instrumentKey: string,
  toDate: string,
  fromDate: string,
  timeoutMs = 8_000,
): Promise<DailyBar[]> {
  const endpoint = `/v3/historical-candle/${encodeURIComponent(instrumentKey)}/days/1/${toDate}/${fromDate}`;
  assertUpstoxNetworkAllowed(endpoint);
  const res = await fetch(`${UPSTOX_API_BASE}${endpoint}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
    cache: "no-store",
  });
  if (!res.ok) return [];
  const body = (await res.json().catch(() => null)) as { status?: string; data?: { candles?: unknown[][] } } | null;
  const rows = body?.data?.candles;
  if (!Array.isArray(rows)) return [];
  return rows
    .map((r) => ({
      date: String(r[0]).slice(0, 10),
      open: Number(r[1]),
      high: Number(r[2]),
      low: Number(r[3]),
      close: Number(r[4]),
      volume: Number(r[5]),
    }))
    .filter((b) => Number.isFinite(b.close) && b.close > 0)
    .sort((a, b) => a.date.localeCompare(b.date));
}
