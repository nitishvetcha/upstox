"use client";

// The single GO / NO-GO answer for the dashboard. The server supplies the checks it owns; the V3 stream state is read
// here from the same live hook the top bar uses, so the stream line cannot disagree with the header.
import { useMarketStream } from "@/hooks/useMarketStream";
import { tradeReadiness, type ReadinessInput } from "@/lib/tradeReadiness";

export interface TradeReadinessBannerProps {
  marketOpen: boolean;
  tokenVerified: boolean;
  dailyLossCapHit: boolean;
  entryBlock: ReadinessInput["entryBlock"];
  lastScanAt: string | null;
  worstQuoteAgeSeconds: number | null;
}

const istClock = (iso: string | null) =>
  iso ? new Date(iso).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour12: false }) + " IST" : "none today";

export function TradeReadinessBanner(props: TradeReadinessBannerProps) {
  const { status, lastTickTime } = useMarketStream();
  const streamStreaming = status === "STREAMING";
  const readiness = tradeReadiness({ ...props, streamStreaming });
  const tone = readiness.go
    ? "border-emerald-600/60 bg-emerald-950/40 text-emerald-200"
    : "border-red-600/60 bg-red-950/40 text-red-200";
  return (
    <section aria-label="Trade readiness" className={`rounded-2xl border px-4 py-3 ${tone}`}>
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-lg font-bold tracking-wide">TRADE READINESS: {readiness.go ? "GO" : "NO-GO"}</span>
        {!readiness.go && readiness.reason && (
          <span className="rounded-full border border-red-500/60 px-2 py-0.5 font-mono text-xs">{readiness.reason}</span>
        )}
      </div>
      <p className="mt-1 text-sm opacity-90">{readiness.detail}</p>
      <div className="mt-2 flex flex-wrap gap-x-6 gap-y-1 font-mono text-xs opacity-90">
        <span>Last scan: {istClock(props.lastScanAt)}</span>
        <span>Worst eligible quote: {props.worstQuoteAgeSeconds === null ? "none" : `${Math.round(props.worstQuoteAgeSeconds)}s`}</span>
        <span>V3 stream: {status}{lastTickTime ? ` (last tick ${istClock(new Date(lastTickTime).toISOString())})` : ""}</span>
      </div>
    </section>
  );
}
