"use client";

// Market Screener (NSE Universe) on /long-term: the Univest-style chips run across the whole long-term universe,
// not only the Demat holdings. Every row is research output, badged accordingly.
import { useEffect, useState } from "react";
import { SCREENER_BADGE, SCREENER_PRESETS, type PresetId } from "@/lib/services/screenerPresets";
import { SCREENER_UNIVERSE_LABEL } from "@/lib/services/marketScreener";
import { QVM_BADGE_LABEL, type QvmBadge } from "@/lib/services/qvmScore";

export interface ScreenerSwing {
  horizonLabel: string;
  entryLow: number;
  entryHigh: number;
  stop: number;
  target: number;
  grossReturnPct: number;
  netReturnPct: number;
}

export interface ScreenerApiRow {
  symbol: string;
  ltp: number | null;
  score: number | null;
  badge: QvmBadge;
  rationale: string;
  swing: ScreenerSwing | null;
  presets: Record<string, boolean>;
  digestWorthy: boolean;
}

export interface ScreenerApiResponse {
  label: string;
  badge: string;
  universe: number;
  scanned: number;
  requested: number;
  tradingDay: string;
  counts: Record<QvmBadge, number>;
  rows: ScreenerApiRow[];
  error: string | null;
}

const BADGE_STYLE: Record<QvmBadge, string> = {
  BUY: "bg-emerald-500/15 text-emerald-300 border-emerald-500/30",
  HOLD: "bg-amber-500/15 text-amber-300 border-amber-500/30",
  AVOID: "bg-rose-500/15 text-rose-300 border-rose-500/30",
};

export function rowsForChip(rows: readonly ScreenerApiRow[], id: PresetId): ScreenerApiRow[] {
  return id === "ALL" ? [...rows] : rows.filter((r) => r.presets[id] === true);
}

const money = (n: number) => `₹${n.toFixed(2)}`;

export function MarketScreenerView({ data }: { data: ScreenerApiResponse }) {
  const [chip, setChip] = useState<PresetId>("ALL");
  const shown = rowsForChip(data.rows, chip);
  return (
    <section aria-label={SCREENER_UNIVERSE_LABEL} className="rounded-lg border border-slate-700 bg-slate-900/60 p-4">
      <header className="mb-3">
        <h2 className="text-lg font-semibold text-slate-100">{data.label || SCREENER_UNIVERSE_LABEL}</h2>
        <p className="mt-1 text-xs font-semibold uppercase tracking-wide text-amber-400">{data.badge || SCREENER_BADGE}</p>
        <p className="mt-1 text-xs text-slate-400">
          Screened {data.scanned} of {data.universe} universe names · {data.tradingDay} · 🟢 {data.counts.BUY} · 🟡 {data.counts.HOLD} · 🔴 {data.counts.AVOID}
        </p>
        <p className="mt-1 text-xs text-slate-500">
          Research only. The In-Sample test of this momentum ranking did not beat NIFTY 50 per unit of drawdown, so no
          row here is a validated signal. Place any order yourself in Upstox.
        </p>
      </header>

      {data.error ? <p className="mb-3 text-sm text-rose-300">{data.error}</p> : null}

      <div className="mb-3 flex flex-wrap gap-2">
        {SCREENER_PRESETS.map((p) => (
          <button
            key={p.id}
            type="button"
            aria-pressed={chip === p.id}
            onClick={() => setChip(p.id as PresetId)}
            className={`rounded-full border px-3 py-1 text-xs ${
              chip === p.id ? "border-sky-400 bg-sky-500/20 text-sky-200" : "border-slate-600 text-slate-300"
            }`}
          >
            {p.label}
          </button>
        ))}
      </div>

      {shown.length === 0 ? (
        <p className="text-sm text-slate-400">No stock in the scanned slice matches this chip.</p>
      ) : (
        <ul className="space-y-2">
          {shown.map((r) => (
            <li key={r.symbol} className="rounded border border-slate-700 bg-slate-950/40 p-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold text-slate-100">{r.symbol}</span>
                {r.ltp !== null ? <span className="text-sm text-slate-300">{money(r.ltp)}</span> : null}
                <span className={`rounded border px-2 py-0.5 text-xs font-semibold ${BADGE_STYLE[r.badge]}`}>
                  {QVM_BADGE_LABEL[r.badge]}
                </span>
                <span className="text-xs text-slate-400">QVM {r.score ?? "n/a"}/100</span>
              </div>
              {r.swing ? (
                <div className="mt-2 text-xs text-slate-300">
                  <p className="font-semibold text-sky-300">{r.swing.horizonLabel}</p>
                  <p>
                    Entry {money(r.swing.entryLow)}–{money(r.swing.entryHigh)} · SL {money(r.swing.stop)} (2.5× ATR) ·
                    15–30d target {money(r.swing.target)}
                  </p>
                  <p>
                    Net after 2026 delivery charges: {r.swing.netReturnPct >= 0 ? "+" : ""}
                    {r.swing.netReturnPct.toFixed(2)}%
                  </p>
                </div>
              ) : null}
              <p className="mt-2 text-xs text-slate-400">{r.rationale}</p>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function MarketScreenerPanel() {
  const [data, setData] = useState<ScreenerApiResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    fetch("/api/long-term/screener", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: ScreenerApiResponse) => { if (live) setData(d); })
      .catch((e: Error) => { if (live) setError(e.message); });
    return () => { live = false; };
  }, []);

  if (error) return <p className="text-sm text-rose-300">Market Screener could not load: {error}</p>;
  if (!data) return <p className="text-sm text-slate-400">Loading the NSE universe screen…</p>;
  return <MarketScreenerView data={data} />;
}
