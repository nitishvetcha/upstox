"use client";

import { useMemo, useState } from "react";
import { LabPriceChart } from "./LabPriceChart";
import type { Candle } from "@/lib/types";
import {
  chartMarkers, optionLevelLines, underlyingLevelLines, visibleBars,
  type OptionLevels, type UnderlyingLevels,
} from "@/lib/lab/chartSeries";

export interface LabIntradayChartProps {
  index: string; // the underlying: an index id, or a stock's NSE symbol when isStock
  isStock: boolean;
  minutes: 2 | 5;
  optionKey: string | null; // Upstox instrument key of the picked option contract, when the pick is an option
  optionLabel: string; // e.g. "BANKNIFTY 64200 PE"
  side: "LONG" | "SHORT";
  markText: string;
  signalTime: string;
  exitTime: string | null; // set only once the trade is CLOSED; the chart stops at this bar
  underlyingBars: Candle[]; // the record's stored bars: shown when the live fetch is unavailable
  optionLevels: OptionLevels | null;
  underlyingLevels: UnderlyingLevels;
}

type Fetched = { status: "idle" | "loading" | "ready" | "error"; underlying: Candle[]; option: Candle[]; reason: string | null };
const EMPTY: Fetched = { status: "idle", underlying: [], option: [], reason: null };

// Expandable intraday chart. It fetches live bars on the first open only, so closed cards cost nothing.
export function LabIntradayChart(p: LabIntradayChartProps) {
  const [opened, setOpened] = useState(false);
  const [data, setData] = useState<Fetched>(EMPTY);
  const [view, setView] = useState<"option" | "underlying">(p.optionKey ? "option" : "underlying");

  const load = async () => {
    setData((d) => ({ ...d, status: "loading" }));
    const qs = new URLSearchParams({ minutes: String(p.minutes) });
    if (p.isStock) qs.set("symbol", p.index);
    else qs.set("index", p.index);
    if (p.optionKey) qs.set("option", p.optionKey);
    try {
      const res = await fetch(`/api/intraday-chart?${qs}`, { cache: "no-store" });
      const body = await res.json();
      if (!res.ok || body.available !== true) {
        setData({ status: "error", underlying: [], option: [], reason: body.reason ?? body.error ?? `HTTP ${res.status}` });
        return;
      }
      setData({ status: "ready", underlying: body.underlying ?? [], option: body.option ?? [], reason: null });
    } catch {
      setData({ status: "error", underlying: [], option: [], reason: "NETWORK" });
    }
  };

  const showOption = view === "option" && p.optionKey !== null;
  // Live bars when fetched; otherwise the stored underlying bars. Option bars exist only from the live fetch.
  const rawBars = showOption ? data.option : data.status === "ready" ? data.underlying : p.underlyingBars;
  const bars = useMemo(() => visibleBars(rawBars, p.exitTime, p.minutes), [rawBars, p.exitTime, p.minutes]);
  const levels = useMemo(
    () => (showOption ? (p.optionLevels ? optionLevelLines(p.optionLevels) : []) : underlyingLevelLines(p.underlyingLevels)),
    [showOption, p.optionLevels, p.underlyingLevels],
  );
  const markers = useMemo(
    () => chartMarkers({ side: p.side, signalTime: p.signalTime, exitTime: p.exitTime, barMinutes: p.minutes, text: p.markText }),
    [p.side, p.signalTime, p.exitTime, p.minutes, p.markText],
  );

  return (
    <details
      className="mt-3 rounded-xl border border-zinc-800 bg-zinc-950/50 p-3"
      onToggle={(e) => {
        if (e.currentTarget.open && !opened) {
          setOpened(true);
          void load();
        }
      }}
    >
      <summary className="cursor-pointer text-xs font-semibold text-zinc-300">▼ Intraday chart</summary>
      {opened && (
        <div className="mt-3 space-y-2">
          {p.optionKey && (
            <div role="group" aria-label="Chart instrument" className="inline-flex rounded-full border border-zinc-700 p-0.5 text-xs">
              <button type="button" aria-pressed={showOption} onClick={() => setView("option")}
                className={`rounded-full px-3 py-1 ${showOption ? "bg-sky-500/20 text-sky-200" : "text-zinc-400"}`}>
                Option Chart ({p.optionLabel})
              </button>
              <button type="button" aria-pressed={!showOption} onClick={() => setView("underlying")}
                className={`rounded-full px-3 py-1 ${!showOption ? "bg-sky-500/20 text-sky-200" : "text-zinc-400"}`}>
                Underlying ({p.index})
              </button>
            </div>
          )}
          {data.status === "loading" && <p className="text-xs text-zinc-500">Loading live bars…</p>}
          {data.status === "error" && (
            // Unavailable states are the normal case without live credentials: say what is shown, not an error.
            <p role="status" className="text-xs text-zinc-500">
              {data.reason === "UPSTREAM_ERROR" ? "Live bars failed to load. " : ""}
              {showOption ? "Option candles are not available right now." : "Showing stored bars."}
            </p>
          )}
          {showOption && data.status === "ready" && data.option.length === 0 ? (
            <p className="text-xs text-amber-300/90">No option candles for this contract yet.</p>
          ) : (
            <LabPriceChart bars={bars} levels={levels} markers={markers} />
          )}
          <p className="text-xs text-zinc-500">
            {showOption
              ? "Option premium levels in ₹. Bars run from 09:15 IST to the latest completed bar, or to the exit bar once closed."
              : "Index levels on the underlying. Bars run from 09:15 IST to the latest completed bar, or to the exit bar once closed."}
          </p>
        </div>
      )}
    </details>
  );
}
