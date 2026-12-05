import { CircleCheck, Clock, TriangleAlert } from "lucide-react";
import type { Snapshot } from "@/lib/types";
import { dataLabel } from "@/lib/dataStatus";
import { FALLBACK_LABELS } from "@/lib/fallback";
import { fmtIst } from "@/lib/time";
import { sourceProviderLabel } from "@/lib/provenanceDisplay";
import { AutoRefreshControl } from "./AutoRefreshControl";

// Explains only a data state that is not fully live. A live strip needs no note, and the clock already sits in the top bar.
const NOTE = {
  "LIVE DATA": "",
  "END OF DAY": "Market closed. Prices are end-of-day snapshots.",
  "PARTIAL LIVE DATA": "Some inputs are not fully live (see the per-source labels). The model will not trade on mixed data.",
  "MOCK DATA": "Simulated prices and indicators for development, not live market data.",
  "MOCK FALLBACK": "Upstox data unavailable, showing simulated data, not live market data.",
} as const;

export function DataStatus({ snaps, refreshedAt, isWarming = false }: { snaps: Snapshot[]; refreshedAt: string; isWarming?: boolean }) {
  const label = dataLabel(snaps);
  const reason = snaps.find((s) => s.fallbackReason)?.fallbackReason;
  const live = label === "LIVE DATA";
  const eod = label === "END OF DAY";
  // G3: every subsystem of every snapshot counts. Mixed providers show MIXED; nothing is defaulted to UPSTOX.
  const provider = sourceProviderLabel(snaps.flatMap((s) => Object.values(s.sources).map((x) => x.provider)));
  const Icon = live ? CircleCheck : eod ? Clock : TriangleAlert;
  const note = NOTE[label as keyof typeof NOTE];

  return (
    <div
      className={`flex flex-wrap items-center gap-x-3 gap-y-1 rounded border px-3 py-2 text-sm ${
        live
          ? "border-zinc-700 bg-zinc-900 text-zinc-300"
          : eod
            ? "border-sky-700/50 bg-sky-950/30 text-sky-300"
            : "border-amber-500/40 bg-amber-500/10 text-amber-300"
      }`}
    >
      <Icon size={16} aria-hidden />
      <strong className="font-semibold">{label}</strong>
      {reason && <span>Reason: {FALLBACK_LABELS[reason]}.</span>}
      {note && <span>{note}</span>}
      <details className="ml-auto font-mono text-xs">
        <summary className="cursor-pointer text-zinc-400 hover:text-zinc-200">Source and refresh</summary>
        <p className="mt-1 text-zinc-400">Source: {provider} · Last refresh {fmtIst(refreshedAt)} IST</p>
      </details>
      <AutoRefreshControl isWarming={isWarming} />
    </div>
  );
}
