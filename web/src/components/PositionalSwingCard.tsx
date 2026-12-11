// Positional Swing (15-30 Days) on /overview. Its own lane, named Positional-Momentum-V1, deliberately kept apart
// from the retired Swing-V1 3-5 day lane so the two records are never mixed.
//
// Reads the snapshot the 15:40 digest writes. The home page never runs a universe scan of its own.
import {
  LANE_STATUS_BADGE, POSITIONAL_LANE_NAME, POSITIONAL_LANE_SHORT, REGIME_LABEL, RETIRED_SWING_LANE,
  type PositionalSnapshot,
} from "@/lib/services/positionalSwingLane";

const money = (n: number) => `₹${n.toFixed(2)}`;

const REGIME_TONE: Record<PositionalSnapshot["regime"], string> = {
  ACTIVE: "text-emerald-300",
  CASH_PROTECTION: "text-amber-300",
  UNKNOWN: "text-zinc-400",
};

export function PositionalSwingCard({ snapshot, tradingDay }: { snapshot: PositionalSnapshot | null; tradingDay: string }) {
  return (
    <section aria-label={POSITIONAL_LANE_SHORT} className="rounded-lg border border-zinc-800 p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-sm font-semibold text-zinc-100">{POSITIONAL_LANE_SHORT}</h2>
        <span className="text-xs font-semibold text-zinc-300">
          {LANE_STATUS_BADGE[snapshot?.status ?? "VALIDATING"]}
        </span>
      </div>
      <p className="mt-1 text-xs text-zinc-500">{POSITIONAL_LANE_NAME}</p>

      {snapshot === null ? (
        <p className="mt-3 text-sm text-zinc-400">
          No screen yet. The lane is filled by the 15:40 IST post-market scan; nothing is shown before the first one runs.
        </p>
      ) : (
        <>
          <p className={`mt-3 text-sm ${REGIME_TONE[snapshot.regime]}`}>{REGIME_LABEL[snapshot.regime]}</p>
          <p className="mt-1 text-xs text-zinc-500">
            Screened {snapshot.scanned} of {snapshot.universe} names
            {snapshot.tradingDay === tradingDay ? " today" : ` on ${snapshot.tradingDay}`}
          </p>

          {snapshot.picks.length === 0 ? (
            <p className="mt-3 text-sm text-zinc-400">
              {snapshot.regime === "ACTIVE"
                ? "No stock cleared QVM 75 with a 15–30 day setup in the last scan."
                : "Lane opens nothing while the regime is not active."}
            </p>
          ) : (
            <ul className="mt-3 space-y-2 text-sm">
              {snapshot.picks.map((p) => (
                <li key={p.symbol} className="rounded border border-zinc-800 bg-zinc-950/40 p-2">
                  <div className="flex flex-wrap items-baseline gap-2">
                    <span className="font-semibold text-zinc-100">{p.symbol}</span>
                    <span className="text-xs text-zinc-400">QVM {p.score}/100</span>
                    <span className="text-xs font-semibold text-sky-300">Horizon: 15–30 Calendar Days</span>
                  </div>
                  <p className="mt-1 text-xs text-zinc-300">
                    Entry {money(p.entryLow)}–{money(p.entryHigh)} · 2.5× ATR SL {money(p.stop)} · 15–30d target {money(p.target)}
                  </p>
                  <p className="text-xs text-zinc-400">
                    Net after 2026 delivery tax: {p.netReturnPct >= 0 ? "+" : ""}{p.netReturnPct.toFixed(2)}%
                  </p>
                </li>
              ))}
            </ul>
          )}
        </>
      )}

      <p className="mt-3 text-xs text-zinc-500">
        <a href="/long-term" className="text-sky-400 underline">Open the full NSE universe screen on /long-term</a>
      </p>
      {(snapshot?.status ?? "VALIDATING") === "VALIDATING" ? (
        <p className="mt-2 text-xs text-zinc-500">
          Paper only. The In-Sample test returned 19.9% CAGR against NIFTY 50&apos;s 10.5%, but with a 34% drawdown
          against the index&apos;s 16.5%, so it loses per unit of risk. No out-of-sample read has been taken.
        </p>
      ) : null}
      <p className="mt-1 text-xs text-zinc-600">{RETIRED_SWING_LANE}: retired, not shown here.</p>
    </section>
  );
}
