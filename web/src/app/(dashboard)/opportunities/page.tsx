export const dynamic = "force-dynamic";

// Defect fixed (Phase 29): page was HTTP-fetching itself at localhost:3000 which fails when
// the dev server runs on a different port. Now calls engines directly as a server component.
import { evaluateOptionsOpportunity, validateSpreadIntegrity } from "@/lib/engine/opportunityEngine";
import { scanStocks } from "@/lib/engine/stockOpportunityEngine";
import { POSITIONAL_RETIRED_NOTE } from "@/lib/engine/positionalTrend";
import { getOpportunitiesSWR, computeAlternativeScenario, type OpportunitiesDataPayload } from "@/lib/services/opportunitiesCache";
import { getAccessToken } from "@/lib/services/upstoxAuth";
import { fetchOptionLtps, instrumentKeysOf, withLiveLtp } from "@/lib/services/liveOptionLtp";
import Link from "next/link";
import { listOpportunityRecords } from "@/lib/services/opportunityTrackingStore";
import { listPaperOpportunities, isFixture, scoreBandAccuracy, type ScoreBandStat } from "@/lib/services/paperOpportunityStore";
import { gradeGap, scoreBreakdownRows, type GradeGap, type BreakdownRow } from "@/lib/engine/gradeGap";
import type { ContractOpportunity, OpportunityGrade, OptionsOpportunityResult, RejectedContract } from "@/lib/engine/opportunityEngine";
import type { StockOpportunity, SectorBreadthSummary } from "@/lib/engine/stockOpportunityEngine";
import type { OpportunityRecord, OutcomeState } from "@/lib/services/opportunityTrackingStore";

import { SavePickButton } from "@/components/SavePickButton";
import { AutoRefreshControl } from "@/components/AutoRefreshControl";
import { ManualExecutionMetrics } from "@/components/ManualExecutionMetrics";
import { NotificationControl } from "@/components/NotificationControl";
import { CircuitBreakerBanner } from "@/components/CircuitBreakerBanner";
import { CopyOrderSlipButton } from "@/components/CopyOrderSlipButton";
import {
  cardMoney, maxEntryForNetRr, minutesToSessionCutoff, quoteBadge, sessionCutoffLabel, spreadQuality, MIN_NET_RR,
} from "@/lib/options/manualExecution";
import { OptionPayoffVisualizer } from "@/components/OptionPayoffVisualizer";
import { PositionSizeCalculator } from "@/components/PositionSizeCalculator";
import { summarizeSources } from "@/lib/provenanceDisplay";
import { pickFromStock, pickFromContract } from "@/lib/savedPickMapping";
import { selectBestRecommendation, type RecommendationCandidate } from "@/lib/bestRecommendation";
import { TradingViewQuickBar } from "@/components/ui/TradingViewQuickBar";
import { ResearchOnlyBadge, ResearchShadowSection } from "@/components/home/ResearchShadowSection";
import { VerdictLine } from "@/components/recommendations/CandidateViews";
import { actionVerdict } from "@/lib/recommendations/actionVerdict";
import { gradeCandidate } from "@/lib/recommendations/grade";
import { dailyRiskWithManual } from "@/lib/execution/guardState";
import { openManualOn, readManualTrades, type ManualTrade } from "@/lib/services/manualTradeLog";
import { DoubleExposureBadge } from "@/components/DoubleExposureBadge";
import { getPaperTradingEngine } from "@/lib/services/paperStore";
import { ProfileFilterBar } from "@/components/lab/ProfileFilterBar";
import { LabOpportunitySection } from "@/components/lab/LabOpportunitySection";
import { parseProfileFilter, stockLaneStatusText } from "@/lib/lab/present";
import { lastStockLaneScan } from "@/lib/lab/scanStatus";
import { profileOf } from "@/lib/lab/profiles";
import { labCardMoney } from "@/lib/lab/cardMoney";
import { rationaleLine } from "@/lib/recommendations/rationale";
import { getTradingViewChartUrl } from "@/lib/tradingView";
import { ExternalLink, BarChart3 } from "lucide-react";
import { numText, signedText } from "@/lib/displayNumbers";
import { STALE_QUOTE_MAX_AGE_SECONDS } from "@/lib/tradeReadiness";
import { TradeReadinessBanner } from "@/components/TradeReadinessBanner";
import { bannerServerInputs, dailyLossCapHitNow } from "@/lib/services/readinessInputs";
// ── Decision funnel: real engine counts only. Rejections are reported as one total; the engines do not split them into data-quality, strategy and risk categories. ──

interface StockScanCounts {
  stocksScanned: number;
  stocksAvailable: number;
  stocksRejected: number;
  topOpportunities: unknown[];
  noOpportunityReason?: string | null;
}

function DecisionFunnel({ options, stockScans }: {
  options: OptionsOpportunityResult[];
  stockScans: { label: string; result: StockScanCounts }[];
}) {
  const optionCandidates = options.reduce((n, o) => n + o.topOpportunities.length, 0);
  const stockCandidates = stockScans.reduce((n, s) => n + s.result.topOpportunities.length, 0);
  const noTrade = options.filter((o) => o.topOpportunities.length === 0).length
    + stockScans.filter((s) => s.result.topOpportunities.length === 0).length;
  const evaluated = options.reduce((n, o) => n + o.contractsEvaluated, 0);
  const contractRejected = options.reduce((n, o) => n + o.contractsRejected, 0);
  const stocksScanned = stockScans.reduce((n, s) => n + s.result.stocksScanned, 0);
  const stocksRejected = stockScans.reduce((n, s) => n + s.result.stocksRejected, 0);
  const cell = (label: string, value: number) => (
    <div className="rounded border border-zinc-700 bg-zinc-900 px-3 py-2">
      <div className="text-lg font-semibold text-zinc-100">{numText(value, 0)}</div>
      <div className="text-[11px] text-zinc-400">{label}</div>
    </div>
  );
  return (
    <section aria-label="Decision funnel" className="space-y-2">
      <h2 className="text-sm font-semibold text-zinc-200">Decision Funnel</h2>
      <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
        {cell("Stocks scanned", stocksScanned)}
        {cell("Contracts evaluated", evaluated)}
        {cell("Candidates generated", optionCandidates + stockCandidates)}
        {cell("Rejected (contracts + stocks)", contractRejected + stocksRejected)}
      </div>
      <p className="text-xs text-zinc-500">
        {optionCandidates + stockCandidates} candidates shown (watch-only and rejected grades included) · {noTrade} of {options.length + stockScans.length} engine runs ended in NO TRADE.
      </p>
      <details className="text-xs text-zinc-400">
        <summary className="cursor-pointer text-zinc-500 hover:text-zinc-300">Per-engine breakdown</summary>
        <p className="mt-1 text-zinc-500">
          Rejections are not yet split into data-quality, strategy and risk categories; the rejected totals above are the engines&apos; own counts.
        </p>
        <ul className="mt-1 space-y-0.5">
        {options.map((o, idx) => (
          <li key={`${o.underlying}-${idx}`}>
            {o.underlying}: {o.contractsEvaluated} evaluated, {o.contractsRejected} rejected, {o.topOpportunities.length} candidate{o.topOpportunities.length === 1 ? "" : "s"}
            {o.topOpportunities.length === 0 && o.noOpportunityReason ? ` — NO TRADE: ${o.noOpportunityReason}` : ""}
          </li>
        ))}
        {stockScans.map((s) => (
          <li key={s.label}>
            {s.label}: {s.result.stocksScanned} scanned, {s.result.stocksAvailable} with data, {s.result.stocksRejected} rejected, {s.result.topOpportunities.length} candidate{s.result.topOpportunities.length === 1 ? "" : "s"}
            {s.result.topOpportunities.length === 0 && s.result.noOpportunityReason ? ` — NO TRADE: ${s.result.noOpportunityReason}` : ""}
          </li>
        ))}
        </ul>
      </details>
    </section>
  );
}

// ── Data fetching ─────────────────────────────────────────────────────────────

// Display-only: refresh the option LTPs on every page load so "Live LTP" is never older than the page itself.
async function withFreshLtp(base: OpportunitiesDataPayload): Promise<OpportunitiesDataPayload> {
  const token = await getAccessToken().catch(() => null);
  if (!token) return { ...base, liveLtpError: "Live LTP unavailable: no connected Upstox session" };
  const { quotes, error } = await fetchOptionLtps(token, instrumentKeysOf(base.indexOptions));
  // Stamped after the response, so the quote age counts from when the bid/ask actually arrived.
  const at = new Date().toISOString();
  return { ...base, indexOptions: base.indexOptions.map((r) => withLiveLtp(r, quotes, at)), liveLtpError: error };
}

async function loadData(refreshStamp?: number) {
  try {
    return await withFreshLtp(await getOpportunitiesSWR({ scanStocks, refreshStamp }));
  } catch (e) {
    return { error: (e as Error).message };
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

const r2 = (n: number) => Math.round(n * 100) / 100;
const fmt = (n: number | null | undefined, prefix = "₹") =>
  n == null || !Number.isFinite(n) ? "—" : `${prefix}${n.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
const fmtPct = (n: number | null | undefined) => n == null || !Number.isFinite(n) ? "—" : `${n >= 0 ? "+" : ""}${n.toFixed(2)}%`;
const xText = (n: number | null | undefined) => (typeof n === "number" && Number.isFinite(n) ? `${n.toFixed(2)}x` : "—");
const intText = (n: number | null | undefined) => (typeof n === "number" && Number.isFinite(n) ? n.toLocaleString("en-IN") : "—");
// Clock time in IST for an ISO timestamp; a dash when it is missing or unreadable.
const istTime = (iso: string | null | undefined) => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? `${new Date(t).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour12: false })} IST` : "—";
};
const daysTo = (expiry: string | null, now: Date) =>
  expiry ? Math.ceil((new Date(expiry).getTime() - now.getTime()) / 86_400_000) : null;

// Color a data-quality status string: LIVE=green, bounded/verified=teal, aging/stale=amber, mismatch=red, unavailable/unverified=grey
const dqColor = (v: string) =>
  v === "LIVE" ? "text-emerald-400"
  : v.includes("VERIFIED") || v.includes("BOUNDED") ? "text-teal-400"
  : v.includes("AGING") ? "text-amber-300"
  : v.includes("STALE") ? "text-amber-400"
  : v.includes("MISMATCH") ? "text-red-400"
  : v.includes("UNAVAILABLE") || v.includes("UNVERIFIED") || v.includes("MOCK") ? "text-zinc-500"
  : "text-zinc-300";

const SETUP_TEXT: Record<string, string> = {
  BREAKOUT: "Breakout — new 20d high",
  BREAKDOWN: "Breakdown — below yesterday's low",
  ORB_BREAKOUT: "Opening Range Breakout (15m ORB)",
  ORB_BREAKDOWN: "Opening Range Breakdown (15m ORB)",
  HOD_CONTINUATION: "Holding near today's high",
  LOD_CONTINUATION: "Holding near today's low",
  MOMENTUM_LONG: "Strong upward move",
  MOMENTUM_SHORT: "Strong downward move",
  MOMENTUM: "Uptrend, holding near highs",
  TREND_CONTINUATION_LONG: "Uptrend — pulled back to 20d avg",
  TREND_CONTINUATION_SHORT: "Downtrend continuing",
  WEAK: "Weak setup",
};

// ── Design tokens ─────────────────────────────────────────────────────────────

const tw = {
  card: "rounded-xl border border-zinc-800 bg-zinc-900/70 p-4 text-zinc-200",
  cardLong: "rounded-xl border border-green-800/60 bg-green-950/30 p-4 text-zinc-200",
  cardShort: "rounded-xl border border-red-800/60 bg-red-950/30 p-4 text-zinc-200",
  cardWarn: "rounded-xl border border-amber-700/40 bg-amber-950/20 p-4 text-zinc-200",
  sectionHead: "text-base font-bold tracking-wide text-zinc-100 uppercase",
  subHead: "text-sm font-semibold text-zinc-300",
  label: "text-[11px] text-zinc-500 uppercase tracking-wide",
  mono: "font-mono text-zinc-100 text-xs",
  pill: (color: "green" | "red" | "amber" | "zinc" | "sky" | "purple" | "teal") => ({
    green: "inline-flex items-center rounded-full border border-green-600/60 bg-green-900/40 px-2 py-0.5 text-[11px] font-bold text-green-300",
    red: "inline-flex items-center rounded-full border border-red-600/60 bg-red-900/40 px-2 py-0.5 text-[11px] font-bold text-red-300",
    amber: "inline-flex items-center rounded-full border border-amber-600/40 bg-amber-900/30 px-2 py-0.5 text-[11px] font-bold text-amber-300",
    zinc: "inline-flex items-center rounded-full border border-zinc-600 bg-zinc-800 px-2 py-0.5 text-[11px] font-semibold text-zinc-300",
    sky: "inline-flex items-center rounded-full border border-sky-600/40 bg-sky-900/30 px-2 py-0.5 text-[11px] font-bold text-sky-300",
    purple: "inline-flex items-center rounded-full border border-purple-600/40 bg-purple-900/30 px-2 py-0.5 text-[11px] font-bold text-purple-300",
    teal: "inline-flex items-center rounded-full border border-teal-600/40 bg-teal-900/30 px-2 py-0.5 text-[11px] font-bold text-teal-300",
  }[color]),
};

// ── Shared atoms ──────────────────────────────────────────────────────────────

function SafetyNotice() {
  return (
    <div className="flex gap-3 rounded-xl border border-fuchsia-700/50 bg-fuchsia-900/20 px-4 py-3 text-sm text-fuchsia-100">
      <span aria-hidden className="font-bold text-fuchsia-300">!</span><p><span className="font-semibold">Paper research · manual review only.</span> No automatic broker orders. Engine grades are analytical labels, not trade approvals.</p>
    </div>
  );
}

interface BestDisplay {
  label: string;
  strategy: string;
  horizon: string;
  entry: number;
  stop: number;
  target1: number;
  target2: number;
  grossRr: number;
  netRr: number | null;
  dataAgeSeconds: number | null;
  invalidation: string;
  executablePrice: string;
  // Only a live option quote no older than STALE_QUOTE_MAX_AGE_SECONDS may be called "Best available now".
  liveExecutable: boolean;
}

function BestAvailableNow({ candidates: all }: { candidates: RecommendationCandidate<BestDisplay>[] }) {
  // Stale, unpriced or stock-lane candidates stay on the page but are never picked as the best.
  const candidates = all.filter((c) => c.item.liveExecutable);
  const excluded = all.length - candidates.length;
  const excludedNote = excluded > 0
    ? `${excluded} candidate(s) excluded from this pick: stale over ${STALE_QUOTE_MAX_AGE_SECONDS}s, no live option quote, or stock lane (not index-executable).`
    : null;
  const best = selectBestRecommendation(candidates);
  if (best.status === "NO_TRADE") {
    return (
      <section aria-label="Best available now" className="rounded-2xl border border-amber-700/60 bg-amber-950/30 p-5 sm:p-6">
        <div className="text-xs font-semibold uppercase tracking-widest text-amber-400">Best Available Now</div>
        <div className="mt-2 text-2xl font-bold text-amber-200">NO TRADE</div>
        <p className="mt-2 max-w-2xl text-sm leading-6 text-amber-100/80">{best.reason}</p>
        <p className="mt-3 text-xs text-zinc-400">{best.watchOnlyCount} candidate(s) retained for monitoring only.</p>
        {excludedNote && <p className="mt-1 text-xs text-zinc-500">{excludedNote}</p>}
      </section>
    );
  }
  const { candidate } = best;
  const item = candidate.item;
  const age = item.dataAgeSeconds == null ? "Unavailable" : `${Math.round(item.dataAgeSeconds)}s`;
  return (
    <section aria-label="Best available now" className="rounded-2xl border border-emerald-700/60 bg-emerald-950/25 p-5 shadow-xl shadow-emerald-950/10 sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <div className="text-xs font-semibold uppercase tracking-widest text-emerald-400">Best Available Now · manual review</div>
          <h2 className="mt-2 text-2xl font-bold text-zinc-100">{item.label}</h2>
          <p className="mt-1 text-sm text-zinc-300">{candidate.engine} · {item.strategy} · {item.horizon}</p>
        </div>
        <div className="flex gap-2"><GradeChip grade={candidate.grade} /><span className={tw.pill("teal")}>score {candidate.score}</span></div>
      </div>
      <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-8">
        <Cell label="Live LTP / Exec" value={item.executablePrice} />
        <Cell label="Signal entry" value={fmt(item.entry)} />
        <Cell label="Stop" value={fmt(item.stop)} />
        <Cell label="Target 1" value={fmt(item.target1)} />
        <Cell label="Target 2" value={fmt(item.target2)} />
        <Cell label="Gross R:R" value={xText(item.grossRr)} />
        <Cell label="Net R:R after costs" value={item.netRr == null ? "Unavailable" : xText(item.netRr)} />
        <Cell label="Data age" value={age} tone={item.dataAgeSeconds != null && item.dataAgeSeconds <= 60 ? "text-emerald-300" : "text-amber-300"} />
      </div>
      <p className="mt-4 rounded-lg border border-zinc-800 bg-zinc-950/40 px-3 py-2 text-sm text-zinc-300"><span className="font-semibold text-zinc-100">Invalidation:</span> {item.invalidation}</p>
      {excludedNote && <p className="mt-2 text-xs text-zinc-500">{excludedNote}</p>}
      <details className="mt-3 text-xs text-zinc-500">
        <summary className="cursor-pointer hover:text-zinc-300">How this is chosen</summary>
        <p className="mt-1">Selection is grade-first across active engines. Grade C and REJECT are never promoted. No order is placed.</p>
      </details>
    </section>
  );
}

function EngineGovernanceBanner() {
  const engines = [
    { name: "Index Options", status: "ACTIVE SCREENING", tone: "border-emerald-700/60 bg-emerald-950/30 text-emerald-300", desc: "Tactical Greeks screening with structural invalidation stops & live execution quotes." },
    { name: "Intraday Stocks", status: "PAPER EVALUATION", tone: "border-sky-700/60 bg-sky-950/30 text-sky-300", desc: "1.5% max-risk structural stops, real volume/VWAP validation. Forward paper tracking." },
    { name: "Long-Term Bluechips", status: "FUNDAMENTAL RESEARCH", tone: "border-teal-700/60 bg-teal-950/30 text-teal-300", desc: "Quality balance sheet screener (ROCE > 15%, ROE > 15%, low D/E, moat analysis)." },
    { name: "Strategy 11.4", status: "FROZEN BENCHMARK", tone: "border-zinc-700 bg-zinc-900 text-zinc-400", desc: "SHA-256 byte-for-byte immutable historical baseline; not the unified pick engine." },
    { name: "Swing Stocks", status: "ACTIVE — SWING-V1 MODE B (₹10k)", tone: "border-emerald-700/60 bg-emerald-950/30 text-emerald-300", desc: "Only actionable swing source: Today's Swing Pick (Swing-V1 Mode B, ₹10k / 1 position / 15-day cap). The legacy swing scanner is research-only." },
  ];

  return (
    <details aria-label="Strategy governance" className="rounded-2xl border border-zinc-800 bg-zinc-950/50 p-4">
      <summary className="cursor-pointer text-sm font-semibold text-zinc-200 hover:text-white">
        Engine governance and actionability tiers
        <span className="ml-2 text-xs font-normal text-zinc-500">status of all five engines</span>
      </summary>
      <div className="mt-3 grid gap-2.5 sm:grid-cols-2 lg:grid-cols-5 text-xs">
        {engines.map((e) => (
          <div key={e.name} className="rounded-xl border border-zinc-800/80 bg-zinc-900/40 p-2.5 flex flex-col justify-between">
            <div>
              <div className="flex items-center justify-between gap-1 mb-1">
                <span className="font-semibold text-zinc-200">{e.name}</span>
              </div>
              <span className={`inline-block rounded px-1.5 py-0.5 text-[10px] font-bold border ${e.tone}`}>{e.status}</span>
              <p className="mt-1.5 text-[11px] leading-relaxed text-zinc-400">{e.desc}</p>
            </div>
          </div>
        ))}
      </div>
    </details>
  );
}

function GradeChip({ grade }: { grade: OpportunityGrade | undefined }) {
  if (!grade) return null;
  const cls =
    grade === "A+" || grade === "A" ? tw.pill("green")
    : grade === "B" ? tw.pill("sky")
    : grade === "C" ? tw.pill("amber")
    : tw.pill("zinc");
  return <span className={cls}>{grade === "REJECT" ? "REJECTED" : `grade ${grade}`}</span>;
}

function Cell({ label, value, tone, sub }: { label: string; value: string; tone?: string; sub?: string }) {
  return (
    <div className="rounded bg-zinc-950/50 px-2 py-1.5 text-center">
      <div className={`font-mono text-sm font-semibold ${tone ?? "text-zinc-100"}`}>{value}</div>
      <div className="mt-1 text-xs text-zinc-400">{label}</div>
      {sub && <div className="mt-1 text-xs text-zinc-400">{sub}</div>}
    </div>
  );
}

function Kv({ label, value, mono = true }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="flex items-center justify-between gap-2 rounded bg-zinc-950/40 px-2 py-1">
      <span className="shrink-0 text-[11px] text-zinc-500">{label}</span>
      <span className={`${mono ? "font-mono text-xs text-zinc-200" : "text-xs text-zinc-200"} text-right`} style={{ overflowWrap: "anywhere" }}>{value}</span>
    </div>
  );
}

function KvWrap({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded bg-zinc-950/40 px-2 py-1">
      <div className="text-[11px] text-zinc-500">{label}</div>
      <div className="mt-0.5 font-mono text-[11px] text-zinc-300 leading-snug" style={{ overflowWrap: "anywhere" }}>{value}</div>
    </div>
  );
}

function KvGroup({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="mt-2">
      <div className="mb-1 text-[10px] font-semibold uppercase tracking-widest text-zinc-500">{title}</div>
      <div className="grid grid-cols-2 gap-1 sm:grid-cols-3">{children}</div>
    </div>
  );
}

// ── Section wrapper ───────────────────────────────────────────────────────────

function Section({ id, title, count, tone, children }: {
  id: string; title: string; count?: number; tone?: string; children: React.ReactNode;
}) {
  return (
    <section id={id} className="scroll-mt-4">
      <div className="mb-3 flex items-baseline gap-3">
        <h2 className={`${tw.sectionHead} ${tone ?? "text-zinc-100"}`}>{title}</h2>
        {count != null && <span className="font-mono text-xs text-zinc-500">{count}</span>}
      </div>
      {children}
    </section>
  );
}

function SubSection({ title, tone, children }: { title: string; tone?: string; children: React.ReactNode }) {
  return (
    <div className="mt-4">
      <h3 className={`mb-2 ${tw.subHead} ${tone ?? ""}`}>{title}</h3>
      {children}
    </div>
  );
}

function Empty({ msg, reason }: { msg: string; reason?: string | null }) {
  return (
    <div className="rounded-xl border border-zinc-800 bg-zinc-900/40 px-4 py-3">
      <p className="text-sm text-zinc-500">{msg}</p>
      {reason && <p className="mt-1 text-xs text-zinc-500">{reason}</p>}
    </div>
  );
}

// ── Sector Breadth Matrix Widget ─────────────────────────────────────────────

function SectorMatrixWidget({ matrix }: { matrix?: SectorBreadthSummary[] }) {
  if (!matrix || matrix.length === 0) return null;
  return (
    <div className="mb-3 rounded-lg border border-zinc-800 bg-zinc-950/60 p-3 text-xs">
      <div className="flex items-center justify-between mb-2">
        <span className="text-[11px] font-semibold text-zinc-300 uppercase tracking-wider flex items-center gap-1.5">
          Sector breadth flow matrix
        </span>
        <span className="text-[10px] text-zinc-500 font-mono">Top Liquid Sectors</span>
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-6 gap-1.5">
        {matrix.map((s) => {
          const isBull = s.trend === "BULLISH";
          const isBear = s.trend === "BEARISH";
          const borderTone = isBull
            ? "border-green-800/50 bg-green-950/30 text-green-300"
            : isBear
            ? "border-red-800/50 bg-red-950/30 text-red-300"
            : "border-zinc-800 bg-zinc-900/40 text-zinc-400";
          return (
            <div key={s.sector} className={`rounded border p-1.5 text-center ${borderTone}`}>
              <div className="font-bold text-[11px] text-zinc-200">{s.sector}</div>
              <div className="font-mono text-[11px] font-semibold mt-0.5">
                {signedText(s.avgChangePercent, 1)}%
              </div>
              <div className="text-[9px] text-zinc-500 mt-0.5 font-mono">
                {s.advances}↑ {s.declines}↓ ({s.total})
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ── Stock cards ───────────────────────────────────────────────────────────────

function StockCard({ stock, rank, horizon = "INTRADAY" }: { stock: StockOpportunity; rank?: number; horizon?: "INTRADAY" | "SWING" }) {
  const long = stock.direction === "BULLISH";
  const setup = SETUP_TEXT[stock.setup] ?? stock.setup;
  return (
    <article className={long ? tw.cardLong : tw.cardShort}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <span className="font-bold text-zinc-100 text-base">{rank != null ? `#${rank} ` : ""}{stock.symbol}</span>
          {stock.name && stock.name !== stock.symbol && (
            <span className="ml-2 text-xs text-zinc-400">{stock.name}</span>
          )}
        </div>
        <div className="flex flex-wrap gap-1.5 items-center">
          <span className={tw.pill("zinc")}>{horizon === "INTRADAY" ? "INTRADAY (Exit by 15:15 IST)" : "SWING (Up to 15 Days)"}</span>
          <span className={long ? tw.pill("green") : tw.pill("red")}>{long ? "LONG" : "SHORT"}</span>
          {stock.rvol != null && Number.isFinite(stock.rvol) && (
            <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium border ${
              stock.rvol >= 1.5
                ? "bg-emerald-950/70 border-emerald-700/50 text-emerald-300"
                : stock.rvol < 0.6
                ? "bg-amber-950/40 border-amber-800/40 text-amber-300"
                : "bg-zinc-800/80 border-zinc-700 text-zinc-300"
            }`}>
              RVOL {numText(stock.rvol, 1)}x
            </span>
          )}
          <GradeChip grade={stock.grade} />
          {stock.sectorAlignment === "ALIGNED" && (
            <span className={tw.pill("green")}>SECTOR ALIGNED</span>
          )}
          {stock.sectorAlignment === "OPPOSED" && (
            <span className={tw.pill("amber")}>SECTOR DRAG</span>
          )}
          {stock.freshness !== "LIVE" && <span className={tw.pill("amber")}>{stock.freshness}</span>}
        </div>
      </div>
      <p className="mt-0.5 text-xs text-zinc-500">{setup} · LTP {fmt(stock.ltp)}{stock.changePercent != null ? ` (${fmtPct(stock.changePercent)})` : ""}</p>
      {stock.whyThisPick && (
        <p className="mt-1 rounded-md border border-zinc-800 bg-zinc-900/60 px-2 py-1 text-[11px] text-zinc-300">
          <span className="font-semibold text-zinc-100">Why this pick:</span> {stock.whyThisPick}
        </p>
      )}

      <div className="mt-3 grid grid-cols-3 gap-1.5 sm:grid-cols-6">
        <Cell label="Entry" value={fmt(stock.entry)} sub={`range ${fmt(stock.entryLow)} – ${fmt(stock.entryHigh)}`} />
        <Cell label="Stop loss" value={fmt(stock.stop)} tone="text-red-300" />
        <Cell label="Target 1" value={fmt(stock.target1)} tone="text-green-300" />
        <Cell label="Target 2" value={fmt(stock.target2)} tone="text-green-300" />
        <Cell label="R:R" value={xText(stock.rr)} tone={stock.rr >= 1.5 ? "text-green-300" : "text-zinc-100"} />
        <Cell label="Score" value={Number.isFinite(stock.opportunityScore) ? `${stock.opportunityScore}/100` : "—"} />
      </div>

      <details className="mt-2.5">
        <summary className="cursor-pointer text-xs text-zinc-400 hover:text-zinc-200">More details: data, trade plan and sizing</summary>
        <div className="mt-2 grid grid-cols-2 gap-1 text-xs sm:grid-cols-3">
          {stock.confidence != null && <Kv label="Signal agreement" value={`${stock.confidence}/100`} />}
          {stock.vwap != null && <Kv label="Intraday VWAP" value={`${fmt(stock.vwap)} (${signedText(stock.vwapDistancePct)}%)`} />}
          {stock.atr != null && <Kv label="14D daily ATR" value={fmt(stock.atr)} />}
          {stock.orbHigh != null && stock.orbLow != null && (
            <Kv label="15m opening range" value={`${fmt(stock.orbLow)} – ${fmt(stock.orbHigh)}`} />
          )}
          {stock.sector != null && (
            <Kv
              label="Sector flow"
              value={
                stock.sectorAlignment === "ALIGNED"
                  ? `${stock.sector} (${stock.sectorTrend} ✓)`
                  : stock.sectorAlignment === "OPPOSED"
                  ? `${stock.sector} (${stock.sectorTrend} ⚠)`
                  : stock.sector
              }
            />
          )}
          {stock.relativeStrength != null && <Kv label="vs NIFTY" value={fmtPct(stock.relativeStrength)} />}
          {stock.rangePosition != null && Number.isFinite(stock.rangePosition) && <Kv label="Day range position" value={`${(stock.rangePosition * 100).toFixed(0)}/100`} />}
          {stock.volume != null && Number.isFinite(stock.volume) && <Kv label="Volume" value={`${(stock.volume / 1000).toFixed(0)}K`} />}
          <Kv label="Data freshness" value={stock.freshness} />
          <Kv label="Source" value={stock.source ?? "UNAVAILABLE"} />
          <Kv label="Session date" value={stock.sessionDate ?? "—"} />
          <Kv label="Exchange LTT" value={istTime(stock.exchangeTimestamp)} />
          <Kv label="Data age" value={Number.isFinite(stock.dataAgeSeconds) ? `${stock.dataAgeSeconds}s` : "—"} />
          <Kv label="Fetched at" value={istTime(stock.fetchedAt)} />
        </div>

      {/* Trade Execution & Trailing Stop Plan */}
      <div className="mt-2.5 rounded-lg border border-zinc-800 bg-zinc-950/60 p-2.5 text-xs">
        <div className="font-semibold text-zinc-300 mb-1 flex items-center justify-between">
          <span>Trade Management &amp; Trailing Plan</span>
          <span className="text-[10px] text-zinc-500 font-mono">1.5% Capped Risk · 2-Tier Exit</span>
        </div>
        <div className="space-y-1 text-[11px] text-zinc-400">
          <div className="flex items-center gap-1.5">
            <span className="rounded bg-zinc-800 px-1 py-0.5 font-mono text-[10px] text-amber-400">SL (Capped)</span>
            <span>Structural stop at <strong className="text-zinc-200">{fmt(stock.stop)}</strong> (capped to max 1.5% capital risk, avoids distant session-low stops)</span>
          </div>
          <div className="flex items-center gap-1.5">
            <span className="rounded bg-zinc-800 px-1 py-0.5 font-mono text-[10px] text-emerald-400">T1 (50%)</span>
            <span>Exit 50% at <strong className="text-zinc-200">{fmt(stock.target1)}</strong> and trail Stop to Breakeven (<strong className="text-zinc-200">{fmt(stock.entry)}</strong>)</span>
          </div>
          <div className="flex items-center gap-1.5">
            <span className="rounded bg-zinc-800 px-1 py-0.5 font-mono text-[10px] text-teal-400">T2 (50%)</span>
            <span>Hold runner position to <strong className="text-zinc-200">{fmt(stock.target2)}</strong>, trailing stop below prior bar low</span>
          </div>
        </div>
      </div>

      {/* Position Sizing Calculator */}
      <PositionSizeCalculator
        type="STOCK"
        entry={stock.entry}
        stop={stock.stop}
        target1={stock.target1}
        target2={stock.target2}
        lotSize={1}
        unitPrice={stock.entry}
      />
      </details>

      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        <SavePickButton pick={pickFromStock(stock)} />
        <CopyOrderSlipButton slipText={`ORDER: LIMIT ONLY | BUY ${stock.symbol} | LIMIT PRICE: ₹${numText(stock.entry)} (Entry Range: ₹${numText(stock.entryLow)} - ₹${numText(stock.entryHigh)}) | SL: ₹${numText(stock.stop)} | T1: ₹${numText(stock.target1)} | T2: ₹${numText(stock.target2)} | R:R: ${numText(stock.rr)}x | TIME-EXIT: Close before 3:15 PM IST`} />
        <a
          href={getTradingViewChartUrl(stock.symbol, "15")}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-800/80 px-2.5 py-1.5 text-xs font-semibold text-zinc-300 hover:border-sky-500 hover:text-sky-300 transition-colors"
          title={`Open ${stock.symbol} TradingView Chart`}
        >
          <BarChart3 size={13} className="text-sky-400" />
          <span>TradingView</span>
          <ExternalLink size={11} />
        </a>
      </div>
      <details className="mt-2">
        <summary className="cursor-pointer text-xs text-zinc-400 hover:text-zinc-200">Signals, reasons &amp; invalidation</summary>
        <div className="mt-1 space-y-0.5">
          {stock.reasons.map((r, i) => <p key={i} className="text-xs text-zinc-400">• {r}</p>)}
          <p className="mt-1 text-xs text-amber-300">⛔ Invalidation: {stock.invalidation}</p>
          {stock.gradeReasons?.map((r, i) => <p key={i} className="text-xs text-red-400">⛔ {r}</p>)}
        </div>
      </details>
    </article>
  );
}

// ── Options recommendation card ───────────────────────────────────────────────

function signedRupees(v: number): string {
  return `${v < 0 ? "−" : "+"}₹${Math.abs(Math.round(v)).toLocaleString("en-IN")}`;
}

function OptionRecCard({ contract, snapshotSource, lotSize, rank, daysLeft, scoreBands, risk, openManual }: {
  contract: ContractOpportunity;
  snapshotSource: string;
  lotSize: number | null | undefined;
  rank: number;
  daysLeft: number | null;
  scoreBands: ScoreBandStat[];
  risk: { lockedOut: boolean; headroomRs: number } | null;
  // A real-money position already open on this underlying, from the operator's manual journal.
  openManual?: ManualTrade | null;
}) {
  const isMultiLeg = contract.strategyType === "BEAR_PUT_SPREAD" || contract.strategyType === "BULL_CALL_SPREAD" || Boolean(contract.isMultiLeg) || ((contract.legs?.length ?? 0) > 1);
  const isBullishSpread = contract.strategyType === "BULL_CALL_SPREAD";
  const isBearishSpread = contract.strategyType === "BEAR_PUT_SPREAD";
  const isCall = contract.optionType === "CE";
  const isBullish = isBullishSpread || (!isBearishSpread && isCall);
  const grade = contract.grade as OpportunityGrade;
  const actionable = grade !== "REJECT" && grade !== "C";

  const longLeg = contract.legs?.find((l) => l.side === "BUY");
  const shortLeg = contract.legs?.find((l) => l.side === "SELL");

  const spreadIntegrity = validateSpreadIntegrity(contract);
  if (isMultiLeg && !spreadIntegrity.isValid) {
    return (
      <article className={tw.card}>
        <div className="p-2 text-xs text-red-400">
          ⚠ Data integrity error: Invalid or inconsistent multi-leg spread pricing/legs ({spreadIntegrity.error}). Opportunity #{rank} suppressed from active display.
        </div>
      </article>
    );
  }

  const stratLabel = isMultiLeg
    ? (isBullishSpread ? "BULL CALL SPREAD" : "BEAR PUT SPREAD")
    : (isCall ? "LONG CALL" : "LONG PUT");

  // Strictly fail-closed: NO fallback to contract.entry for multi-leg spreads
  const effectiveCapitalUnit = isMultiLeg ? contract.netDebit! : contract.ltp;
  const displayNetDebit = isMultiLeg ? contract.netDebit! : null;

  // Manual execution (single-leg): the highest entry that still clears 1.5x net after costs, net rupees after costs,
  // quote age and time left to the session square-off. Costs are the engine's post-cost schedule at this lot size.
  const now = new Date();
  const costsPerLot = contract.estimatedValues?.transactionCosts.totalCosts ?? null;
  const maxEntry = !isMultiLeg && lotSize != null && costsPerLot != null
    ? maxEntryForNetRr({ target1: contract.target1, stop: contract.stop, lotSize, costs: costsPerLot })
    : null;
  const liveNow = contract.liveLtp ?? contract.independentQuoteLtp ?? contract.ltp;
  const doNotChase = maxEntry != null && liveNow > maxEntry;
  // One lot size and the card's own entry/stop/T1 for every rupee figure, so the rows reconcile.
  const money = !isMultiLeg && lotSize != null && costsPerLot != null
    ? cardMoney({ entry: contract.entry, stop: contract.stop, target1: contract.target1, strike: contract.strike, optionType: contract.optionType, lotSize, costs: costsPerLot })
    : null;
  const netAtT1 = money?.netAtT1 ?? null;
  const netRiskLot = money != null ? -money.netAtStop : null;
  const quote = quoteBadge(contract, now);
  const cutoffMinutes = minutesToSessionCutoff(now, contract.underlying);
  const spreadTier = spreadQuality(contract.spreadPct);
  const blockedBy = actionable ? null : (contract.gradeReasons?.[0] ?? `grade ${grade}`);
  // Actionable verdict: fill from the live spread and the quote's age, LTP only when it is a live quote (no snapshot fallback).
  const quoteAt = contract.liveLtpAt ?? contract.quoteResponseTime ?? null;
  const quoteAgeMs = quoteAt ? now.getTime() - Date.parse(quoteAt) : null;
  const fill = gradeCandidate({ entry_spread_pct: contract.spreadPct ?? null, entry_quote_age_ms: quoteAgeMs });
  const verdict = actionVerdict({
    lane: isMultiLeg ? "MULTI_LEG" : "EXEC_V1",
    underlying: contract.underlying,
    conviction: contract.grade,
    fill,
    ltp: contract.liveLtp ?? contract.independentQuoteLtp ?? null,
    maxEntry,
    lockedOut: risk ? risk.lockedOut : null,
  });

  // Trend, RVOL and quote age are not on the contract, so they read n/a. Post-tax R:R uses the card's own levels.
  const levelsMoney = labCardMoney({ entry: contract.entry, stop: contract.stop, target1: contract.target1, lotSize });
  const rationale = rationaleLine({
    conviction: contract.grade,
    fill: null,
    spreadPct: contract.spreadPct,
    quoteAgeMs: null,
    netRr: levelsMoney.netAtTarget1 !== null && levelsMoney.netAtStop !== null && levelsMoney.netAtStop < 0 ? levelsMoney.netAtTarget1 / -levelsMoney.netAtStop : null,
    dte: daysLeft,
    rvol: null,
    trendAligned: null,
  });
  return (
    <article className={actionable ? (isBullish ? tw.cardLong : tw.cardShort) : tw.card}>
      <p className="px-3 pt-3 text-xs text-zinc-300">{rationale}</p>
      <div className="mb-2.5"><VerdictLine verdict={verdict} /></div>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <span className="font-bold text-zinc-100 text-base">
            {isMultiLeg && longLeg && shortLeg ? (
              <>#{rank} {contract.underlying} {longLeg.strike}/{shortLeg.strike} {contract.optionType} Spread</>
            ) : (
              <>#{rank} {contract.underlying} {contract.strike} {contract.optionType}</>
            )}
          </span>
          <span className="ml-2 text-xs text-zinc-500">expiry {contract.expiry ?? "—"}{daysLeft != null && Number.isFinite(daysLeft) ? ` (${daysLeft}d)` : ""}</span>
          <DoubleExposureBadge open={openManual} />
        </div>
        <div className="flex flex-wrap gap-1.5 items-center">
          {contract.contractRole === "ATM" && <span className={tw.pill("sky")} title="At-the-money: closest strike to spot">ATM</span>}
          {contract.contractRole === "ITM_1" && <span className={tw.pill("green")} title="One strike in the money: higher delta, less time decay">1 ITM</span>}
          {contract.contractRole === "OTM_1" && <span className={tw.pill("amber")} title="One strike out of the money: more gamma, lower premium">1 OTM</span>}
          <span className={actionable ? (isBullish ? tw.pill("green") : tw.pill("red")) : tw.pill("zinc")}>{stratLabel}</span>
          <GradeChip grade={grade} />
          <span className={tw.pill(contract.contractPriceQuality === "CONTRACT_PRICE_LIVE" ? "sky" : contract.contractPriceQuality ? "amber" : "zinc")}>
            {contract.contractPriceQuality === "CONTRACT_PRICE_LIVE"
              ? "LIVE price"
              : contract.contractPriceQuality
              ? contract.contractPriceQuality.replace("CONTRACT_PRICE_", "")
              : (contract.instrumentKey?.includes("MOCK") ? "SIMULATED" : "UNVERIFIED")}
          </span>
          {contract.isZeroDte && <span className={tw.pill("amber")}>0-DTE</span>}
          {contract.afternoonThetaGuard && <span className={tw.pill("red")}>THETA GUARD</span>}
        </div>
      </div>
      <p className="mt-0.5 text-xs text-zinc-500">
        {isMultiLeg && longLeg && shortLeg
          ? `Long ${intText(longLeg.strike)} · Short ${intText(shortLeg.strike)} · net debit ${fmt(displayNetDebit)}`
          : `LTP ${fmt(contract.ltp)}`}
      </p>

      <div className="mt-3 grid grid-cols-3 gap-1.5 sm:grid-cols-6">
        <Cell label={isMultiLeg ? "Net debit" : "Entry"} value={fmt(isMultiLeg ? displayNetDebit : contract.entry)} />
        <Cell label="Live LTP" value={fmt(contract.liveLtp ?? contract.independentQuoteLtp ?? contract.ltp)} />
        <Cell label="Stop loss" value={fmt(contract.stop)} tone="text-red-300" />
        <Cell label="Target 1" value={fmt(contract.target1)} tone="text-green-300" />
        <Cell label="Target 2" value={fmt(contract.target2)} tone="text-green-300" />
        <Cell label="R:R" value={xText(contract.rr)} tone={contract.rr >= 1.5 ? "text-green-300" : "text-zinc-100"} />
      </div>

      {/* Max loss, capital and breakeven stay visible; the rest of the card sits behind the toggle below. */}
      <div className="mt-2 grid grid-cols-1 gap-1.5 text-xs sm:grid-cols-3">
        <Kv label="Max loss (1 lot)" value={money ? fmt(money.maxLoss) : fmt(contract.maxLoss)} />
        <Kv label="Capital (1 lot)" value={money ? fmt(money.capital) : lotSize != null ? fmt(r2(effectiveCapitalUnit * lotSize)) : "—"} />
        <Kv label="Breakeven" value={money ? fmt(money.breakeven) : fmt(contract.breakeven)} />
      </div>

      {/* Manual execution panel: visible without expanding. Net rupees are after the 2026 cost schedule and the engine's spread slippage. */}
      <div className="mt-2.5 rounded-lg border border-zinc-800 bg-zinc-950/60 p-2.5 text-xs">
        <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
          <span className="font-semibold text-zinc-300">Manual execution</span>
          {doNotChase && <span className={tw.pill("red")}>DO NOT CHASE above {fmt(maxEntry)}</span>}
          {blockedBy ? <span className={tw.pill("zinc")}>BLOCKED: {blockedBy}</span> : <span className={tw.pill("green")}>PASSED gates</span>}
          {spreadTier && (
            <span className={tw.pill(spreadTier === "TIGHT" ? "green" : spreadTier === "MODERATE" ? "amber" : "red")}>
              Spread {spreadTier.toLowerCase()}{contract.spreadPct != null ? ` ${contract.spreadPct.toFixed(2)}%` : ""}
            </span>
          )}
          <span className={tw.pill(!quote.known ? "zinc" : quote.stale ? "red" : "sky")}>{quote.text}</span>
          {!isMultiLeg && (
            <span className={tw.pill(cutoffMinutes <= 30 ? "amber" : "zinc")}>
              {cutoffMinutes} min to {sessionCutoffLabel(contract.underlying)}
            </span>
          )}
        </div>
        <ManualExecutionMetrics items={[
          { label: `Max entry (≥${MIN_NET_RR}× net R:R)`, value: maxEntry != null ? fmt(maxEntry) : "—" },
          { label: "Live LTP vs max", value: maxEntry != null ? `${fmt(liveNow)} vs ${fmt(maxEntry)}` : "—" },
          { label: "Net ₹ at target 1 (1 lot)", value: netAtT1 != null ? signedRupees(netAtT1) : "—" },
          { label: "Net ₹ at stop (1 lot)", value: netRiskLot != null ? signedRupees(-netRiskLot) : "—" },
        ]} />
        {lotSize == null && <p className="mt-1.5 text-[11px] text-amber-300">Lot size unknown: net ₹ and order slip are unavailable.</p>}
      </div>

      {verdict.buy && (
        <div data-testid="real-money-ticket" className="mt-2.5 rounded-lg border border-emerald-600/60 bg-emerald-500/10 p-2.5 text-xs">
          <div className="font-semibold text-emerald-200">Real-money 1-lot ticket: you place this order by hand on Upstox</div>
          <div className="mt-1.5 grid grid-cols-2 gap-1.5 sm:grid-cols-5">
            <Kv label="1-lot capital required" value={money ? fmt(money.capital) : "—"} />
            <Kv label="Limit ceiling (Max Entry)" value={maxEntry != null ? fmt(maxEntry) : "—"} />
            <Kv label="Hard stop" value={fmt(contract.stop)} />
            <Kv label="T1" value={fmt(contract.target1)} />
            <Kv label="Daily loss headroom (₹5,000 cap)" value={risk ? signedRupees(risk.headroomRs) : "—"} />
          </div>
        </div>
      )}

      <details className="mt-2.5">
        <summary className="cursor-pointer text-xs text-zinc-400 hover:text-zinc-200">More details: risk, liquidity, data quality and sizing</summary>
        <div className="mt-2 space-y-2">

      <KvGroup title="Risk &amp; capital">
        <Kv label="Entry range" value={`${fmt(contract.entryLow)} – ${fmt(contract.entryHigh)}`} />
        <Kv
          label={isCall ? "Call writer wall (resistance)" : "Put writer wall (support)"}
          value={
            (isCall ? contract.resistance : contract.support) != null
              ? `${fmt(isCall ? contract.resistance : contract.support)} (${intText(Math.round(contract.srRoom))} pts room)`
              : "—"
          }
        />
        <Kv label="Lot size" value={lotSize != null ? `${lotSize} units` : "—"} />
      </KvGroup>

      {isMultiLeg && longLeg && shortLeg ? (
        <KvGroup title="Spread liquidity and legs">
          <Kv label="Long leg" value={`${longLeg.strike} ${contract.optionType} · LTP ${fmt(longLeg.ltp)} · Bid/Ask ${fmt(longLeg.bid)} / ${fmt(longLeg.ask)}`} />
          <Kv label="Short leg" value={`${shortLeg.strike} ${contract.optionType} · LTP ${fmt(shortLeg.ltp)} · Bid/Ask ${fmt(shortLeg.bid)} / ${fmt(shortLeg.ask)}`} />
          <Kv label="Spread width" value={fmt(Math.abs(longLeg.strike - shortLeg.strike))} />
          <Kv label="Net spread debit" value={fmt(displayNetDebit)} />
          <Kv label="Tier 1 Eligibility" value="Passed (OI ≥ 50, Vol ≥ 5)" />
          <Kv
            label="Tier 2 Quality"
            value={
              contract.spreadPct != null && contract.spreadPct <= 5.0
                ? "Institutional (Spread ≤ 5%) ✓"
                : "Moderate liquidity"
            }
          />
        </KvGroup>
      ) : (
        <KvGroup title="Contract liquidity">
          <Kv label="Tier 1 Eligibility" value="Passed ✓ (OI ≥ 50, Vol ≥ 5)" />
          <Kv
            label="Tier 2 Quality Gate"
            value={
              contract.oi >= 1000 && contract.volume >= 100 && (contract.spreadPct == null || contract.spreadPct <= 5.0)
                ? "Tradable Quality ✓ (OI ≥ 1k, Vol ≥ 100)"
                : "Eligible Only (Sub-1k OI or Low Vol)"
            }
          />
          <Kv label="OI / volume" value={`${intText(contract.oi)} / ${intText(contract.volume)}`} />
          <Kv label="Bid / Ask" value={`${fmt(contract.bid)} / ${fmt(contract.ask)}`} />
          <Kv label="Spread" value={contract.spreadPct != null && Number.isFinite(contract.spreadPct) ? `${contract.spreadPct.toFixed(2)}%` : "—"} />
        </KvGroup>
      )}

      <KvGroup title="Model and data quality">
        <Kv label="IV" value={contract.iv != null && Number.isFinite(contract.iv) ? `${contract.iv.toFixed(1)}%` : "—"} />
        <KvWrap label="IV provenance" value={contract.ivProvenance ?? "UNAVAILABLE"} />
        <Kv label="Delta (Δ)" value={contract.delta != null && Number.isFinite(contract.delta) ? contract.delta.toFixed(3) : "—"} />
        <KvWrap label="Greeks provenance" value={contract.greeksProvenance ?? "UNAVAILABLE"} />
        <Kv label="Exchange LTT" value={contract.lastTradeTime ? new Date(contract.lastTradeTime).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour12: false }) + " IST" : "—"} />
        <KvWrap label="Analytics provenance" value={contract.analyticsProvenance ?? "UNAVAILABLE"} />
        <Kv label="Independent V3 LTP" value={fmt(contract.independentQuoteLtp)} />
        <Kv label="LTP gap vs V3" value={contract.ltpDiscrepancy != null ? fmt(r2(contract.ltpDiscrepancy)) : "—"} />
        <KvWrap label="Instrument key" value={contract.instrumentKey ?? "—"} />
      </KvGroup>

      <KvGroup title="Recommendation quality">
        <Kv label="Score" value={`${contract.opportunityScore}/100`} />
        <Kv label="Signal agreement" value={`${contract.confidence}/100 (${contract.signalAgreement}/${contract.signalAgreementOf})`} />
        <Kv
          label="Price consistent"
          value={
            contract.ltpConsistent === true
              ? (isMultiLeg ? "YES ✓ (Long leg)" : "YES ✓")
              : contract.ltpConsistent === false
              ? (isMultiLeg ? "NO ✗ (Long leg)" : "NO ✗")
              : "—"
          }
        />
      </KvGroup>

      {/* E1 · Grade gap — what it takes to reach the next grade */}
      {(() => {
        const gap: GradeGap | null = gradeGap(grade, contract.opportunityScore, contract.rr, contract.confidence);
        if (!gap) return null;
        const all3 = gap.scoreOk && gap.rrOk && gap.confOk;
        return (
          <div className="mt-2 rounded border border-zinc-800 bg-zinc-950/60 px-3 py-2 text-xs">
            <div className="mb-1 font-semibold text-zinc-400">
              Next grade: <span className={gap.nextGrade === "A+" || gap.nextGrade === "A" ? "text-green-400" : "text-sky-400"}>{gap.nextGrade}</span>
              {all3 && <span className="ml-2 text-emerald-400">— all criteria met ✓</span>}
            </div>
            <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px]">
              <span className={gap.scoreOk ? "text-emerald-400" : "text-amber-300"}>
                Score {gap.scoreOk ? "✓" : `+${gap.scoreDelta} needed`} ({contract.opportunityScore}/100)
              </span>
              <span className={gap.rrOk ? "text-emerald-400" : "text-amber-300"}>
                R:R {gap.rrOk ? "✓" : `${numText(contract.rr)}× → ${numText(contract.rr + gap.rrDelta)}× needed`}
              </span>
              {gap.confDelta > 0 && (
                <span className="text-amber-300">
                  Confidence {contract.confidence}/100 → {contract.confidence + gap.confDelta} needed
                </span>
              )}
              {gap.confDelta <= 0 && <span className="text-emerald-400">Confidence ✓</span>}
            </div>
          </div>
        );
      })()}

      {/* E2 · Score sensitivity — sub-component breakdown */}
      {contract.scoreBreakdown && Object.keys(contract.scoreBreakdown).length > 0 && (() => {
        const rows: BreakdownRow[] = scoreBreakdownRows(contract.scoreBreakdown);
        return (
          <details className="mt-2">
            <summary className="cursor-pointer text-[11px] text-zinc-500 hover:text-zinc-300">
              Score breakdown — which signals are strong vs weak
            </summary>
            <div className="mt-2 space-y-1">
              {rows.map((r) => (
                <div key={r.key} className="flex items-center gap-2 text-[11px]">
                  <span className="w-36 shrink-0 text-zinc-500">{r.label}</span>
                  <div className="relative h-2 w-24 overflow-hidden rounded-full bg-zinc-800">
                    <div
                      className={`absolute inset-y-0 left-0 rounded-full ${r.earned < 0 ? "bg-red-600" : r.pct >= 70 ? "bg-emerald-500" : r.pct >= 40 ? "bg-sky-500" : "bg-amber-500"}`}
                      style={{ width: `${r.max > 0 ? Math.abs(r.pct) : 0}%` }}
                    />
                  </div>
                  <span className={`font-mono ${r.earned < 0 ? "text-red-400" : "text-zinc-300"}`}>
                    {r.earned > 0 ? "+" : ""}{r.earned}{r.max > 0 ? `/${r.max}` : ""}
                  </span>
                </div>
              ))}
            </div>
          </details>
        );
      })()}

      {/* E3 · Historical accuracy at this score band */}
      {(() => {
        const s = contract.opportunityScore;
        const band = scoreBands.find((b) => s >= b.low && s < b.high);
        if (!band) return null;
        if (band.total < 10) {
          return (
            <div className="mt-2 text-[11px] text-zinc-500">
              Historical ({band.band} band): <span className="text-zinc-400">Sample size too small ({band.total} closed paper trade{band.total === 1 ? "" : "s"}, min 10 required for statistical confidence)</span>
            </div>
          );
        }
        return (
          <div className="mt-2 text-[11px] text-zinc-500">
            Historical ({band.band} band, {band.total} trades):
            <span className={`ml-1 font-semibold ${(band.winRate ?? 0) >= 0.6 ? "text-emerald-400" : (band.winRate ?? 0) >= 0.4 ? "text-amber-300" : "text-red-400"}`}>
              {band.total > 0 ? `${band.wins}/${band.total} wins (${Math.round((band.winRate ?? 0) * 100)}%)` : "no data"}
            </span>
            {band.avgR != null && Number.isFinite(band.avgR) && (
              <span className={`ml-2 ${band.avgR >= 0 ? "text-emerald-400" : "text-red-400"}`}>
                avg {signedText(band.avgR)}R
              </span>
            )}
          </div>
        );
      })()}

      {/* Option Payoff & Greeks Visualizer */}
      <OptionPayoffVisualizer
        strategyType={contract.strategyType ?? (isCall ? "LONG_CALL" : "LONG_PUT")}
        underlying={contract.underlying}
        strike={contract.strike}
        entry={contract.entry}
        stop={contract.stop}
        target1={contract.target1}
        target2={contract.target2}
        breakeven={contract.breakeven}
        maxLoss={contract.maxLoss}
        maxProfit={contract.maxProfit}
        lotSize={lotSize}
        delta={contract.delta}
        theta={contract.theta}
        gamma={contract.gamma}
        vega={contract.vega}
        iv={contract.iv}
      />

      {/* Trailing Stop & Partial Profit Taking Plan */}
      <div className="mt-2.5 rounded-lg border border-zinc-800 bg-zinc-950/60 p-2.5 text-xs">
        <div className="font-semibold text-zinc-300 mb-1 flex items-center justify-between">
          <span>Option Execution &amp; Trailing Plan</span>
          <span className="text-[10px] text-zinc-500 font-mono">Structural SL · 2-Tier Exit</span>
        </div>
        <div className="space-y-1 text-[11px] text-zinc-400">
          <div className="flex items-center gap-1.5">
            <span className="rounded bg-zinc-800 px-1 py-0.5 font-mono text-[10px] text-amber-400">SL (Structural)</span>
            <span>Invalidation at <strong className="text-zinc-200">{fmt(contract.stop)}</strong> (bounded delta-scaled risk, not a blind 50% haircut)</span>
          </div>
          <div className="flex items-center gap-1.5">
            <span className="rounded bg-zinc-800 px-1 py-0.5 font-mono text-[10px] text-emerald-400">T1 (50%)</span>
            <span>Book 50% at <strong className="text-zinc-200">{fmt(contract.target1)}</strong> and move SL to Entry (<strong className="text-zinc-200">{fmt(contract.entry)}</strong>) for a risk-free trade</span>
          </div>
          <div className="flex items-center gap-1.5">
            <span className="rounded bg-zinc-800 px-1 py-0.5 font-mono text-[10px] text-teal-400">T2 (50%)</span>
            <span>Ride momentum to <strong className="text-zinc-200">{fmt(contract.target2)}</strong>; exit before {contract.underlying === "CRUDEOIL" || contract.underlying === "NATURALGAS" ? "23:15 IST" : "15:15 IST"} (no overnight theta decay)</span>
          </div>
          {contract.isZeroDte && (
            <div className="flex items-center gap-1.5 text-amber-300">
              <span className="rounded bg-amber-900/40 px-1 py-0.5 font-mono text-[10px] text-amber-300">0-DTE Mandatory</span>
              <span>Same-day expiry: Exit all positions before <strong className="text-zinc-100">{contract.underlying === "CRUDEOIL" || contract.underlying === "NATURALGAS" ? "23:15 IST" : "15:15 IST"}</strong> to eliminate zero-loss settlement risk</span>
            </div>
          )}
        </div>
      </div>

      {/* Position Sizing Calculator */}
      <PositionSizeCalculator
        type="OPTION"
        entry={contract.entry}
        stop={contract.stop}
        target1={contract.target1}
        target2={contract.target2}
        lotSize={lotSize}
        unitPrice={isMultiLeg ? contract.netDebit : contract.ltp}
      />
        </div>
      </details>

      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        {isMultiLeg ? (
          <div className="text-xs text-zinc-500 italic">Saved picks are currently supported for single-leg contracts only.</div>
        ) : (
          <SavePickButton pick={pickFromContract({ ...contract, snapshotSource })} />
        )}
        <CopyOrderSlipButton
          disabled={lotSize == null}
          disabledReason="Lot size unknown: order slip disabled rather than guessing a quantity"
          slipText={
            lotSize == null
              ? ""
              : isMultiLeg
              ? `ORDER: LIMIT ONLY (DO NOT USE MARKET ORDER) | ${stratLabel} ${contract.underlying} ${contract.expiry} | Net Debit: ₹${numText(effectiveCapitalUnit)} | SL: ₹${numText(contract.stop)} | T1: ₹${numText(contract.target1)} | T2: ₹${numText(contract.target2)} | Lot: ${lotSize} | ⏱️ TIME-STOP: Exit after 45-60m if stagnant (Theta Guard)`
              : `ORDER: LIMIT ONLY (NO MARKET ORDER) | BUY ${contract.underlying} ${contract.strike} ${contract.optionType} | LIMIT PRICE: ₹${numText(contract.entry)} (Entry Range: ₹${numText(contract.entryLow)} - ₹${numText(contract.entryHigh)}) | MAX ENTRY (do not chase): ₹${maxEntry != null ? numText(maxEntry) : "n/a"} | SL: ₹${numText(contract.stop)} | T1: ₹${numText(contract.target1)} | T2: ₹${numText(contract.target2)} | Lot: ${lotSize} | NET ₹ @T1: ${netAtT1 != null ? signedRupees(netAtT1) : "n/a"} | NET ₹ @SL: ${netRiskLot != null ? signedRupees(-netRiskLot) : "n/a"} | ⏱️ TIME-STOP: Exit after 45-60m if T1 not reached (Theta Guard)`
          }
        />
        <a
          href={getTradingViewChartUrl(contract.underlying, "15")}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-800/80 px-2.5 py-1.5 text-xs font-semibold text-zinc-300 hover:border-sky-500 hover:text-sky-300 transition-colors"
          title={`Open ${contract.underlying} TradingView Chart`}
        >
          <BarChart3 size={13} className="text-sky-400" />
          <span>TradingView</span>
          <ExternalLink size={11} />
        </a>
      </div>
      <details className="mt-2">
        <summary className="cursor-pointer text-xs text-zinc-400 hover:text-zinc-200">Signals, reasons &amp; invalidation</summary>
        <div className="mt-1 space-y-0.5">
          {contract.reasons.map((r, i) => <p key={i} className="text-xs text-zinc-400">• {r}</p>)}
          <p className="mt-1 text-xs text-amber-300">⛔ Invalidation: {contract.invalidation}</p>
          {(contract.gradeReasons?.length ?? 0) > 0 && (
            <div className="mt-1 space-y-0.5">
              {contract.gradeReasons?.map((r, i) => <p key={i} className="text-xs text-red-400">⛔ {r}</p>)}
            </div>
          )}
        </div>
      </details>

      {!actionable && (
        <div className="mt-2 rounded bg-zinc-950/50 px-2 py-1.5 text-xs text-amber-300">
          ⚠ Grade {grade}: {grade === "C" ? "Watch-only — wide spread or below actionability threshold" : "Rejected — does not meet mandatory quality gates"}
        </div>
      )}
    </article>
  );
}

// ── News diagnostic panel ─────────────────────────────────────────────────────

function NewsPanel({ nd }: { nd: NonNullable<OptionsOpportunityResult["newsDiagnostic"]> }) {
  const fColor =
    nd.freshness === "LIVE" ? "text-emerald-400"
    : nd.freshness === "AGING" ? "text-amber-300"
    : nd.freshness === "STALE" ? "text-amber-400"
    : "text-zinc-500";
  const sColor = nd.overall === "BULLISH" ? "text-green-400" : nd.overall === "BEARISH" ? "text-red-400" : "text-zinc-400";
  const riskColor = nd.eventRiskLevel === "EXTREME" ? "text-red-400" : nd.eventRiskLevel === "HIGH" ? "text-red-300" : nd.eventRiskLevel === "MEDIUM" ? "text-amber-300" : "text-zinc-500";
  return (
    <details className="mb-3 rounded-lg border border-zinc-800 bg-zinc-950/50 p-2 text-[11px]" open={nd.newsConflictsWithMarket || nd.eventRiskLevel === "HIGH" || nd.eventRiskLevel === "EXTREME"}>
      <summary className="cursor-pointer font-semibold text-zinc-400 hover:text-zinc-200">
        News diagnostics
        {" · "}<span className={fColor}>{nd.freshness}</span>
        {" · "}<span className={sColor}>{nd.overall}</span>
        {nd.factorAvailable ? <span className="text-zinc-500"> · {numText(nd.factorScore, 1)}/10 pts contributed</span> : <span className="text-zinc-500"> · not included in score</span>}
        {nd.eventRiskLevel !== "NONE" && <span className={riskColor}> · {nd.eventRiskLevel} event risk −{nd.eventRiskPenalty} pts</span>}
        {nd.newsConflictsWithMarket && <span className="ml-1 text-amber-300">⚠ conflicts market</span>}
      </summary>
      <div className="mt-2 grid grid-cols-2 gap-1 sm:grid-cols-3">
        <div className="rounded bg-zinc-900 px-1.5 py-1"><div className="text-zinc-500">Provider status</div><div className="mt-0.5 font-mono text-zinc-300">{nd.providerStatus}</div></div>
        <div className="rounded bg-zinc-900 px-1.5 py-1"><div className="text-zinc-500">Freshness</div><div className={`mt-0.5 font-mono ${fColor}`}>{nd.freshness}</div></div>
        <div className="rounded bg-zinc-900 px-1.5 py-1"><div className="text-zinc-500">Newest article</div><div className="mt-0.5 font-mono text-zinc-300">{istTime(nd.newestArticleAt)}</div></div>
        <div className="rounded bg-zinc-900 px-1.5 py-1"><div className="text-zinc-500">Sentiment</div><div className={`mt-0.5 font-mono ${sColor}`}>{nd.overall} ({signedText(nd.score)}, {numText(nd.confidence * 100, 0)}% conf)</div></div>
        <div className="rounded bg-zinc-900 px-1.5 py-1"><div className="text-zinc-500">Articles</div><div className="mt-0.5 font-mono text-zinc-300">{nd.articleCount} relevant of {nd.uniqueCount} unique ({nd.fetchedCount} fetched) · {nd.bullishCount}↑ {nd.bearishCount}↓</div></div>
        <div className="rounded bg-zinc-900 px-1.5 py-1"><div className="text-zinc-500">Factor in score</div><div className={`mt-0.5 font-mono ${nd.factorAvailable ? "text-emerald-400" : "text-zinc-500"}`}>{nd.factorAvailable ? `YES — ${numText(nd.factorScore, 1)}/10 pts` : "NO — excluded"}</div></div>
        <div className="rounded bg-zinc-900 px-1.5 py-1"><div className="text-zinc-500">Conflicts market</div><div className={`mt-0.5 font-mono ${nd.newsConflictsWithMarket ? "text-amber-300" : "text-zinc-500"}`}>{nd.newsConflictsWithMarket ? "YES — news opposes market direction" : "NO"}</div></div>
        <div className="rounded bg-zinc-900 px-1.5 py-1"><div className="text-zinc-500">Event risk level</div><div className={`mt-0.5 font-mono ${riskColor}`}>{nd.eventRiskLevel}{nd.eventRiskPenalty > 0 ? ` (−${nd.eventRiskPenalty} pts)` : ""}</div></div>
        {nd.eventRiskReason && <div className="col-span-2 rounded bg-zinc-900 px-1.5 py-1 sm:col-span-3"><div className="text-zinc-500">Event risk reason</div><div className="mt-0.5 text-amber-300">{nd.eventRiskReason}</div></div>}
        {nd.unavailableReason && <div className="col-span-2 rounded bg-zinc-900 px-1.5 py-1 sm:col-span-3"><div className="text-zinc-500">Unavailable reason</div><div className="mt-0.5 text-zinc-500">{nd.unavailableReason}</div></div>}
      </div>
      {nd.doubleCountingNote && (
        <p className="mt-1.5 rounded bg-amber-950/30 px-2 py-1 text-amber-400/80">⚠ Double-counting note: {nd.doubleCountingNote}</p>
      )}
      <p className="mt-1 text-zinc-500">
        Stock engine: news NOT consumed (single batch-quote call, no news API). Options engine: news consumed via RSS + NewsAPI (NewsAPI free plan has ~24h delay; RSS is real-time).
        LIVE provider ≠ LIVE factor — the factor is excluded when news source ≠ market data source.
      </p>
    </details>
  );
}

// ── Options index section ─────────────────────────────────────────────────────

function OptionsIndexSection({ result, altResult, now, scoreBands, risk, manualTrades = [] }: { result: OptionsOpportunityResult; altResult?: OptionsOpportunityResult; now: Date; scoreBands: ScoreBandStat[]; risk: { lockedOut: boolean; headroomRs: number } | null; manualTrades?: readonly ManualTrade[] }) {
  const calls = result.topOpportunities.filter((c) => c.optionType === "CE");
  const puts = result.topOpportunities.filter((c) => c.optionType === "PE");
  const rec = result.recommendedStrategy;
  const eligibility = result.candidateEligibility;

  const statusColor =
    rec === "LONG_CALL" || rec === "BULL_CALL_SPREAD" ? "text-green-400"
    : rec === "LONG_PUT" || rec === "BEAR_PUT_SPREAD" ? "text-red-400"
    : "text-amber-300";

  const counts = result.contractPriceDiagnostics ?? {
    requestedKeys: 0, coveredKeys: 0, liveKeys: 0, agingKeys: 0,
    staleKeys: 0, unavailableKeys: 0, mismatchedKeys: 0, eligibleKeys: 0,
  };

  return (
    <div className="rounded-xl border border-zinc-700 bg-zinc-900/50 p-4">
      {/* Index header */}
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <div className="flex items-center gap-2">
          <h3 className="font-bold text-lg text-zinc-100">{result.underlying}</h3>
          {result.underlying === "CRUDEOIL" || result.underlying === "NATURALGAS" ? (
            <span className={tw.pill("amber")}>MCX COMMODITY</span>
          ) : (
            <span className={tw.pill("zinc")}>NSE/BSE INDEX</span>
          )}
        </div>
        <div className="flex flex-wrap gap-1.5">
          <span className={`${tw.pill("zinc")} ${statusColor} border-current!`}>
            {rec === "NO_TRADE" ? "NO TRADE" : rec.replace(/_/g, " ")}
          </span>
          {rec !== "NO_TRADE" && eligibility === "ACTIONABLE_CANDIDATE_PRESENT" && (
            <span className={tw.pill("sky")}>CANDIDATE PRESENT</span>
          )}
          {rec === "BULL_CALL_SPREAD" || rec === "BEAR_PUT_SPREAD" ? (
            <span className={tw.pill("purple")} title="Dynamic Volatility Switcher: Elevated IV triggers debit spread preference to avoid IV crush">
              HIGH IV SPREAD MODE
            </span>
          ) : rec === "LONG_CALL" || rec === "LONG_PUT" ? (
            <span className={tw.pill("teal")} title="Dynamic Volatility Switcher: Low-to-moderate IV favors directional naked options">
              LOW IV NAKED MODE
            </span>
          ) : null}
          {result.isZeroDte && (
            <span className={tw.pill("amber")} title="0-DTE Expiry Day: Strict ATM/ITM selection and aggressive theta management enforced">
              0-DTE EXPIRY DAY
            </span>
          )}
          {result.afternoonThetaGuard && (
            <span className={tw.pill("red")} title="Afternoon Theta Guard: Rapid time decay active post-12:00 IST">
              THETA GUARD ACTIVE
            </span>
          )}
          {result.eventRiskPenalty > 0 && (
            <span className={tw.pill("amber")} title={result.eventRiskReason ? `Event risk: ${result.eventRiskReason}` : "Score deducted for elevated event risk (MEDIUM −5 / HIGH −12 / EXTREME −20)"}>
              −{result.eventRiskPenalty} pts event risk{result.eventRiskReason ? ` · ${result.eventRiskReason}` : ""}
            </span>
          )}
        </div>
      </div>

      {/* Market context */}
      <div className="grid grid-cols-2 gap-1 text-xs sm:grid-cols-3 mb-3">
        <Kv label="Direction" value={result.marketDirection} />
        <Kv label="Regime" value={result.marketRegime} />
        <Kv label="Spot" value={fmt(result.spot)} />
        <Kv label="ATM" value={fmt(result.atmStrike)} />
        <Kv
          label="Support"
          value={
            result.support != null
              ? `${fmt(result.support)}${result.spot != null ? ` (${result.spot >= result.support ? `-${Math.round(result.spot - result.support)}` : `+${Math.round(result.support - result.spot)}`} pts)` : ""}`
              : "—"
          }
        />
        <Kv
          label="Resistance"
          value={
            result.resistance != null
              ? `${fmt(result.resistance)}${result.spot != null ? ` (${result.resistance >= result.spot ? `+${Math.round(result.resistance - result.spot)}` : `-${Math.round(result.spot - result.resistance)}`} pts)` : ""}`
              : "—"
          }
        />
      </div>

      {/* Data quality: the coverage warning stays visible; the detail sits behind the toggle */}
      {counts.requestedKeys > 0 && counts.unavailableKeys / counts.requestedKeys > 0.5 && (
        <p className="mb-2 rounded border border-amber-700/40 bg-amber-950/20 px-2 py-1.5 text-[11px] text-amber-300">
          ⚠ {Math.round((counts.unavailableKeys / counts.requestedKeys) * 100)}% contracts UNAVAILABLE — Upstox V3 live prices have limited coverage for {result.underlying === "CRUDEOIL" || result.underlying === "NATURALGAS" ? "MCX-listed" : "BSE-listed"} ({result.underlying}) contracts. Evaluation accuracy is reduced; this is a provider limitation, not an engine failure.
        </p>
      )}
      <details className="mb-3 rounded-lg border border-zinc-800 bg-zinc-950/50 p-2">
        <summary className="cursor-pointer text-[11px] font-semibold text-zinc-400 hover:text-zinc-200">Data quality and provider coverage</summary>
        <div className="grid grid-cols-2 gap-1 text-[11px] sm:grid-cols-3">
          {Object.entries(result.dataQuality).map(([k, v]) => {
            const label = k === "market" ? "Underlying market" : k === "optionChain" ? "Option chain" : k;
            const cls = dqColor(v);
            return (
              <div key={k} className="rounded bg-zinc-900 px-1.5 py-1">
                <div className="text-zinc-500">{label}</div>
                <div className={`mt-0.5 font-mono text-[11px] ${cls}`}>{v}</div>
              </div>
            );
          })}
          <div className="rounded bg-zinc-900 px-1.5 py-1">
            <div className="text-zinc-500">Full-chain analytics</div>
            <div className={`mt-0.5 font-mono text-[11px] ${result.chainAnalyticsQuality === "CHAIN_ANALYTICS_VERIFIED_BOUNDED" ? "text-teal-400" : "text-amber-300"}`}>
              {result.chainAnalyticsQuality ?? "CHAIN_ANALYTICS_UNVERIFIED"}
            </div>
          </div>
          <div className="rounded bg-zinc-900 px-1.5 py-1">
            <div className="text-zinc-500">Individual contract prices</div>
            <div className={`mt-0.5 font-mono text-[11px] ${result.optionPriceQuality === "CONTRACT_PRICE_LIVE" ? "text-emerald-400" : result.optionPriceQuality === "CONTRACT_PRICE_UNAVAILABLE" ? "text-zinc-500" : "text-amber-300"}`}>
              {result.optionPriceQuality ?? "CONTRACT_PRICE_UNAVAILABLE"}
            </div>
          </div>
          <div className="rounded bg-zinc-900 px-1.5 py-1">
            <div className="text-zinc-500">Candidate eligibility</div>
            <div className={`mt-0.5 font-mono text-[11px] ${eligibility === "ACTIONABLE_CANDIDATE_PRESENT" ? "text-sky-400" : "text-zinc-500"}`}>
              {eligibility ?? "NO_CANDIDATES"}
            </div>
          </div>
        </div>
        <p className="mt-1.5 text-[10px] text-zinc-500">
          Coverage: {counts.coveredKeys}/{counts.requestedKeys} · {counts.liveKeys} LIVE · {counts.agingKeys} AGING · {counts.staleKeys} STALE · {counts.unavailableKeys} UNAVAILABLE · {counts.mismatchedKeys} MISMATCHED{counts.requestedKeys > 0 && counts.mismatchedKeys > 0 ? ` (${((counts.mismatchedKeys / counts.requestedKeys) * 100).toFixed(1)}%)` : ""}
          {" · "}contractsEvaluated: {result.contractsEvaluated} · contractsRejected: {result.contractsRejected}
        </p>
        <p className="mt-0.5 text-[10px] text-zinc-500">
          OI/volume are bounded REST analytics, not an atomic or exchange-synchronised snapshot. Option chain source STALE = /v2/option/chain carries no LTT (provider limitation); per-contract V3 LTT verified independently. MISMATCH = V3 LTP vs chain LTP delta &gt; 2% + 1 tick; a small mismatch count is normal in live markets.
        </p>
        <p className="mt-0.5 text-[10px] text-amber-500/70">
          Options Data Audit INSUFFICIENT status is a separate collection process (≥5 live sessions needed). It does not mean this candidate failed live eligibility.
        </p>
      </details>

      {/* News diagnostics */}
      {result.newsDiagnostic && <NewsPanel nd={result.newsDiagnostic} />}

      {/* NO TRADE notice */}
      {rec === "NO_TRADE" && result.noOpportunityReason && (
        <div className="mb-3 rounded-lg border border-amber-700/40 bg-amber-950/20 px-3 py-2 text-xs text-amber-300">
          <span className="font-semibold">NO TRADE — </span>{result.noOpportunityReason}
        </div>
      )}

      {/* LONG CALL candidates */}
      {calls.length > 0 && (
        <SubSection title={`LONG CALL (CE) — ${calls.length} candidate${calls.length > 1 ? "s" : ""}`} tone="text-green-400">
          <div className="grid gap-3 md:grid-cols-2">
            {calls.map((c, i) => (
              <OptionRecCard
                key={`${c.instrumentKey ?? c.underlying}-${c.expiry ?? ""}-${c.strike}-${c.optionType}-${c.strategyType}-${i}`}
                contract={c}
                snapshotSource={result.source}
                lotSize={result.lotSize}
                rank={i + 1}
                daysLeft={daysTo(c.expiry, now)}
                scoreBands={scoreBands} risk={risk}
                openManual={openManualOn(manualTrades, c.underlying)}
              />
            ))}
          </div>
        </SubSection>
      )}

      {/* LONG PUT candidates */}
      {puts.length > 0 && (
        <SubSection title={`LONG PUT (PE) — ${puts.length} candidate${puts.length > 1 ? "s" : ""}`} tone="text-red-400">
          <div className="grid gap-3 md:grid-cols-2">
            {puts.map((c, i) => (
              <OptionRecCard
                key={`${c.instrumentKey ?? c.underlying}-${c.expiry ?? ""}-${c.strike}-${c.optionType}-${c.strategyType}-${i}`}
                contract={c}
                snapshotSource={result.source}
                lotSize={result.lotSize}
                rank={i + 1}
                daysLeft={daysTo(c.expiry, now)}
                scoreBands={scoreBands} risk={risk}
                openManual={openManualOn(manualTrades, c.underlying)}
              />
            ))}
          </div>
        </SubSection>
      )}

      {!altResult && (
        <Link
          href={`/opportunities?alt=${encodeURIComponent(result.underlying)}`}
          scroll={false}
          className="mt-3 inline-block text-xs text-sky-400 hover:text-sky-300"
        >
          Show counter-direction scenario (computed on demand)
        </Link>
      )}

      {altResult && (() => {
        const altType = altResult.topOpportunities[0]?.optionType;
        const altCands = altResult.topOpportunities;
        if (altCands.length === 0) return null;
        const isBearish = result.marketDirection === "BEARISH";
        const isBullish = result.marketDirection === "BULLISH";
        const title = altType === "CE"
          ? "If Bullish (CE scenario)"
          : "If Bearish (PE scenario)";
        const note = isBearish || isBullish
          ? "Counter-direction: market signals oppose this trade. All candidates are Grade C (watch-only)."
          : "Neutral market: both directions shown for reference, no directional downgrade applied.";
        return (
          <details className="mt-3 rounded-lg border border-zinc-700/60 bg-zinc-950/40 px-3 py-2">
            <summary className="cursor-pointer text-xs font-semibold text-zinc-300">
              {title} — {altCands.length} candidate{altCands.length > 1 ? "s" : ""}
            </summary>
            <p className="mt-1.5 text-[11px] text-zinc-500">{note}</p>
            <div className="mt-2 grid gap-3 md:grid-cols-2">
              {altCands.map((c, i) => (
                <OptionRecCard
                  key={`alt-${c.instrumentKey ?? c.underlying}-${c.expiry ?? ""}-${c.strike}-${c.optionType}-${c.strategyType}-${i}`}
                  contract={c}
                  snapshotSource={altResult.source}
                  lotSize={altResult.lotSize}
                  rank={i + 1}
                  daysLeft={daysTo(c.expiry, now)}
                  scoreBands={scoreBands} risk={risk}
                />
              ))}
            </div>
          </details>
        );
      })()}

      {calls.length === 0 && puts.length === 0 && rec === "NO_TRADE" && (
        <Empty msg="No candidates passed quality gates for this index." reason={result.noOpportunityReason} />
      )}
    </div>
  );
}

// ── Rejected options section ──────────────────────────────────────────────────

function RejectedOptionRow({ item }: { item: RejectedContract }) {
  return (
    <div className="flex items-center justify-between rounded bg-zinc-950/60 px-2 py-1.5 text-xs">
      <span className="font-mono text-zinc-400">{item.strike} {item.optionType}</span>
      <span className="text-red-400 text-[11px]">{item.reason}</span>
    </div>
  );
}

// ── Outcomes ──────────────────────────────────────────────────────────────────

// Plain-English label for the stored outcome code.
const OUTCOME_TAG: Record<OutcomeState, string> = {
  OPEN: "Open", TARGET1_HIT: "Target 1 hit", TARGET2_HIT: "Target 2 hit", STOP_HIT: "Stop hit", EXPIRED: "Expired", INVALIDATED: "Invalidated",
};

function OutcomeRow({ r }: { r: OpportunityRecord }) {
  return (
    <div className="flex items-center justify-between rounded-lg border border-zinc-800 bg-zinc-900 px-4 py-2">
      <div className="flex items-center gap-3">
        <span className="w-24 shrink-0 text-xs font-semibold text-zinc-300">{OUTCOME_TAG[r.outcome] ?? "Unknown"}</span>
        <div>
          <span className="font-medium text-zinc-200">{r.underlying}</span>
          {r.strike != null && <span className="ml-1.5 text-xs text-zinc-500">{r.strike} {r.optionType}</span>}
          {r.symbol && <span className="ml-1.5 text-xs text-zinc-500">{r.symbol}</span>}
        </div>
        {r.grade && <GradeChip grade={r.grade as OpportunityGrade} />}
      </div>
      <div className="text-right text-xs text-zinc-400">
        <div>R:R {numText(r.rr)}</div>
        <div>{Number.isFinite(Date.parse(r.trackedAt)) ? new Date(r.trackedAt).toLocaleDateString("en-IN") : "—"}</div>
      </div>
    </div>
  );
}

// ── Main page ─────────────────────────────────────────────────────────────────

export default async function OpportunitiesPage({ searchParams }: { searchParams: Promise<{ alt?: string; refresh?: string; profile?: string | string[] }> }) {
  const { alt, refresh, profile } = await searchParams;
  const risk = dailyRiskWithManual(getPaperTradingEngine().getTrades(), new Date());
  // Read once per render: the one-position-per-index guard needs the operator's open real-money positions.
  const manualTrades = readManualTrades();
  // /opportunities opens on All Active (candle 5m + options runner + Exec-V1); the global default stays exec-v1.
  const filter = parseProfileFilter(profile, "all");
  // A lab-only view skips the exec scanner and its market data load.
  if (filter === "lab-candle-5m" || filter === "lab-scalp-2m" || filter === "lab-options-runner" || filter === "lab-stocks-intraday") {
    return (
      <div className="mx-auto max-w-360 space-y-8 tabular-nums">
        <ProfileFilterBar basePath="/opportunities" active={filter} />
        <LabOpportunitySection filter={filter} />
      </div>
    );
  }
  const [result, altResult] = await Promise.all([
    loadData(refresh && /^\d+$/.test(refresh) ? Number(refresh) : undefined),
    alt ? computeAlternativeScenario(alt).catch(() => null) : null,
  ]);
  const outcomes: OpportunityRecord[] = listOpportunityRecords().slice(0, 5);
  // Exec-v1 score bands: lab records are excluded.
  const scoreBands: ScoreBandStat[] = scoreBandAccuracy(listPaperOpportunities().filter((o) => !isFixture(o) && profileOf(o) === "exec-v1"));

  if ("error" in result) {
    return (
      <div className="mx-auto max-w-4xl p-6">
        <h1 className="mb-4 text-2xl font-bold text-zinc-100">Opportunities</h1>
        <div className="rounded-xl border border-red-800 bg-red-900/20 p-4 text-red-300">
          Failed to load: {result.error}
        </div>
      </div>
    );
  }

  const { indexOptions: rawIndexOptions, failedIndices, intradayResult, swingResult, now } = result;
  // Primary indices sort first; others follow in declaration order
  const isPrimary = (o: OptionsOpportunityResult) => o.underlying === "NIFTY" || o.underlying === "BANKNIFTY";
  const primaryByUnderlying = new Map<string, OptionsOpportunityResult>();
  for (const o of rawIndexOptions.filter((o) => !o.isAlternativeScenario)) {
    if (!primaryByUnderlying.has(o.underlying)) {
      primaryByUnderlying.set(o.underlying, o);
    }
  }
  const altByUnderlying = new Map(altResult ? [[altResult.underlying, altResult]] : []);
  const indexOptions = Array.from(primaryByUnderlying.values()).sort((a, b) => {
    const aActionable = a.topOpportunities.some((c) => c.grade !== "REJECT" && c.grade !== "C");
    const bActionable = b.topOpportunities.some((c) => c.grade !== "REJECT" && c.grade !== "C");
    if (aActionable && !bActionable) return -1;
    if (!aActionable && bActionable) return 1;
    return (isPrimary(a) ? 0 : 1) - (isPrimary(b) ? 0 : 1);
  });

  // REJECT and observation-only Grade C candidates remain available in the diagnostics section,
  // but must never be presented in the primary recommendation lanes.
  const actionableStocks = (stocks: StockOpportunity[]) => stocks.filter((s) => s.grade !== "REJECT" && s.grade !== "C");
  const intradayEligible = actionableStocks(intradayResult.topOpportunities);
  const swingEligible = actionableStocks(swingResult.topOpportunities);
  const intradayLong = intradayEligible.filter((s) => s.direction === "BULLISH");
  const intradayShort = intradayEligible.filter((s) => s.direction === "BEARISH");
  const swingLong = swingEligible.filter((s) => s.direction === "BULLISH");
  const swingShort = swingEligible.filter((s) => s.direction === "BEARISH");

  const recommendationCandidates: RecommendationCandidate<BestDisplay>[] = [
    ...indexOptions.flatMap((result) => result.topOpportunities.map((item) => { // primary only
      const tradeAt = item.lastTradeTime ? Date.parse(item.lastTradeTime) : NaN;
      const dataAge = Number.isFinite(tradeAt) ? Math.max(0, (now.getTime() - tradeAt) / 1000) : null;
      return {
        engine: "OPTIONS" as const,
        grade: item.grade,
        score: item.opportunityScore,
        netRewardToRisk: item.estimatedValues?.netRewardToRisk ?? null,
        item: {
          label: `${item.underlying} ${item.strike} ${item.optionType}`,
          strategy: item.strategyType,
          horizon: item.expiry ? `Expires ${item.expiry}` : "Intraday options",
          entry: item.entry, stop: item.stop, target1: item.target1, target2: item.target2,
          grossRr: item.rr,
          netRr: item.estimatedValues?.netRewardToRisk ?? null,
          dataAgeSeconds: dataAge,
          liveExecutable: item.liveLtp != null && dataAge !== null && dataAge <= STALE_QUOTE_MAX_AGE_SECONDS,
          invalidation: item.invalidation,
          executablePrice: item.liveLtp != null
            ? `${fmt(item.liveLtp)} live${item.executablePricing ? ` · exec ${fmt(item.executablePricing.entryPrice)}` : ""}`
            : item.executablePricing ? fmt(item.executablePricing.entryPrice) : "Unavailable",
        },
      };
    })),
    ...intradayResult.topOpportunities.map((item) => ({
      engine: "STOCK_INTRADAY" as const,
      grade: item.grade,
      score: item.opportunityScore,
      netRewardToRisk: null,
      item: {
        label: item.symbol, strategy: item.setup, horizon: "Intraday · exit by session close",
        entry: item.entry, stop: item.stop, target1: item.target1, target2: item.target2,
        grossRr: item.rr, netRr: null, dataAgeSeconds: item.dataAgeSeconds ?? null,
        invalidation: item.invalidation,
        liveExecutable: false,
        executablePrice: "Unavailable — use live bid/ask before manual entry",
      },
    })),
  ];


  const scannedAt = now.toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
  });

  return (
    <div className="mx-auto max-w-360 space-y-8 tabular-nums">
      <ProfileFilterBar basePath="/opportunities" active={filter} />
      {filter === "all" && <LabOpportunitySection filter="all" />}

      {/* Header */}
      <div className="app-surface flex flex-wrap items-end justify-between gap-4 rounded-2xl p-5 sm:p-6">
        <div>
          <p className="app-kicker">Unified recommendation review</p>
          <h1 className="mt-2 text-2xl font-bold text-zinc-100 sm:text-3xl">Opportunities</h1>
          <p className="mt-2 text-sm text-zinc-400">
            Opportunity Engine v20.2 · scanned {scannedAt} IST
          </p>
          {/* G5: one data-source label for everything on this page. MOCK, MIXED, UNAVAILABLE and LIVE are shown as they are. */}
          <p className="mt-1 text-xs font-mono text-zinc-400">
            Data source (options): {summarizeSources(indexOptions.map((o) => o.source))} · stock scans: {summarizeSources([intradayResult.source, swingResult.source])}
          </p>
          {(result.scanErrors.length > 0 || result.liveLtpError) && (
            <p role="alert" className="mt-1 text-xs text-amber-300">{[...result.scanErrors, result.liveLtpError].filter(Boolean).join(" · ")}</p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <AutoRefreshControl isWarming={Boolean(result.warming)} forceParam="refresh" />
          <nav className="flex flex-wrap gap-2 text-xs" aria-label="Jump to section">
            {[["#sec-stocks", "Stocks"], ["#sec-options", "Options"], ["#sec-rejected", "Rejected"]].map(([href, label]) => (
              <a key={href} href={href} className="rounded border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-zinc-300 hover:bg-zinc-700">{label}</a>
            ))}
          </nav>
        </div>
      </div>

      <NotificationControl />

      <CircuitBreakerBanner />

      <SafetyNotice />

      <TradeReadinessBanner
        {...(await bannerServerInputs(now))}
        dailyLossCapHit={dailyLossCapHitNow(now)}
        worstQuoteAgeSeconds={recommendationCandidates
          .filter((c) => c.item.liveExecutable && c.item.dataAgeSeconds !== null)
          .reduce<number | null>((worst, c) => Math.max(worst ?? 0, c.item.dataAgeSeconds ?? 0), null)}
      />
      <BestAvailableNow candidates={recommendationCandidates} />

      <EngineGovernanceBanner />

      {/* ── TradingView Quick Links Bar ── */}
      <TradingViewQuickBar />

      <details className="rounded-xl border border-zinc-800 bg-zinc-950/50 p-3">
        <summary className="cursor-pointer text-sm font-semibold text-zinc-300 hover:text-white">Decision funnel (diagnostics)</summary>
        <div className="mt-3">
        <DecisionFunnel
          options={indexOptions}
          stockScans={[
            { label: "Intraday stocks", result: intradayResult },
            { label: "Swing stocks", result: swingResult },
          ]}
        />
        </div>
      </details>

      {failedIndices.map((f) => (
        <p key={f} className="text-xs text-red-400">Could not load {f}</p>
      ))}

      {/* ── A. STOCK RECOMMENDATIONS ───────────────────────────────────── */}
      <Section id="sec-stocks" title="A. Stock Recommendations" tone="text-zinc-100">

        <details id="sec-research" className="mt-4 rounded-xl border border-zinc-800 bg-zinc-950/40 p-3">
          <summary className="cursor-pointer text-sm font-semibold text-zinc-300 hover:text-white">
            Research / Shadow Scanners
            <span className="ml-2"><ResearchOnlyBadge /></span>
            <span className="ml-2 text-xs font-normal text-zinc-500">not actionable: negative after costs or unvalidated</span>
          </summary>
          <p className="mb-3 mt-2 text-xs text-zinc-500">
            Shown for research only. The intraday scanner is negative after trading costs (historical PF 0.69), and the legacy swing scanner is not the swing engine. Neither list feeds the actionable picks above.
          </p>
          <div className="mb-3">
            <ResearchShadowSection />
          </div>
          <p className="mb-3 text-xs text-zinc-400">{stockLaneStatusText(lastStockLaneScan())}</p>
          <SubSection title="Intraday Stocks" tone="text-zinc-300">
            <p className="mb-2 text-xs text-zinc-500">
              {intradayResult.stocksScanned} scanned ({intradayResult.universe}) · {intradayResult.stocksAvailable} with data · {intradayEligible.length} eligible · {intradayResult.topOpportunities.length - intradayEligible.length} rejected in top results · freshness: {intradayResult.freshness}
            </p>
            <details className="mb-3 rounded-lg border border-zinc-800 bg-zinc-900/60 p-3 text-xs">
              <summary className="cursor-pointer">
                <span className={tw.pill("green")}>LIVE SCANNER</span>{" "}
                <span className={tw.pill("sky")}>PAPER TRACKING</span>{" "}
                <span className="font-semibold text-zinc-200">Strategy v1 — Intraday Momentum</span>
              </summary>
              <p className="mt-2 text-zinc-300">
                Live multi-factor scanning: 20-day high/low breakout, relative strength vs NIFTY index, day range position, and volume expansion.
              </p>
              <p className="mt-1 text-zinc-500 text-[11px]">
                Forward paper evaluation active (<strong className="text-zinc-400">intraday-eval-1</strong>) · Manual review only · Historical replay reference: <span className="font-mono text-zinc-400">PF 0.69 / negative after trading costs</span>.
              </p>
            </details>
  
            <SectorMatrixWidget matrix={intradayResult.sectorMatrix} />
  
            {intradayLong.length > 0 || intradayShort.length > 0 ? (
              <>
                {intradayLong.length > 0 && (
                  <div className="mb-4">
                    <p className="mb-2 text-xs font-semibold text-green-400">LONG — {intradayLong.length} stock{intradayLong.length > 1 ? "s" : ""}</p>
                    <div className="grid gap-3 md:grid-cols-2">
                      {intradayLong.map((s, i) => <StockCard key={`${s.symbol}-${i}`} stock={s} rank={i + 1} horizon="INTRADAY" />)}
                    </div>
                  </div>
                )}
                {intradayShort.length > 0 && (
                  <div>
                    <p className="mb-2 text-xs font-semibold text-red-400">SHORT — {intradayShort.length} stock{intradayShort.length > 1 ? "s" : ""}</p>
                    <div className="grid gap-3 md:grid-cols-2">
                      {intradayShort.map((s, i) => <StockCard key={`${s.symbol}-${i}`} stock={s} rank={i + 1} horizon="INTRADAY" />)}
                    </div>
                  </div>
                )}
              </>
            ) : (
              <Empty msg="No eligible intraday stock candidates right now." reason={intradayResult.noOpportunityReason ?? (intradayResult.topOpportunities.length > 0 ? "The highest-scoring candidates failed mandatory grade or data-quality gates. See Rejected & No-Trade Details." : null)} />
            )}
          </SubSection>
  
            <SubSection title="Swing Stocks" tone="text-zinc-300">
            {swingLong.length > 0 || swingShort.length > 0 ? (
              <>
                {swingLong.length > 0 && (
                  <div className="mb-4">
                    <p className="mb-2 text-xs font-semibold text-green-400">LONG — {swingLong.length} stock{swingLong.length > 1 ? "s" : ""}</p>
                    <div className="grid gap-3 md:grid-cols-2">
                      {swingLong.map((s, i) => <StockCard key={`${s.symbol}-${i}`} stock={s} rank={i + 1} horizon="SWING" />)}
                    </div>
                  </div>
                )}
                {swingShort.length > 0 && (
                  <div>
                    <p className="mb-2 text-xs font-semibold text-red-400">SHORT — {swingShort.length} stock{swingShort.length > 1 ? "s" : ""}</p>
                    <div className="grid gap-3 md:grid-cols-2">
                      {swingShort.map((s, i) => <StockCard key={`${s.symbol}-${i}`} stock={s} rank={i + 1} horizon="SWING" />)}
                    </div>
                  </div>
                )}
              </>
            ) : (
              <Empty msg="No eligible swing stock candidates right now." reason={swingResult.noOpportunityReason ?? (swingResult.topOpportunities.length > 0 ? "The highest-scoring candidates are observation-only or rejected. See Rejected & No-Trade Details." : null)} />
            )}
          </SubSection>
  
          </details>

        <details className="mt-4 text-xs text-zinc-400">
          <summary className="cursor-pointer hover:text-zinc-200">Positional stocks (retired)</summary>
          <p className="mt-2 rounded border border-red-700/30 bg-red-900/20 px-2 py-1.5 text-red-300">
            {POSITIONAL_RETIRED_NOTE}
          </p>
        </details>

        <p className="mt-4 text-xs text-zinc-500">
          Long-term stock picks live in <Link href="/long-term" className="text-sky-400 underline underline-offset-2">Long-Term Stocks</Link>. This page covers intraday, MCX and swing-v1 setups only.
        </p>
      </Section>

      {/* ── B. OPTIONS RECOMMENDATIONS ────────────────────────────────── */}
      <Section id="sec-options" title="B. Options Recommendations (Indices &amp; Commodities)" tone="text-zinc-100">
        <div className="mt-2 mb-3 rounded-lg border border-zinc-800 bg-zinc-900/60 p-3 text-xs">
          <div className="flex flex-wrap items-center gap-2 mb-1">
            <span className={tw.pill("zinc")}>HOLDING HORIZON: INTRADAY TACTICAL</span>
            <span className="font-semibold text-zinc-200">2–4 Hour Horizon (Exit before session close: 15:15 IST Equity / 23:15 IST MCX)</span>
          </div>
          <p className="text-zinc-400">
            Option targets and stops are calibrated to intraday delta expansion and expected session moves. They are <strong>NOT overnight expiry holds</strong>. Exit on Target/Stop hit or square off before the close of the trading session (15:15 IST for NSE/BSE Equity, 23:15 IST for MCX Commodities).
          </p>
        </div>
        <p className="mt-1 mb-4 text-xs text-zinc-500">
          CE = long call (bullish) · PE = long put (bearish) · Grade C = watch-only · REJECT = failed gates. Entry, stop and targets are engine outputs.
        </p>
        <div className="space-y-6">
          {indexOptions.map((o, idx) => (
            <OptionsIndexSection key={`${o.underlying}-${idx}`} result={o} altResult={altByUnderlying.get(o.underlying)} now={now} scoreBands={scoreBands} risk={risk} manualTrades={manualTrades} />
          ))}
          {indexOptions.length === 0 && (
            <Empty msg="No index options data loaded." />
          )}
        </div>
      </Section>

      {/* ── C. REJECTED / NO TRADE ────────────────────────────────────── */}
      <details id="sec-rejected" className="scroll-mt-4">
        <summary className="cursor-pointer">
          <h2 className={`${tw.sectionHead} text-zinc-100`}>C. Rejected &amp; No-Trade Details</h2>
        </summary>
        <p className="mb-4 text-xs text-zinc-500">
          Exact rejection reasons per contract and per index. Rejected contracts are excluded from recommendation sections above.
        </p>

        {indexOptions.map((o, idx) => {
          const rej = o.rejectedContracts;
          if (rej.length === 0 && o.recommendedStrategy !== "NO_TRADE") return null;
          return (
            <div key={`${o.underlying}-${idx}`} className="mb-6 rounded-xl border border-zinc-800 bg-zinc-900/40 p-4">
              <div className="flex flex-wrap items-center gap-2 mb-3">
                <h3 className="font-bold text-zinc-200">{o.underlying}</h3>
                {o.recommendedStrategy === "NO_TRADE" && (
                  <span className={tw.pill("amber")}>NO TRADE</span>
                )}
                <span className="text-xs text-zinc-500">{rej.length} contract{rej.length !== 1 ? "s" : ""} rejected</span>
              </div>
              {o.noOpportunityReason && (
                <p className="mb-2 text-xs text-amber-300">Reason: {o.noOpportunityReason}</p>
              )}
              {rej.length > 0 && (
                <div className="space-y-1" data-testid="candidate-rejection-reasons">
                  {rej.map((item, idx) => <RejectedOptionRow key={`${item.strike}-${item.optionType}-${idx}`} item={item} />)}
                </div>
              )}
            </div>
          );
        })}

        {/* Rejected stocks (grade reasons) */}
        {(() => {
          const rejStocks = [
            ...intradayResult.topOpportunities.filter((s) => s.grade === "REJECT"),
            ...swingResult.topOpportunities.filter((s) => s.grade === "REJECT"),
          ];
          const obsStocks = [
            ...intradayResult.topOpportunities.filter((s) => s.grade === "C"),
            ...swingResult.topOpportunities.filter((s) => s.grade === "C"),
          ];
          return (
            <div className="space-y-4">
              {rejStocks.length > 0 && (
                <div className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-4">
                  <h3 className="font-bold text-zinc-200 mb-3">Stocks — REJECT grade ({rejStocks.length})</h3>
                  <div className="space-y-1">
                    {rejStocks.map((s, idx) => (
                      <div key={`${s.symbol}-${idx}`} className="flex items-start gap-3 rounded bg-zinc-950/50 px-2 py-1.5 text-xs">
                        <span className="font-mono text-zinc-400 w-20 shrink-0">{s.symbol}</span>
                        <span className="text-red-400">{s.gradeReasons?.join(" · ") ?? "REJECT"}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
              {obsStocks.length > 0 && (
                <div className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-4">
                  <div className="flex items-center gap-2 mb-2">
                    <h3 className="font-bold text-zinc-200">Stocks — Grade C Observation Only ({obsStocks.length})</h3>
                    <span className="text-xs text-amber-400/80 bg-amber-950/50 border border-amber-800/40 px-2 py-0.5 rounded">Forward Paper Tracking</span>
                  </div>
                  <p className="text-xs text-zinc-400 mb-3">
                    Grade C stocks are kept out of active recommendation lanes due to sub-1.0 historical profit factor (PF 0.69). Tracked for research.
                  </p>
                  <div className="space-y-1">
                    {obsStocks.map((s, idx) => (
                      <div key={`${s.symbol}-${idx}`} className="flex items-start justify-between rounded bg-zinc-950/50 px-2.5 py-1.5 text-xs">
                        <div className="flex items-center gap-2">
                          <span className="font-mono font-semibold text-zinc-200 w-20 shrink-0">{s.symbol}</span>
                          <span className="text-zinc-400">{s.setup} · Score {s.opportunityScore}/100</span>
                        </div>
                        <span className="text-amber-300 font-mono text-[11px]">{s.gradeReasons?.join(" · ") || "Observation only"}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          );
        })()}
      </details>

      {/* Recent tracked outcomes */}
      {outcomes.length > 0 && (
        <Section id="sec-tracked" title="Recent Tracked Outcomes">
          <div className="space-y-2">
            {outcomes.map((r) => <OutcomeRow key={r.id} r={r} />)}
          </div>
        </Section>
      )}

      {/* Glossary */}
      <details className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-4 text-sm">
        <summary className="cursor-pointer font-semibold text-zinc-300">Glossary</summary>
        <dl className="mt-3 grid gap-x-4 gap-y-2 text-xs text-zinc-400 sm:grid-cols-[12rem_1fr]">
          <dt className="font-semibold text-zinc-300">LONG (stock)</dt><dd>Expect the stock to rise. Buy now, sell higher.</dd>
          <dt className="font-semibold text-zinc-300">SHORT (stock)</dt><dd>Expect the stock to fall. Intraday only for stocks.</dd>
          <dt className="font-semibold text-zinc-300">LONG CALL / CE</dt><dd>Buy a call option. Gains when the index goes UP. Grade A = strongest engine case for the trade.</dd>
          <dt className="font-semibold text-zinc-300">LONG PUT / PE</dt><dd>Buy a put option. Gains when the index goes DOWN.</dd>
          <dt className="font-semibold text-zinc-300">Entry / Stop / T1 / T2</dt><dd>Entry price / stop-loss / target 1 / target 2 (from engine — not adjusted here).</dd>
          <dt className="font-semibold text-zinc-300">R:R</dt><dd>Reward vs risk. 2x = aim to make ₹2 per ₹1 risked.</dd>
          <dt className="font-semibold text-zinc-300">Grade A+ / A</dt><dd>Strong signal. Passes all data quality and pricing gates.</dd>
          <dt className="font-semibold text-zinc-300">Grade B</dt><dd>Tradable signal. Meets minimum thresholds.</dd>
          <dt className="font-semibold text-zinc-300">Grade C</dt><dd>Watch-only. Usually wide spread or borderline score.</dd>
          <dt className="font-semibold text-zinc-300">REJECT</dt><dd>Failed a mandatory gate (mismatch, stale price, low OI, etc.).</dd>
          <dt className="font-semibold text-zinc-300">IV provenance</dt><dd>INDEPENDENTLY_DERIVED = computed fresh from V3 LTP via Black-Scholes. VENDOR_REPORTED = unverified chain value.</dd>
          <dt className="font-semibold text-zinc-300">Exchange LTT</dt><dd>Last trade time reported by the exchange for that specific contract.</dd>
          <dt className="font-semibold text-zinc-300">Options Data Audit</dt><dd>A separate 5-session collection process. INSUFFICIENT = not enough sessions yet — it does NOT mean the live candidate failed today.</dd>
        </dl>
      </details>
    </div>
  );
}
