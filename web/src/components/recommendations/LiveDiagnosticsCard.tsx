"use client";

import { useEffect, useState, type ReactNode } from "react";
import {
  indicatorTone,
  unknownDepthHealth,
  type BotDepth,
  type DepthHealth,
  type IndicatorTone,
  type NextDepth,
} from "@/lib/overview/depthHealthCore";
import { fmtIst } from "@/lib/time";

export const DIAGNOSTICS_LEGEND =
  "Tomorrow's E2E: both Next and Bot must be green to ship v1.2. If Bot is grey, Session A's bot writer hasn't deployed - fall back to grep.";
export const DIAGNOSTICS_POLL_MS = 5_000;

const CHIP_CLASS: Record<IndicatorTone, string> = {
  green: "border-emerald-500/60 bg-emerald-500/15 text-emerald-200",
  amber: "border-amber-500/60 bg-amber-500/15 text-amber-200",
  red: "border-red-500/60 bg-red-500/15 text-red-200",
  grey: "border-zinc-500/60 bg-zinc-500/15 text-zinc-300",
};

const fmtNum = (n: number | null, suffix = "") => (n === null ? "—" : `${n.toLocaleString("en-IN")}${suffix}`);
const fmtTime = (ms: number | null) => (ms === null ? "—" : fmtIst(new Date(ms)));

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="text-[11px] uppercase tracking-wide text-zinc-500">{label}</div>
      <div className="font-mono text-sm text-zinc-100">{value}</div>
    </div>
  );
}

function Indicator({ name, tone, source, children }: { name: "next" | "bot"; tone: IndicatorTone; source: string; children: ReactNode }) {
  return (
    <div data-indicator={name} data-tone={tone} data-source={source} className={`space-y-2 rounded border px-3 py-2 ${CHIP_CLASS[tone]}`}>
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-semibold text-zinc-100">{name === "next" ? "Next:" : "Bot:"}</span>
        <span className="rounded border border-current px-2 py-0.5 font-mono text-xs">source={source}</span>
      </div>
      <div className="grid grid-cols-2 gap-3">{children}</div>
    </div>
  );
}

function NextBlock({ next }: { next: NextDepth }) {
  return (
    <Indicator name="next" tone={indicatorTone(next.source, next.deltaMs)} source={next.source}>
      <Stat label="Quotes" value={fmtNum(next.quoteCount)} />
      <Stat label="deltaMs" value={fmtNum(next.deltaMs, " ms")} />
      <Stat label="Latest frame (IST)" value={fmtTime(next.latestFeedTs)} />
      <Stat label="Stale (>30s)" value={fmtNum(next.staleCount)} />
    </Indicator>
  );
}

function BotBlock({ bot }: { bot: BotDepth }) {
  const note =
    bot.source === "missing" ? "No bot depth file. Writer not deployed, or bot not running."
    : bot.source === "stale" ? "Bot file is older than 60 s. Treated as not flowing."
    : bot.source === "unknown" ? "Bot file unreadable or malformed. Fail-closed."
    : null;
  return (
    <Indicator name="bot" tone={indicatorTone(bot.source, bot.deltaMs)} source={bot.source}>
      <Stat label="Quotes" value={fmtNum(bot.quoteCount)} />
      <Stat label="deltaMs" value={fmtNum(bot.deltaMs, " ms")} />
      <Stat label="Latest frame (IST)" value={fmtTime(bot.latestFeedTs)} />
      <Stat label="File age" value={fmtNum(bot.ageMs === null ? null : Math.round(bot.ageMs / 1000), " s")} />
      {note && <p className="col-span-2 text-xs text-zinc-300">{note}</p>}
    </Indicator>
  );
}

// Takes the server's first reading, then re-reads /api/overview/summary on an interval.
// A failed poll shows unknown on both indicators (red), never the last good reading.
export function LiveDiagnosticsCard({ initial }: { initial: DepthHealth }) {
  const [health, setHealth] = useState<DepthHealth>(initial);

  useEffect(() => {
    let alive = true;
    const poll = async () => {
      try {
        const res = await fetch("/api/overview/summary", { cache: "no-store" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = (await res.json()) as { depthHealth?: DepthHealth };
        if (!alive) return;
        setHealth(body.depthHealth ?? unknownDepthHealth(Date.now()));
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

  return (
    <section
      data-testid="live-diagnostics"
      data-next-tone={indicatorTone(health.next.source, health.next.deltaMs)}
      data-bot-tone={indicatorTone(health.bot.source, health.bot.deltaMs)}
      className="space-y-3 rounded border border-zinc-700 bg-zinc-900/40 px-4 py-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-zinc-100">Live Diagnostics</h2>
        <span className="text-xs text-zinc-400">
          {health.serverClockMs === null ? "Reading unavailable." : `Server clock ${fmtIst(new Date(health.serverClockMs))} IST · polls every ${DIAGNOSTICS_POLL_MS / 1000}s`}
        </span>
      </div>
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <NextBlock next={health.next} />
        <BotBlock bot={health.bot} />
      </div>
      <p className="text-xs font-medium text-zinc-200">{DIAGNOSTICS_LEGEND}</p>
    </section>
  );
}
