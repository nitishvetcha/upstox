import { listPaperOpportunities, isFixture, type PaperOpportunity } from "@/lib/services/paperOpportunityStore";
import { PAPER_ONLY_NOTICE } from "@/lib/recommendations/actionVerdict";
import { isLabProfile, isLiveLabProfile, labRuleSummary, profileOf, type StrategyProfile } from "@/lib/lab/profiles";
import {
  barReadinessLine, breakdownText, latestCheckLine, candleCutoffNote, gradeText, isLabSessionActivity, isWorkingLabSetup, recordBadge,
  scanStatusText, sizingText, whyNoSetupLines, ALL_ACTIVE_LANES, CANDLE_LANE_STATUS, type ProfileFilter,
} from "@/lib/lab/present";
import { dailyContextText, lastDailyContextRows, lastLabBarReadiness, lastLabScan } from "@/lib/lab/scanStatus";
import { regimeCountsOn } from "@/lib/lab/regimeLog";
import type { OptionLevels } from "@/lib/lab/chartSeries";
import { getPaperTradingEngine } from "@/lib/services/paperStore";
import { istToday } from "@/lib/time";
import { numText } from "@/lib/displayNumbers";
import { labCardMoney } from "@/lib/lab/cardMoney";
import { LabIntradayChart } from "./LabIntradayChart";
import { confluenceEnabled, readSecondSignalWatches, type SecondSignalWatch } from "@/lib/lab/niftyConfluence";
import { focusedNiftyOrbEnabled } from "@/lib/lab/focusedNiftyOrb";

// Premium levels for the option chart. The live trade's stop moves when the trail runs, so it is read from the trade.
function optionLevelsOf(opp: PaperOpportunity): OptionLevels | null {
  if (!opp.optionType || typeof opp.entry !== "number" || typeof opp.stop !== "number") return null;
  const trade = opp.openedPaperTradeId ? getPaperTradingEngine().getTrades().find((t) => t.id === opp.openedPaperTradeId) : undefined;
  const active = trade?.stopLoss ?? opp.stop;
  return { entry: opp.entry, stop: opp.stop, trailStop: active !== opp.stop ? active : null, t1: typeof opp.target1 === "number" ? opp.target1 : null };
}

const MAX_CARDS = 20;

// Working lab setups only, newest first: today's (IST) OPEN signals with a linked open paper trade. Watch, refused,
// prior-day and exec-v1 records stay out of this list.
export function LabOpportunitySection({ filter }: { filter: ProfileFilter }) {
  const today = istToday(new Date());
  // The All Active view shows only its lanes (ALL_ACTIVE_LANES); disabled and research lanes show under their own filter.
  const inView = (o: PaperOpportunity) => {
    const p = profileOf(o);
    return !isFixture(o) && isLabProfile(p) && (filter === "all" ? ALL_ACTIVE_LANES.includes(p) : p === filter);
  };
  const newestFirst = (list: PaperOpportunity[]) => [...list].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const all = listPaperOpportunities();
  const records = all.filter((o) => inView(o) && isWorkingLabSetup(o, today));
  const newest = newestFirst(records).slice(0, MAX_CARDS);
  const activity = newestFirst(all.filter((o) => inView(o) && isLabSessionActivity(o, today))).slice(0, MAX_CARDS);
  const count = records.length > MAX_CARDS ? `newest ${MAX_CARDS} of ${records.length}` : String(records.length);
  const lanes = filter === "all" ? ALL_ACTIVE_LANES : [filter as StrategyProfile];
  const readiness = lastLabBarReadiness().filter((r) => lanes.includes(r.lane as StrategyProfile));
  const whyNone = whyNoSetupLines(readiness, lastLabScan(), lanes, regimeCountsOn(today));
  // The 5m section says why it is quiet after its 13:30 IST entry cutoff; active trades are still managed.
  // A switched-off lane says so, so an empty tab never reads as broken.
  const laneOff = isLabProfile(filter) && !isLiveLabProfile(filter) ? "This lane is switched off for live scanning: it lost money in paper tests. Only its past records show here."
    : filter === "lab-focused-nifty-orb" && !focusedNiftyOrbEnabled() ? "Focused NIFTY ORB is switched off on this server (FOCUSED_NIFTY_ORB is not on). It scans nothing and records nothing."
    : filter === "lab-nifty-confluence" && !confluenceEnabled() ? "NIFTY Confluence is switched off on this server (CONFLUENCE_NIFTY_SCANNER is not on). It scans nothing and records nothing." : null;
  const cutoffNote = filter === "lab-candle-5m" ? candleCutoffNote(new Date()) : null;
  return (
    <section aria-label="Strategy Lab recommendations" className="space-y-4">
      <h2 className="text-lg font-semibold text-zinc-100">
        Strategy Lab recommendations <span className="text-sm font-normal text-zinc-500">({count})</span>
      </h2>
      {lanes.includes("lab-candle-5m") && <p role="note" className="rounded-lg border border-amber-700/50 bg-amber-950/30 px-3 py-2 text-xs font-semibold text-amber-200">{CANDLE_LANE_STATUS}</p>}
      {lanes.includes("lab-candle-5m") && <p data-testid="paper-only-notice" role="note" className="rounded-lg border border-red-700/60 bg-red-950/40 px-3 py-2 text-xs font-bold text-red-200">{PAPER_ONLY_NOTICE}</p>}
      {laneOff && <p role="status" className="rounded-lg border border-amber-700/50 bg-amber-950/30 px-3 py-2 text-sm font-semibold text-amber-200">{laneOff}</p>}
      <p className="text-xs text-zinc-500">{scanStatusText(lastLabScan(), new Date())}</p>
      <p className="text-xs text-zinc-400">{barReadinessLine(readiness)}</p>
      <p className="text-xs text-zinc-400">{latestCheckLine(readiness)}</p>
      {filter !== "lab-stocks-intraday" && <p className="text-xs text-zinc-400">{dailyContextText(lastDailyContextRows())}</p>}
      {cutoffNote && <p role="status" className="rounded-lg border border-amber-700/50 bg-amber-950/30 px-3 py-2 text-sm text-amber-200">{cutoffNote}</p>}
      {newest.length === 0 ? (
        <div className="space-y-1 rounded-lg border border-zinc-800 bg-zinc-950/40 px-3 py-2 text-xs text-zinc-400">
          <p className="text-sm text-zinc-500">No active working lab trades right now</p>
          {whyNone.map((line) => <p key={line}>{line}</p>)}
        </div>
      ) : (
        newest.map((o) => <LabCard key={o.id} opp={o} />)
      )}
      {(filter === "all" || filter === "lab-nifty-confluence") && <WatchOnlySection day={today} />}
      {activity.length > 0 && (
        <section aria-label="Today's lab session activity" className="space-y-2">
          <h3 className="text-sm font-semibold text-zinc-200">Today&apos;s Lab Session Activity <span className="text-xs font-normal text-zinc-500">({activity.length})</span></h3>
          <ul className="divide-y divide-zinc-800 rounded-lg border border-zinc-800 text-sm">
            {activity.map((o) => <LabActivityRow key={o.id} opp={o} />)}
          </ul>
        </section>
      )}
    </section>
  );
}

// 2nd Confluence signals on a day whose paper cap is used. Watch only: never a paper trade, never in the count above.
function WatchOnlySection({ day }: { day: string }) {
  const watches = readSecondSignalWatches(day).slice(0, MAX_CARDS);
  if (watches.length === 0) return null;
  return (
    <section aria-label="NIFTY Confluence watch only (2nd signal)" className="space-y-2">
      <h3 className="text-sm font-semibold text-zinc-200">Watch only (2nd signal) <span className="text-xs font-normal text-zinc-500">({watches.length}) · not paper trades, not in the 20-trade exam</span></h3>
      {watches.map((w) => <WatchCard key={`${w.signalTime}|${w.direction}|${w.strike}`} w={w} />)}
    </section>
  );
}

function WatchCard({ w }: { w: SecondSignalWatch }) {
  return (
    <article className="rounded-2xl border border-violet-800/60 bg-zinc-950/40 p-4">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-semibold text-zinc-100">NIFTY {w.strike} {w.direction}</span>
        <span className="rounded bg-violet-500/20 px-2 py-0.5 text-xs font-semibold text-violet-200 ring-1 ring-violet-400">WATCH ONLY (2ND SIGNAL)</span>
      </header>
      <dl className="mt-3 grid grid-cols-2 gap-2 text-sm text-zinc-300 sm:grid-cols-4">
        <div><dt className="text-xs text-zinc-500">Entry (ask)</dt><dd className="font-medium">{rupees(w.entryAsk)}</dd></div>
        <div><dt className="text-xs text-zinc-500">SL (−20)</dt><dd className="font-medium">{rupees(w.stop)}</dd></div>
        <div><dt className="text-xs text-zinc-500">Target (+30)</dt><dd className="font-medium">{rupees(w.target)}</dd></div>
        <div><dt className="text-xs text-zinc-500">Heavyweights</dt><dd className="font-medium">{w.heavyweights}</dd></div>
      </dl>
      <ul className="mt-2 list-disc pl-5 text-xs text-zinc-400">{w.reasons.map((r) => <li key={r}>{r}</li>)}</ul>
      <p className="mt-2 text-xs text-zinc-500">Signal {istClock(w.at)} · Watch only: daily paper cap (1/day) already used.</p>
    </article>
  );
}

// One closed or skipped setup: its outcome (exit reason, or the status when never opened), realized ₹ and R, and grade.
function LabActivityRow({ opp }: { opp: PaperOpportunity }) {
  const label = opp.optionType ? `${opp.underlying} ${opp.strike} ${opp.optionType}` : (opp.symbol ?? opp.underlying);
  const outcome = opp.exitReason ?? opp.status.replace(/_/g, " ");
  const pnl = opp.realizedPnl;
  const r = opp.realizedR;
  return (
    <li className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
      <span className="text-zinc-200">{label} <span className="text-xs text-zinc-500">{istClock(opp.createdAt)}</span></span>
      <span className="flex flex-wrap items-center gap-3 text-xs text-zinc-300">
        <span>{outcome}</span>
        <span className="tabular-nums">{pnl === null ? "—" : `${pnl >= 0 ? "+" : "−"}₹${numText(Math.abs(pnl))}`}</span>
        <span className="tabular-nums">{r === null ? "—" : `${r >= 0 ? "+" : "−"}${Math.abs(r).toFixed(2)}R`}</span>
        <span className="rounded bg-zinc-800 px-2 py-0.5 text-zinc-200">{opp.grade ?? "UNGRADED"}</span>
      </span>
    </li>
  );
}

// A premium in rupees, or a dash when it is missing.
const rupees = (n: number | null | undefined) => (typeof n === "number" && Number.isFinite(n) ? `₹${numText(n)}` : "—");

// IST clock time for an ISO timestamp, or a dash when it cannot be read.
const istClock = (iso: string) => {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? `${new Date(t).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour12: false })} IST` : "—";
};

function LabCard({ opp }: { opp: PaperOpportunity }) {
  const badge = recordBadge(opp) ?? "Strategy Lab";
  const label = opp.optionType ? `${opp.underlying} ${opp.strike} ${opp.optionType}` : (opp.symbol ?? opp.underlying);
  const profile = profileOf(opp);
  if (!isLabProfile(profile)) return null;
  const side = opp.direction === "BULLISH" ? "LONG" : "SHORT";
  // Same Exec-V1 money as the home card (cardMoney.ts): max entry and post-tax net at stop for one lot.
  const money = labCardMoney({ entry: opp.entry, stop: opp.stop, target1: opp.target1, lotSize: opp.labMeta?.sizing?.lotSize });
  return (
    <article className="rounded-2xl border border-sky-900/60 bg-zinc-950/40 p-5">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <span className="font-semibold text-zinc-100">{label}</span>{" "}
          <span className="text-xs text-zinc-400">{side}</span>
        </div>
        <div className="flex flex-wrap gap-2">
          <span className={`rounded px-2 py-0.5 text-xs font-semibold ${profile === "lab-focused-nifty-orb" ? "bg-amber-400/20 text-amber-200 ring-1 ring-amber-400" : profile === "lab-nifty-confluence" ? "bg-rose-500/20 text-rose-200 ring-1 ring-rose-400" : "bg-sky-500/15 text-sky-200"}`}>{badge}</span>
          <span className="rounded bg-zinc-800 px-2 py-0.5 text-xs text-zinc-300">{opp.status.replace(/_/g, " ")}</span>
        </div>
      </header>
      <dl className="mt-3 grid grid-cols-2 gap-2 text-sm text-zinc-300 sm:grid-cols-3">
        <div><dt className="text-xs text-zinc-500">Premium entry</dt><dd className="font-medium">{rupees(opp.entry)}</dd></div>
        <div><dt className="text-xs text-zinc-500">Premium stop</dt><dd className="font-medium">{rupees(opp.stop)}</dd></div>
        <div><dt className="text-xs text-zinc-500">Premium T1</dt><dd className="font-medium">{rupees(opp.target1)}</dd></div>
        <div><dt className="text-xs text-zinc-500">Max entry (1.5× net)</dt><dd className="font-medium">{rupees(money.maxEntry)}</dd></div>
        <div><dt className="text-xs text-zinc-500">Net ₹ at stop (1 lot)</dt><dd className="font-medium text-rose-300">{money.netAtStop === null ? "—" : `−₹${numText(Math.abs(money.netAtStop))}`}</dd></div>
        <div><dt className="text-xs text-zinc-500">Signal</dt><dd className="font-medium">{istClock(opp.createdAt)}</dd></div>
      </dl>
      <p className="mt-2 text-xs text-zinc-500">{labRuleSummary(profile)}</p>
      {/* reasons[0] is the pattern line; the rest are the chart qualities the setup passed. */}
      {opp.reasons.length > 1 && <p className="mt-1 text-xs text-sky-300/80">{opp.reasons.slice(1).join(" · ")}</p>}
      {gradeText(opp.score, opp.grade) && (
        <p className="mt-1 text-xs text-zinc-200">
          {gradeText(opp.score, opp.grade)}
          {breakdownText(opp.labMeta?.scoreBreakdown) && <span className="text-zinc-500"> · {breakdownText(opp.labMeta?.scoreBreakdown)}</span>}
        </p>
      )}
      <p className="mt-1 text-xs text-zinc-300">Sizing at signal: {sizingText(opp.labMeta?.sizing)}</p>
      {opp.lastOpenAttempt && opp.lastOpenAttempt.reasons.length > 0 && (
        <p className="mt-1 text-xs text-amber-300/90">Last open attempt: {opp.lastOpenAttempt.reasons.join(" · ")}</p>
      )}
      {opp.labMeta && (
        <LabIntradayChart
          index={opp.underlying}
          isStock={opp.instrumentType === "STOCK"}
          minutes={profile === "lab-scalp-2m" ? 2 : 5}
          optionKey={opp.optionType ? (opp.instrumentKey ?? null) : null}
          optionLabel={label}
          side={side}
          markText={badge}
          signalTime={opp.labMeta.signalTime}
          exitTime={opp.closedAt}
          underlyingBars={opp.labMeta.bars}
          optionLevels={optionLevelsOf(opp)}
          underlyingLevels={{
            entry: opp.labMeta.underlyingEntry,
            stop: opp.labMeta.underlyingStop,
            t1: opp.labMeta.underlyingTarget,
            orHigh: opp.labMeta.orbHigh,
            orLow: opp.labMeta.orbLow,
          }}
        />
      )}
    </article>
  );
}
