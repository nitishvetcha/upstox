// Top strip on Home: each index's spot, its change on the day and its regime, and how old the quotes are. Quote age comes
// from the market source's fetch time; the oldest index sets the warning, so one stale feed is never hidden.
import { freshnessOf } from "@/lib/time";
import type { Analysis } from "@/lib/types";

export interface IndexPulse {
  symbol: string;
  spot: number | null;
  changePct: number | null;
  regime: string;
}

// The freshness sentence. LIVE under 30 s, AGING to 120 s, STALE beyond (time.ts thresholds).
export function quoteFreshnessText(oldestFetchedAt: string | null, now: Date): { text: string; stale: boolean } {
  const { freshness, freshnessSeconds } = freshnessOf(oldestFetchedAt, now);
  if (freshness === null || freshnessSeconds === null) return { text: "Quote time unavailable", stale: true };
  if (freshness === "STALE") {
    return { text: `Stale: ${freshnessSeconds}s old. Quotes are over two minutes old; refresh before acting.`, stale: true };
  }
  return { text: `${freshness === "LIVE" ? "Live" : "Aging"}: ${freshnessSeconds}s ago`, stale: false };
}

export function indexPulses(analyses: readonly Analysis[]): IndexPulse[] {
  return analyses.map((a) => {
    const s = a.snapshot;
    if (s.fallbackReason) return { symbol: s.index.toUpperCase(), spot: null, changePct: null, regime: "live data unavailable" }; // never simulated numbers
    const changePct = s.spot && s.prevClose ? ((s.spot - s.prevClose) / s.prevClose) * 100 : null;
    return { symbol: s.index.toUpperCase(), spot: s.spot ?? null, changePct, regime: a.regime.toLowerCase() };
  });
}

export function oldestQuoteTime(analyses: readonly Analysis[]): string | null {
  const times = analyses.map((a) => a.snapshot.sources?.market?.fetchedAt).filter((t): t is string => Boolean(t));
  if (times.length === 0) return null;
  return times.reduce((oldest, t) => (Date.parse(t) < Date.parse(oldest) ? t : oldest));
}

export function MarketStatusStrip({ analyses, now }: { analyses: readonly Analysis[]; now: Date }) {
  const pulses = indexPulses(analyses);
  const fresh = quoteFreshnessText(oldestQuoteTime(analyses), now);
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      {pulses.map((p) => (
        <span key={p.symbol} className="rounded-lg border border-zinc-800 bg-zinc-900/70 px-2.5 py-1 text-zinc-200">
          <span className="font-semibold">{p.symbol}</span>{" "}
          <span className="tabular-nums">{p.spot === null ? "—" : p.spot.toLocaleString("en-IN", { maximumFractionDigits: 2 })}</span>
          {p.changePct !== null && (
            <span className={`ml-1 tabular-nums ${p.changePct >= 0 ? "text-emerald-400" : "text-rose-400"}`}>
              {p.changePct >= 0 ? "+" : ""}{p.changePct.toFixed(2)}%
            </span>
          )}
          <span className="ml-2 text-zinc-500">{p.regime}</span>
        </span>
      ))}
      <span role="status" className={`rounded-lg border px-2.5 py-1 font-semibold ${fresh.stale ? "border-rose-700/60 bg-rose-950/40 text-rose-300" : "border-emerald-800/60 bg-emerald-950/30 text-emerald-300"}`}>
        {fresh.text}
      </span>
    </div>
  );
}
