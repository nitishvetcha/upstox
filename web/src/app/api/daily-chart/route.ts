import { providerMode } from "@/lib/services/market";
import { resolveCredential } from "@/lib/services/upstoxAuth";
import { fetchUpstoxDailyBars } from "@/lib/services/upstoxCandles";
import { isAfterSessionClose } from "@/lib/stockV2/swingQuality";
import { istToday } from "@/lib/time";
import { parseChartQuery } from "@/lib/lab/chartTarget";
import { createDayCache } from "@/lib/dayCache";
import type { Candle } from "@/lib/types";

// Daily candles for a saved stock or index pick: ~200 calendar days, enough for EMA 50 and RSI(14). Cached in memory per
// instrument and IST day, so one day costs one upstream request per instrument.
const cache = createDayCache<Candle[]>();

const addDays = (ymd: string, n: number) => new Date(Date.parse(`${ymd}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

export async function GET(req: Request) {
  const parsed = parseChartQuery(new URL(req.url).searchParams);
  if (!parsed.ok) return Response.json({ error: parsed.error }, { status: parsed.status });
  const { subject } = parsed.query;

  const now = new Date();
  const fetchedAt = now.toISOString();
  const unavailable = (reason: string) => Response.json({ available: false, reason, fetchedAt, bars: [] });
  if (!subject.key) return unavailable("NO_INSTRUMENT_KEY");

  const day = istToday(now);
  const cached = cache.get(subject.key, day);
  if (cached) return Response.json({ available: true, reason: null, fetchedAt, bars: cached });

  if (providerMode() !== "upstox") return unavailable("PROVIDER_NOT_UPSTOX");
  const cred = await resolveCredential();
  if (!cred) return unavailable("NO_CREDENTIAL");

  try {
    const raw = await fetchUpstoxDailyBars(cred.token, subject.key, day, addDays(day, -200));
    // Today's bar is only final after the 15:30 IST close; until then the historical series may hold a partial day.
    const finished = raw.filter((b) => b.date < day || isAfterSessionClose(now));
    const bars: Candle[] = finished.map((b) => ({
      timestamp: `${b.date}T15:30:00+05:30`,
      open: b.open,
      high: b.high,
      low: b.low,
      close: b.close,
      volume: b.volume,
    }));
    cache.set(subject.key, day, bars);
    return Response.json({ available: true, reason: null, fetchedAt, bars });
  } catch {
    return unavailable("UPSTREAM_ERROR");
  }
}
