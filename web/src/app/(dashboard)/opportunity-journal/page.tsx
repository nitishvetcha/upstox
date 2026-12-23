import { firstPerContractDay, listPaperOpportunities, isFixture } from "@/lib/services/paperOpportunityStore";
import type { PaperOpportunity, PaperStatus } from "@/lib/services/paperOpportunityStore";
import { listSessionRecords, buildMultiSessionSummary } from "@/lib/services/sessionEvidenceStore";
import { listCollectionRuns } from "@/lib/services/liveOpportunityCollector";
import { listMonitorRuns } from "@/lib/services/paperTradeMonitorRunner";
import { monitoringView } from "@/lib/opportunityMonitoring";
import { ProfileFilterBar } from "@/components/lab/ProfileFilterBar";
import { gradeText, matchesProfileFilter, parseProfileFilter, recordBadge } from "@/lib/lab/present";
import { profileOf } from "@/lib/lab/profiles";

// Dark-theme tones: one hue per outcome family, so a column scans by colour as well as by its label.
const STATUS_TONE: Record<PaperStatus, string> = {
  OPEN: "border-sky-500/40 bg-sky-500/10 text-sky-300",
  TARGET1_HIT: "border-emerald-500/40 bg-emerald-500/10 text-emerald-300",
  TARGET2_HIT: "border-emerald-400/50 bg-emerald-500/20 text-emerald-200",
  STOP_HIT: "border-red-500/40 bg-red-500/10 text-red-300",
  EXPIRED: "border-zinc-600 bg-zinc-800 text-zinc-300",
  INVALIDATED: "border-orange-500/40 bg-orange-500/10 text-orange-300",
  EOD_EXIT: "border-violet-500/40 bg-violet-500/10 text-violet-300",
  TIME_EXIT_45M: "border-violet-500/40 bg-violet-500/10 text-violet-300",
  TIME_EXIT_25M: "border-violet-500/40 bg-violet-500/10 text-violet-300",
  TIME_EXIT_8M: "border-violet-500/40 bg-violet-500/10 text-violet-300",
  TIME_EXIT_EXPIRY: "border-violet-500/40 bg-violet-500/10 text-violet-300",
  TIME_EXIT_3D: "border-violet-500/40 bg-violet-500/10 text-violet-300",
  OVERNIGHT_GAP_EXIT: "border-rose-500/40 bg-rose-500/10 text-rose-300",
  MANUAL_CLOSE: "border-zinc-600 bg-zinc-800 text-zinc-200",
  EOD_UNPRICED: "border-amber-500/40 bg-amber-500/10 text-amber-300",
};

const STATUS_LABEL: Record<PaperStatus, string> = {
  OPEN: "OPEN",
  TARGET1_HIT: "T1 HIT",
  TARGET2_HIT: "T2 HIT",
  STOP_HIT: "STOP HIT",
  EXPIRED: "EXPIRED",
  INVALIDATED: "INVALIDATED",
  EOD_EXIT: "EOD EXIT",
  TIME_EXIT_45M: "45M TIME EXIT",
  TIME_EXIT_25M: "25M TIME EXIT",
  TIME_EXIT_8M: "8M TIME EXIT",
  TIME_EXIT_EXPIRY: "EXPIRY CUTOFF",
  TIME_EXIT_3D: "3-DAY EXIT",
  OVERNIGHT_GAP_EXIT: "GAP EXIT AT OPEN",
  MANUAL_CLOSE: "MANUAL CLOSE",
  EOD_UNPRICED: "EOD UNPRICED",
};

// A missing or non-finite number reads as a dash, never NaN or undefined. Older records lack some fields.
function fmt(v: number | null | undefined, decimals = 2, prefix = "", suffix = ""): string {
  if (v == null || !Number.isFinite(v)) return "—";
  return `${prefix}${v.toFixed(decimals)}${suffix}`;
}

// Wall-clock time in IST for a stored ISO timestamp; a dash when the record lacks it.
function istClock(iso: string | null | undefined): string {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? new Date(t).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour12: false }) : "—";
}

function instrumentLabel(o: PaperOpportunity): string {
  return o.optionType
    ? [o.underlying, o.strike, o.optionType].filter((x) => x != null && x !== "").join(" ")
    : (o.symbol ?? o.underlying);
}

const rTone = (r: number | null | undefined) => ((r ?? 0) > 0 ? "text-emerald-400" : (r ?? 0) < 0 ? "text-red-400" : "text-zinc-200");

function StatusTag({ status }: { status: PaperStatus }) {
  return (
    <span className={`inline-flex items-center whitespace-nowrap rounded-md border px-2 py-0.5 text-[11px] font-semibold tracking-wide ${STATUS_TONE[status] ?? STATUS_TONE.EXPIRED}`}>
      {STATUS_LABEL[status] ?? String(status ?? "—").replace(/_/g, " ")}
    </span>
  );
}

function Cell({ label, value, valueClass = "text-zinc-100" }: { label: string; value: string; valueClass?: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-[11px] uppercase tracking-wider text-zinc-500">{label}</dt>
      <dd className={`mt-0.5 wrap-break-word font-mono text-sm font-semibold ${valueClass}`}>{value}</dd>
    </div>
  );
}

function MultiSessionCard({ summary }: { summary: ReturnType<typeof buildMultiSessionSummary> }) {
  return (
    <section className="app-surface mb-6 rounded-2xl p-5">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold uppercase tracking-wider text-zinc-300">
          Evidence summary <span className="normal-case tracking-normal text-zinc-500">· exec-v1 only</span>
        </h2>
        <span className="rounded border border-sky-500/30 bg-sky-500/10 px-2 py-0.5 text-xs font-semibold text-sky-300">{summary.sampleSizeLabel}</span>
      </div>
      <dl className="grid grid-cols-2 gap-4 sm:grid-cols-4">
        <Cell label="Sessions" value={String(summary.distinctSessions)} />
        <Cell label="Trades created" value={String(summary.totalCreated)} />
        <Cell label="Wins (T1/T2)" value={String(summary.wins)} valueClass="text-emerald-400" />
        <Cell label="Losses" value={String(summary.losses)} valueClass="text-red-400" />
      </dl>
      <details className="mt-4 text-xs text-zinc-400">
        <summary className="cursor-pointer hover:text-zinc-200">More evidence metrics</summary>
        <dl className="mt-3 grid grid-cols-2 gap-4 sm:grid-cols-4">
          <Cell label="Win rate" value={summary.winRate != null && Number.isFinite(summary.winRate) ? `${(summary.winRate * 100).toFixed(0)}%` : "—"} />
          <Cell label="Avg R" value={fmt(summary.averageR)} />
          <Cell label="Expectancy" value={fmt(summary.expectancyR)} />
          <Cell label="Profit factor" value={fmt(summary.profitFactor)} />
          <Cell label="Max drawdown R" value={fmt(summary.maxDrawdownR)} />
          <Cell label="Avg MFE R" value={fmt(summary.averageMfeR)} />
          <Cell label="Avg MAE R" value={fmt(summary.averageMaeR)} />
          <Cell label="Duplicates skipped" value={String(summary.totalDuplicates)} />
        </dl>
      </details>
    </section>
  );
}

function OpenCard({ opp, now }: { opp: PaperOpportunity; now: Date }) {
  const live = monitoringView(opp, now);
  const freshnessTone = live.freshness === "FRESH" ? "text-emerald-400" : live.freshness === "AGING" ? "text-amber-400" : "text-red-400";
  const badge = recordBadge(opp);
  return (
    <article className="mb-3 rounded-2xl border border-sky-800/60 bg-sky-950/20 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold text-zinc-100">{instrumentLabel(opp)}</span>
          {badge && <span className="rounded border border-sky-500/30 bg-sky-500/10 px-1.5 py-0.5 text-[11px] font-semibold text-sky-300">{badge}</span>}
          {gradeText(opp.score, opp.grade) && <span className="text-[11px] text-zinc-300">{gradeText(opp.score, opp.grade)}</span>}
        </div>
        <StatusTag status={opp.status} />
      </div>
      <dl className="mt-3 grid grid-cols-3 gap-x-4 gap-y-3 sm:grid-cols-6">
        <Cell label="Entry" value={fmt(opp.entry, 2, "₹")} />
        <Cell label="Stop" value={fmt(opp.stop, 2, "₹")} valueClass="text-red-400" />
        <Cell label="T1" value={fmt(opp.target1, 2, "₹")} valueClass="text-emerald-400" />
        <Cell label="T2" value={fmt(opp.target2, 2, "₹")} valueClass="text-emerald-400" />
        <Cell label="R:R" value={fmt(opp.rrTarget1)} />
        <Cell label="Grade" value={opp.grade ?? "—"} />
      </dl>
      <div className="mt-4 rounded-xl border border-zinc-800 bg-zinc-950/60 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="font-semibold text-zinc-300">Live risk</span>
          <span className={`font-semibold ${freshnessTone}`}>
            {live.freshness}{live.priceAgeSeconds == null ? "" : ` · ${live.priceAgeSeconds}s old`}
          </span>
        </div>
        <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-4">
          <Cell label="Current" value={fmt(live.currentPrice, 2, "₹")} />
          <Cell label="P&L per unit" value={fmt(live.currentPnlPerUnit, 2, "₹")} />
          <Cell label="Current R" value={fmt(live.currentR)} />
          <Cell label="Stop distance" value={fmt(live.stopDistancePct, 2, "", "%")} />
        </dl>
        <details className="mt-2 text-xs text-zinc-400">
          <summary className="cursor-pointer hover:text-zinc-200">More monitor detail</summary>
          <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-4">
            <Cell label="T1 distance" value={fmt(live.target1DistancePct, 2, "", "%")} />
            <Cell label="T2 distance" value={fmt(live.target2DistancePct, 2, "", "%")} />
            <Cell label="Price at (IST)" value={istClock(opp.lastLivePriceAt)} />
            <Cell label="Record update (IST)" value={istClock(opp.updatedAt)} />
          </dl>
          {opp.source !== "LIVE" && <p className="mt-2 text-amber-400">Data source: {opp.source}</p>}
        </details>
        {(live.freshness === "STALE" || live.freshness === "UNAVAILABLE") && (
          <p className="mt-3 rounded border border-red-500/40 bg-red-500/10 px-2 py-1 text-xs font-semibold text-red-300">
            Stale price: do not decide from this card until a verified LIVE update arrives.
          </p>
        )}
        {opp.thetaWarning && <p className="mt-2 text-xs font-medium text-amber-300">{opp.thetaWarning}</p>}
      </div>
    </article>
  );
}

function CompletedRow({ opp }: { opp: PaperOpportunity }) {
  // Older records lack durationSeconds (undefined, not null): without this guard the duration read "NaNh".
  const duration = typeof opp.durationSeconds === "number" && Number.isFinite(opp.durationSeconds)
    ? opp.durationSeconds < 3600
      ? `${Math.floor(opp.durationSeconds / 60)}m`
      : `${(opp.durationSeconds / 3600).toFixed(1)}h`
    : "—";
  const side = opp.optionType ?? (opp.direction === "BULLISH" ? "Long" : opp.direction === "BEARISH" ? "Short" : "—");
  const badge = recordBadge(opp);
  return (
    <tr className="border-b border-zinc-800/70 align-top hover:bg-zinc-800/30">
      <td className="whitespace-nowrap px-2 py-2 font-mono text-xs text-zinc-400">{opp.createdAt.slice(0, 10)}</td>
      <td className="px-2 py-2">
        <div className="font-medium text-zinc-100">{instrumentLabel(opp)}</div>
        {badge && <div className="text-[11px] text-sky-300">{badge}{gradeText(opp.score, opp.grade) && ` · ${gradeText(opp.score, opp.grade)}`}</div>}
      </td>
      <td className="px-2 py-2 text-zinc-300">{side}</td>
      <td className="px-2 py-2 text-right font-mono text-zinc-200">{fmt(opp.entry, 2, "₹")}</td>
      <td className="px-2 py-2 text-right font-mono text-zinc-200">{fmt(opp.exitPrice, 2, "₹")}</td>
      <td className="px-2 py-2" title={opp.exitReason ?? undefined}><StatusTag status={opp.status} /></td>
      <td className={`px-2 py-2 text-right font-mono font-semibold ${rTone(opp.realizedR)}`}>{fmt(opp.realizedR)}</td>
      <td className="px-2 py-2 text-right font-mono text-zinc-400">{fmt(opp.mfeR)}</td>
      <td className="px-2 py-2 text-right font-mono text-zinc-400">{fmt(opp.maeR)}</td>
      <td className="px-2 py-2 text-right font-mono text-zinc-400">{duration}</td>
    </tr>
  );
}

const TH = "px-2 py-2 text-left text-[11px] font-semibold uppercase tracking-wider text-zinc-500 whitespace-nowrap";

export default async function OpportunityJournalPage({ searchParams }: { searchParams: Promise<{ profile?: string | string[] }> }) {
  const filter = parseProfileFilter((await searchParams).profile);
  const stored = listPaperOpportunities();
  // Performance evidence is exec-v1 only: lab records never enter the exec-v1 summary.
  const evidence = firstPerContractDay(stored.filter((o) => !isFixture(o) && profileOf(o) === "exec-v1"));
  // Manual UI records are visible for monitoring, but remain excluded from performance evidence.
  const all = stored.filter((o) => (!isFixture(o) || o.provenance === "MANUAL_UI") && matchesProfileFilter(o, filter));
  const sessions = listSessionRecords();
  const multiSummary = buildMultiSessionSummary(sessions, evidence);
  const now = new Date();

  // Market status and Upstox auth sit in the top bar already, so this page shows only what it owns.
  const collectRuns = listCollectionRuns();
  const monitorRuns = listMonitorRuns();
  const lastCollect = collectRuns.length > 0 ? collectRuns[0].timestamp : null;
  const lastMonitor = monitorRuns.length > 0 ? monitorRuns[0].timestamp : null;

  const open = all.filter((o) => o.status === "OPEN");
  // Priced closures only: EOD_UNPRICED has no verified exit, so it is kept out of the completed list and win rate.
  // The same contract signalled again on the same day is one idea, so only its first record is listed and counted.
  const unique = firstPerContractDay(all);
  const repeats = all.length - unique.length;
  const completed = unique.filter((o) => o.status !== "OPEN" && o.status !== "EOD_UNPRICED").sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const eodUnpriced = unique.filter((o) => o.status === "EOD_UNPRICED").sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  return (
    <div className="mx-auto max-w-7xl">
      <header className="app-surface mb-6 rounded-2xl p-5 sm:p-6">
        <p className="app-kicker">Monitoring and evidence</p>
        <h1 className="mt-2 text-2xl font-bold sm:text-3xl">Opportunity Journal</h1>
        <p className="mt-2 text-sm text-zinc-400">Open paper opportunities, price freshness and completed outcomes.</p>
      </header>

      <div className="mb-6">
        <ProfileFilterBar basePath="/opportunity-journal" active={filter} />
      </div>

      <dl className="app-surface mb-6 flex flex-wrap gap-x-10 gap-y-3 rounded-2xl px-5 py-4">
        <Cell label="Sessions recorded" value={String(sessions.length)} />
        <Cell label="Last collection (IST)" value={istClock(lastCollect)} />
        <Cell label="Last monitor (IST)" value={istClock(lastMonitor)} />
      </dl>

      <MultiSessionCard summary={multiSummary} />
      {repeats > 0 && (
        <p role="note" className="mb-6 text-sm text-zinc-400">
          Each contract counts once per day (its first signal). {repeats} repeat signal{repeats === 1 ? " is" : "s are"} hidden here; no records were deleted.
        </p>
      )}

      <section className="mb-8">
        <h2 className="mb-3 text-lg font-semibold text-zinc-100">
          Open opportunities <span className="text-sm font-normal text-zinc-500">({open.length})</span>
        </h2>
        {open.length === 0 ? (
          <p className="rounded-lg border border-dashed border-zinc-800 p-6 text-center text-sm text-zinc-500">No open paper opportunities.</p>
        ) : (
          open.map((o) => <OpenCard key={o.id} opp={o} now={now} />)
        )}
      </section>

      <section className="mb-8">
        <h2 className="mb-3 text-lg font-semibold text-zinc-100">
          Completed (priced) <span className="text-sm font-normal text-zinc-500">({completed.length})</span>
        </h2>
        {completed.length === 0 ? (
          <p className="text-sm text-zinc-500">No completed paper trades yet.</p>
        ) : (
          <div className="max-h-[70vh] overflow-auto rounded-2xl border border-zinc-800 bg-zinc-900/60">
            <table className="w-full min-w-215 text-sm tabular-nums">
              <thead className="sticky top-0 z-10 border-b border-zinc-800 bg-zinc-900">
                <tr>
                  <th className={TH}>Date</th>
                  <th className={TH}>Instrument</th>
                  <th className={TH}>Side</th>
                  <th className={`${TH} text-right`}>Entry</th>
                  <th className={`${TH} text-right`}>Exit</th>
                  <th className={TH}>Result</th>
                  <th className={`${TH} text-right`}>R</th>
                  <th className={`${TH} text-right`}>MFE-R</th>
                  <th className={`${TH} text-right`}>MAE-R</th>
                  <th className={`${TH} text-right`}>Duration</th>
                </tr>
              </thead>
              <tbody>
                {completed.map((o) => <CompletedRow key={o.id} opp={o} />)}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <details className="app-surface mb-8 rounded-2xl p-4">
        <summary className="cursor-pointer text-sm font-semibold text-zinc-300">
          EOD unpriced <span className="font-normal text-zinc-500">({eodUnpriced.length}, no verified exit, excluded from win rate)</span>
        </summary>
        {eodUnpriced.length === 0 ? (
          <p className="mt-3 text-sm text-zinc-500">No end-of-day unpriced trades.</p>
        ) : (
          <div className="mt-3 max-h-[70vh] overflow-auto rounded-2xl border border-zinc-800 bg-zinc-900/60">
            <table className="w-full min-w-215 text-sm tabular-nums">
              <tbody>
                {eodUnpriced.map((o) => <CompletedRow key={o.id} opp={o} />)}
              </tbody>
            </table>
          </div>
        )}
      </details>

      <details className="app-surface rounded-2xl p-4">
        <summary className="cursor-pointer text-sm font-semibold text-zinc-300">
          Market session audit log <span className="font-normal text-zinc-500">({sessions.length} sessions)</span>
        </summary>
        {sessions.length === 0 ? (
          <p className="mt-3 text-sm text-zinc-500">No market session records accumulated yet.</p>
        ) : (
          <div className="mt-3 overflow-x-auto">
            <table className="w-full min-w-150 text-xs tabular-nums">
              <thead className="border-b border-zinc-800">
                <tr>
                  <th className={TH}>Session date</th>
                  <th className={TH}>Market</th>
                  <th className={TH}>Auth</th>
                  <th className={`${TH} text-right`}>Collect cycles</th>
                  <th className={`${TH} text-right`}>Monitor cycles</th>
                  <th className={`${TH} text-right`}>Created</th>
                  <th className={`${TH} text-right`}>Duplicates</th>
                  <th className={`${TH} text-right`} title="Cycles that made no Upstox call because the credential did not verify">Auth-skipped</th>
                  <th className={`${TH} text-right`} title="Contracts with no exchange last-trade time that were accepted because their own two-sided book vouched for the quote">No LTT (vouched)</th>
                  <th className={`${TH} text-right`}>Errors</th>
                </tr>
              </thead>
              <tbody>
                {sessions.map((s) => (
                  <tr key={s.sessionDate} className="border-b border-zinc-800/70">
                    <td className="px-2 py-2 font-medium text-zinc-100">{s.sessionDate}</td>
                    <td className="px-2 py-2 text-zinc-300">{s.marketStatus}</td>
                    <td className="px-2 py-2 text-zinc-300">{s.upstoxAuthStatus}</td>
                    <td className="px-2 py-2 text-right font-mono text-zinc-300">{String(s.collectionCycles)}</td>
                    <td className="px-2 py-2 text-right font-mono text-zinc-300">{String(s.monitoringCycles)}</td>
                    <td className="px-2 py-2 text-right font-mono font-semibold text-emerald-400">{String(s.paperOpportunitiesCreated)}</td>
                    <td className="px-2 py-2 text-right font-mono text-zinc-300">{String(s.duplicateOpportunitiesSkipped)}</td>
                    <td className={`px-2 py-2 text-right font-mono ${(s.skippedUnverified ?? 0) > 0 ? "font-semibold text-amber-400" : "text-zinc-300"}`}>{String(s.skippedUnverified ?? 0)}</td>
                    <td className={`px-2 py-2 text-right font-mono ${(s.depthVouchedQuotes ?? 0) > 0 ? "font-semibold text-sky-400" : "text-zinc-300"}`}>{String(s.depthVouchedQuotes ?? 0)}</td>
                    <td className="px-2 py-2 text-right font-mono text-zinc-300">{String((s.sessionErrors ?? []).length)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </details>
    </div>
  );
}
