import LaneCountdown from "@/components/LaneCountdown";
import { loadOverviewSummary } from "@/lib/overview/loadSummary";
import { PROVISIONAL_PRIME_NOTE } from "@/lib/recommendations/candidates";
import { PositionalSwingCard } from "@/components/PositionalSwingCard";
import { readPositionalSnapshot } from "@/lib/services/positionalSwingStore";
import { istToday } from "@/lib/time";
import { TradeReadinessBanner } from "@/components/TradeReadinessBanner";
import { bannerServerInputs, dailyLossCapHitNow, eligibleQuoteAgeNow } from "@/lib/services/readinessInputs";

export const dynamic = "force-dynamic";

const READINESS_TARGET = 250;

export default async function OverviewPage() {
  const now = new Date();
  const s = await loadOverviewSummary(now);
  const nextScanMs = s.nextScanAt ? Date.parse(s.nextScanAt) - now.getTime() : null;
  const completed = s.readiness?.completedTrades ?? null;
  const positional = readPositionalSnapshot();

  const banner = await bannerServerInputs(now);
  return (
    <div className="space-y-6">
      <TradeReadinessBanner {...banner} dailyLossCapHit={dailyLossCapHitNow(now)} worstQuoteAgeSeconds={await eligibleQuoteAgeNow(now)} />
      <header className="flex flex-wrap items-baseline justify-between gap-3">
        <h1 className="text-2xl font-semibold tracking-tight text-zinc-50">Lanes &amp; Readiness</h1>
        <p className="text-sm text-zinc-400">
          <LaneCountdown label="Next scan in" msRemaining={nextScanMs} fallback="Next scan: none today" />
        </p>
      </header>

      <div className="grid gap-4 md:grid-cols-2">
        <section className="rounded-lg border border-zinc-800 p-4">
          <h2 className="text-sm font-semibold text-zinc-100">Lane status</h2>
          <ul className="mt-3 space-y-3 text-sm">
            {s.lanes.map((l) => (
              <li key={l.lane}>
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="font-medium text-zinc-100">{l.lane}</span>
                  <span className="text-xs text-zinc-300">{l.state}</span>
                </div>
                {l.versionBadge && <span className="text-xs text-zinc-500">{l.versionBadge}</span>}
                <p className="text-xs text-zinc-500">{l.whenToCheck}</p>
              </li>
            ))}
          </ul>
        </section>

        <section className="rounded-lg border border-zinc-800 p-4">
          <h2 className="text-sm font-semibold text-zinc-100">Open positions</h2>
          <p className="mt-3 font-mono text-3xl text-zinc-50">{s.openPositions}</p>
        </section>

        <section className="rounded-lg border border-zinc-800 p-4 md:col-span-2">
          <h2 className="text-sm font-semibold text-zinc-100">Readiness</h2>
          {s.readiness === null ? (
            <p className="mt-3 text-sm text-zinc-500">No strategy evidence yet.</p>
          ) : (
            <>
              <div className="mt-3 h-2 w-full overflow-hidden rounded bg-zinc-800" aria-label={`${completed} of ${READINESS_TARGET} completed trades`}>
                <div className="h-full bg-sky-500" style={{ width: `${Math.min(100, ((completed ?? 0) / READINESS_TARGET) * 100)}%` }} />
              </div>
              <p className="mt-1 text-xs text-zinc-400">{completed} of {READINESS_TARGET} completed trades</p>
              <ul className="mt-3 grid gap-2 text-sm sm:grid-cols-2">
                {s.readiness.metrics.map((m) => (
                  <li key={m.name} className="flex justify-between gap-2">
                    <span className="text-zinc-300">{m.name} <span className="text-xs text-zinc-500">{m.required}</span></span>
                    <span className="font-mono text-zinc-200">
                      {m.actual === null ? "unknown" : m.actual} · {m.pass === null ? "—" : m.pass ? "pass" : "fail"}
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </section>

        <PositionalSwingCard snapshot={positional} tradingDay={istToday(now)} />

        <section className="rounded-lg border border-zinc-800 p-4">
          <h2 className="text-sm font-semibold text-zinc-100">Alerts</h2>
          <p className="mt-3 text-sm text-zinc-400">Alerts: not instrumented</p>
        </section>
      </div>

      <p className="text-xs text-zinc-500">{PROVISIONAL_PRIME_NOTE}</p>
    </div>
  );
}
