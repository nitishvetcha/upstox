"use client";

import { useState } from "react";
import { CandleChart } from "@/components/research/CandleChart";
import type { ChartModel } from "@/lib/lab/present";

// Expandable intraday chart. CandleChart mounts on the first open and stays mounted, so closed cards cost nothing.
export function LabIntradayChart({ model, height = 320 }: { model: ChartModel; height?: number }) {
  const [opened, setOpened] = useState(false);
  return (
    <details
      className="mt-3 rounded-xl border border-zinc-800 bg-zinc-950/50 p-3"
      onToggle={(e) => {
        if (e.currentTarget.open) setOpened(true);
      }}
    >
      <summary className="cursor-pointer text-xs font-semibold text-zinc-300">Intraday chart</summary>
      {opened && (
        <div className="mt-3">
          <CandleChart {...model} height={height} />
          <p className="mt-2 text-xs text-zinc-500">Levels are on the underlying index. Option premium levels are on the card above.</p>
        </div>
      )}
    </details>
  );
}
