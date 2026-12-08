import { isIndexId, getUnderlyingInstrument } from "@/lib/services/instrumentRegistry";
import { providerMode } from "@/lib/services/market";
import { resolveCredential } from "@/lib/services/upstoxAuth";
import { upstoxProvider } from "@/lib/services/upstoxMarket";
import type { Candle } from "@/lib/types";

// Upstox instrument keys look like NSE_FO|12345. Anything else is refused before it reaches the upstream URL.
const OPTION_KEY = /^[A-Z_]+\|[A-Za-z0-9&_-]{1,40}$/;

// Completed intraday bars for the underlying index and, when asked, one option contract. Read-only and uncached in Supabase:
// it reuses the provider's short-TTL candle cache. A missing credential or upstream error returns available:false so the
// card keeps its stored bars.
export async function GET(req: Request) {
  const url = new URL(req.url);
  const index = url.searchParams.get("index") ?? "";
  const minutes = Number(url.searchParams.get("minutes") ?? "5");
  const option = url.searchParams.get("option");
  if (!isIndexId(index)) return Response.json({ error: `Unknown index: ${index}` }, { status: 404 });
  if (minutes !== 2 && minutes !== 5) return Response.json({ error: "minutes must be 2 or 5" }, { status: 400 });
  if (option !== null && !OPTION_KEY.test(option)) return Response.json({ error: "invalid option instrument key" }, { status: 400 });

  const fetchedAt = new Date().toISOString();
  const unavailable = (reason: string) => Response.json({ available: false, reason, fetchedAt, underlying: [], option: [] });
  if (providerMode() !== "upstox") return unavailable("PROVIDER_NOT_UPSTOX");
  const cred = await resolveCredential();
  if (!cred) return unavailable("NO_CREDENTIAL");

  const provider = upstoxProvider(cred.token);
  if (!provider.getMinuteCandles) return unavailable("PROVIDER_NO_INTRADAY");
  const key = getUnderlyingInstrument(index)?.underlyingKey;
  if (!key) return unavailable("NO_UNDERLYING_KEY");
  try {
    const underlying: Candle[] = await provider.getMinuteCandles(key, minutes, index, 60_000);
    const optionBars: Candle[] = option ? await provider.getMinuteCandles(option, minutes, index, 60_000) : [];
    return Response.json({ available: true, reason: null, fetchedAt, underlying, option: optionBars });
  } catch {
    return unavailable("UPSTREAM_ERROR");
  }
}
