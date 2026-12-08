import { providerMode } from "@/lib/services/market";
import { resolveCredential } from "@/lib/services/upstoxAuth";
import { upstoxProvider } from "@/lib/services/upstoxMarket";
import { parseChartQuery } from "@/lib/lab/chartTarget";
import type { Candle } from "@/lib/types";

// Completed intraday bars for an index or a stock, and optionally one option contract. Read-only; reuses the provider's
// 60s candle cache. Every "not available" state returns 200 with available:false so the card keeps its stored bars.
export async function GET(req: Request) {
  const parsed = parseChartQuery(new URL(req.url).searchParams);
  if (!parsed.ok) return Response.json({ error: parsed.error }, { status: parsed.status });
  const { subject, minutes, option } = parsed.query;

  const fetchedAt = new Date().toISOString();
  const unavailable = (reason: string) => Response.json({ available: false, reason, fetchedAt, underlying: [], option: [] });
  if (!subject.key) return unavailable("NO_INSTRUMENT_KEY");
  if (providerMode() !== "upstox") return unavailable("PROVIDER_NOT_UPSTOX");
  const cred = await resolveCredential();
  if (!cred) return unavailable("NO_CREDENTIAL");

  const provider = upstoxProvider(cred.token);
  if (!provider.getMinuteCandles) return unavailable("PROVIDER_NO_INTRADAY");
  try {
    const underlying: Candle[] = await provider.getMinuteCandles(subject.key, minutes, subject.name, 60_000);
    const optionBars: Candle[] = option ? await provider.getMinuteCandles(option, minutes, subject.name, 60_000) : [];
    return Response.json({ available: true, reason: null, fetchedAt, underlying, option: optionBars });
  } catch {
    return unavailable("UPSTREAM_ERROR");
  }
}
