// Positional Swing (30 Days) on /overview. Its own lane, named Positional-Momentum-V1, deliberately kept apart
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
                ? "No stock cleared QVM 75 with a 30-day setup in the last scan."
                : "Lane opens nothing while the regime is not active."}
            </p>
          ) : (
            <ul className="mt-3 space-y-2 text-sm">
              {snapshot.picks.map((p) => (
                <li key={p.symbol} className="rounded border border-zinc-800 bg-zinc-950/40 p-2">
                  <div className="flex flex-wrap items-baseline gap-2">
                    <span className="font-semibold text-zinc-100">{p.symbol}</span>
                    <span className="text-xs text-zinc-400">QVM {p.score}/100</span>
                    <span className="text-xs font-semibold text-sky-300">Horizon: 30 Calendar Days (20 Sessions)</span>
                  </div>
                  <p className="mt-1 text-xs text-zinc-300">
                    Entry {money(p.entryLow)}–{money(p.entryHigh)}
                  </p>
                  <p className="text-xs text-amber-300">{p.exitRule}</p>
                  <p className="text-xs text-zinc-500">
                    No price stop and no price target: In-Sample, a 2.5× ATR trail cut Net PF from 1.59 to 0.99.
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
          Closed, ₹0 real capital. In-Sample 2022–2024 this rule returned 19.7% CAGR for a 20.3% drawdown, but the
          single-shot 2025–2026 out-of-sample read is spent and the edge did not hold: 70 trades, net PF 1.10,
          1.54% CAGR against NIFTY 50&apos;s own 1.83%, with charges taking 42% of gross profit. Validation is
          finished, not pending — these picks are research only and are not a validated signal.
        </p>
      ) : null}
      <p className="mt-1 text-xs text-zinc-600">{RETIRED_SWING_LANE}: retired, not shown here.</p>
    </section>
  );
}
