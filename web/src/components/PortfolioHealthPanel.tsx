"use client";

import { useEffect, useState } from "react";
import type { HealthRating } from "@/lib/services/portfolioHealth";
import type { PresetId } from "@/lib/services/screenerPresets";

export interface PortfolioRow {
  symbol: string;
  quantity: number;
  avgPrice: number | null;
  ltp: number | null;
  ema200: number | null;
  rating: HealthRating | null;
  reasons: string[];
  presets: Partial<Record<PresetId, boolean>> | null;
}

export interface PortfolioData {
  source: "UPSTOX" | "CSV" | "UNAVAILABLE";
  error: string | null;
  truncated: boolean;
  badge: string;
  presets: ReadonlyArray<{ id: PresetId; label: string }>;
  rows: PortfolioRow[];
}

const RATING_TONE: Record<HealthRating, string> = {
  HOLD: "border-emerald-600/60 bg-emerald-500/15 text-emerald-200",
  WATCH: "border-amber-600/60 bg-amber-500/15 text-amber-200",
  TRIM: "border-red-600/60 bg-red-500/15 text-red-200",
};
const RATING_LABEL: Record<HealthRating, string> = { HOLD: "🟢 HOLD / ACCUMULATE", WATCH: "🟡 WATCH / REVIEW", TRIM: "🔴 TRIM / EXIT" };

// Rows shown for the chosen preset. ALL shows every row; a preset shows only rows it matched (missing data never matches).
export function rowsForPreset(rows: readonly PortfolioRow[], preset: PresetId): PortfolioRow[] {
  if (preset === "ALL") return [...rows];
  return rows.filter((r) => r.presets?.[preset] === true);
}

export function PortfolioHealthView({
  data, activePreset = "ALL", onPreset,
}: { data: PortfolioData; activePreset?: PresetId; onPreset?: (id: PresetId) => void }) {
  const shown = rowsForPreset(data.rows, activePreset);
  return (
    <section className="rounded-lg border border-zinc-800 p-4">
      <header className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-base font-semibold text-zinc-50">My Portfolio Health</h2>
        <span className="text-xs font-semibold tracking-wide text-amber-300">{data.badge}</span>
      </header>
      <p className="mt-1 text-xs text-zinc-400">
        Source: {data.source === "UPSTOX" ? "Upstox long-term holdings" : data.source === "CSV" ? "local holdings CSV (.data/stock-holdings.csv)" : "unavailable"}
        {data.error ? ` · ${data.error}` : ""}
        {data.truncated ? ` · showing the first ${data.rows.length} holdings` : ""}
      </p>

      <div role="group" aria-label="Screener presets" className="mt-3 flex flex-wrap gap-2">
        {data.presets.map((p) => (
          <button
            key={p.id}
            type="button"
            aria-pressed={activePreset === p.id}
            onClick={() => onPreset?.(p.id)}
            className={`rounded-full border px-3 py-1 text-xs ${activePreset === p.id ? "border-sky-500 bg-sky-500/15 text-sky-200" : "border-zinc-700 text-zinc-300"}`}
          >
            {p.label}
          </button>
        ))}
      </div>

      {data.rows.length === 0 ? (
        <p className="mt-4 text-sm text-zinc-400">No holdings to rate.</p>
      ) : shown.length === 0 ? (
        <p className="mt-4 text-sm text-zinc-400">No held stock matches this preset.</p>
      ) : (
        <ul className="mt-4 divide-y divide-zinc-800">
          {shown.map((r) => (
            <li key={r.symbol} className="flex flex-wrap items-start justify-between gap-2 py-2 text-sm">
              <div>
                <span className="font-medium text-zinc-100">{r.symbol}</span>
                <span className="ml-2 font-mono text-xs text-zinc-400">qty {r.quantity}{r.ltp !== null ? ` · LTP ₹${r.ltp.toFixed(2)}` : ""}{r.ema200 !== null ? ` · EMA200 ₹${r.ema200.toFixed(2)}` : ""}</span>
                <p className="mt-1 text-xs text-zinc-400">{r.reasons.join(" · ")}</p>
              </div>
              {r.rating ? (
                <span className={`rounded border px-2 py-0.5 text-xs font-semibold ${RATING_TONE[r.rating]}`}>{RATING_LABEL[r.rating]}</span>
              ) : (
                <span className="rounded border border-zinc-700 px-2 py-0.5 text-xs text-zinc-300">NO RATING</span>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

// Loads the health data once on mount. Holds the chip choice locally; nothing here sends an order.
export function PortfolioHealthPanel() {
  const [data, setData] = useState<PortfolioData | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [preset, setPreset] = useState<PresetId>("ALL");
  useEffect(() => {
    let live = true;
    fetch("/api/long-term/portfolio", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((j: PortfolioData) => { if (live) setData(j); })
      .catch((e: unknown) => { if (live) setFailed(e instanceof Error ? e.message : String(e)); });
    return () => { live = false; };
  }, []);
  if (failed) return <p className="text-sm text-red-300">My Portfolio Health could not load: {failed}</p>;
  if (!data) return <p className="text-sm text-zinc-400">Loading My Portfolio Health…</p>;
  return <PortfolioHealthView data={data} activePreset={preset} onPreset={setPreset} />;
}
