"use client";

import { useEffect, useState } from "react";
import { diagnosticsTone, unknownDepthHealth, type DepthHealth, type DiagnosticsTone } from "@/lib/overview/depthHealthCore";
import { fmtIst } from "@/lib/time";

export const DIAGNOSTICS_LEGEND = "Tomorrow's E2E check: this card must show source=websocket and deltaMs < 5000";
export const DIAGNOSTICS_POLL_MS = 5_000;

const TONE_CLASS: Record<DiagnosticsTone, string> = {
  green: "border-emerald-500/50 bg-emerald-500/10 text-emerald-200",
  amber: "border-amber-500/50 bg-amber-500/10 text-amber-200",
  red: "border-red-500/50 bg-red-500/10 text-red-200",
};

const SOURCE_LABEL: Record<DepthHealth["source"], string> = {
  websocket: "websocket",
  none: "none",
  unknown: "unknown",
};

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="text-[11px] uppercase tracking-wide text-zinc-500">{label}</div>
      <div className="font-mono text-sm text-zinc-100">{value}</div>
    </div>
  );
}

// Takes the server's first reading, then re-reads /api/overview/summary on an interval.
// A failed poll shows unknown (red), never the last good reading.
export function LiveDiagnosticsCard({ initial }: { initial: DepthHealth }) {
  const [health, setHealth] = useState<DepthHealth>(initial);

  useEffect(() => {
    let alive = true;
    const poll = async () => {
      try {
        const res = await fetch("/api/overview/summary", { cache: "no-store" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = (await res.json()) as { depthHealth?: DepthHealth };
        if (alive && body.depthHealth) setHealth(body.depthHealth);
        else if (alive) setHealth(unknownDepthHealth(Date.now()));
      } catch {
        if (alive) setHealth(unknownDepthHealth(Date.now()));
      }
    };
    const id = setInterval(poll, DIAGNOSTICS_POLL_MS);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, []);

  const tone = diagnosticsTone(health);
  const fmt = (n: number | null, suffix = "") => (n === null ? "—" : `${n.toLocaleString("en-IN")}${suffix}`);

  return (
    <section
      data-testid="live-diagnostics"
      data-tone={tone}
      data-source={health.source}
      className={`space-y-3 rounded border px-4 py-3 ${TONE_CLASS[tone]}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-zinc-100">Live Diagnostics</h2>
        <span className="rounded border border-current px-2 py-0.5 font-mono text-xs">source={SOURCE_LABEL[health.source]}</span>
      </div>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat label="Quotes" value={fmt(health.quoteCount)} />
        <Stat label="Latest feed frame (IST)" value={health.latestFeedTs === null ? "—" : fmtIst(new Date(health.latestFeedTs))} />
        <Stat label="deltaMs" value={fmt(health.deltaMs, " ms")} />
        <Stat label="Stale (>30s)" value={fmt(health.staleCount)} />
      </div>
      <p className="text-xs text-zinc-400">
        {health.serverClockMs === null ? "Reading unavailable." : `Server clock ${fmtIst(new Date(health.serverClockMs))} IST · polls every ${DIAGNOSTICS_POLL_MS / 1000}s`}
      </p>
      <p className="text-xs font-medium text-zinc-200">{DIAGNOSTICS_LEGEND}</p>
    </section>
  );
}
