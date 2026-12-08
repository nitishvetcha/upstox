"use client";

import { useEffect, useMemo, useState } from "react";
import { LabPriceChart } from "@/components/lab/LabPriceChart";
import type { SavedPick } from "@/lib/savedPicks";
import { chartModeFor, chartUrlFor, pickLevels, pickMarkers, type SavedChartMode } from "@/lib/savedPickChart";
import { DAILY_MOMENTUM, INTRADAY_MOMENTUM } from "@/lib/lab/chartSeries";
import type { Candle } from "@/lib/types";

type Load = { status: "loading" | "ready" | "unavailable" | "error"; bars: Candle[]; reason: string | null };

// Mounted only while the card's chart is open, so it fetches once per open.
export function SavedPickChart({ pick }: { pick: Pick<SavedPick, "instrument" | "instrumentType" | "instrumentKey" | "note" | "savedAt" | "entryDate" | "direction" | "entry" | "stopLoss" | "targets"> }) {
  const mode: SavedChartMode = chartModeFor(pick);
  const [load, setLoad] = useState<Load>({ status: "loading", bars: [], reason: null });

  useEffect(() => {
    const url = chartUrlFor(pick, mode);
    if (url === null) return;
    let alive = true;
    fetch(url, { cache: "no-store" })
      .then(async (res) => {
        const body = await res.json().catch(() => null);
        if (!alive) return;
        if (!res.ok) return setLoad({ status: "error", bars: [], reason: body?.error ?? `HTTP ${res.status}` });
        if (body?.available !== true) return setLoad({ status: "unavailable", bars: [], reason: body?.reason ?? null });
        const raw = mode === "OPTION" ? body.option : mode === "INTRADAY" ? body.underlying : body.bars;
        setLoad({ status: "ready", bars: (raw as Candle[] | undefined) ?? [], reason: null });
      })
      .catch(() => {
        if (alive) setLoad({ status: "error", bars: [], reason: "NETWORK" });
      });
    return () => {
      alive = false;
    };
  }, [mode, pick.instrument, pick.instrumentKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const levels = useMemo(() => pickLevels(pick), [pick.entry, pick.stopLoss, pick.targets]); // eslint-disable-line react-hooks/exhaustive-deps
  const markers = useMemo(() => pickMarkers(pick, mode), [pick.savedAt, pick.entryDate, pick.direction, mode]); // eslint-disable-line react-hooks/exhaustive-deps

  if (mode === "NONE") {
    return <p className="text-xs text-zinc-500">No chart for this pick: it was saved before its contract key was stored, or it is an MCX pick, which has no feed here.</p>;
  }
  if (load.status === "loading") return <p className="text-xs text-zinc-500">Loading {mode === "DAILY" ? "daily" : "5-minute"} bars…</p>;
  if (load.status === "error") return <p role="status" className="text-xs text-amber-300/90">Chart could not load ({load.reason ?? "error"}).</p>;
  if (load.status === "unavailable") return <p role="status" className="text-xs text-zinc-500">Live bars are not available right now.</p>;
  return (
    <LabPriceChart
      bars={load.bars}
      levels={levels}
      markers={markers}
      height={320}
      config={mode === "DAILY" ? DAILY_MOMENTUM : INTRADAY_MOMENTUM}
      timeLabel={mode === "DAILY" ? "day" : "time"}
    />
  );
}
