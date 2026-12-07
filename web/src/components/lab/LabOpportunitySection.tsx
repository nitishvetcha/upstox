import { listPaperOpportunities, isFixture, type PaperOpportunity } from "@/lib/services/paperOpportunityStore";
import { isLabProfile, labRuleSummary, profileOf } from "@/lib/lab/profiles";
import { breakdownText, candleCutoffNote, chartModel, gradeText, recordBadge, scanStatusText, sizingText, type ProfileFilter } from "@/lib/lab/present";
import { lastLabScan } from "@/lib/lab/scanStatus";
import { numText } from "@/lib/displayNumbers";
import { LabIntradayChart } from "./LabIntradayChart";

const MAX_CARDS = 20;

// Lab recommendations, newest first: one card per signal with its profile badge, rule summary and expandable chart.
// Exec-v1 records never appear here.
export function LabOpportunitySection({ filter }: { filter: ProfileFilter }) {
  const records = listPaperOpportunities().filter(
    (o) => !isFixture(o) && isLabProfile(profileOf(o)) && (filter === "all" || profileOf(o) === filter),
  );
  const newest = [...records].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, MAX_CARDS);
  const count = records.length > MAX_CARDS ? `newest ${MAX_CARDS} of ${records.length}` : String(records.length);
  // The 5m section says why it is quiet after its 13:30 IST entry cutoff; active trades are still managed.
  const cutoffNote = filter === "all" || filter === "lab-candle-5m" ? candleCutoffNote(new Date()) : null;
  return (
    <section aria-label="Strategy Lab recommendations" className="space-y-4">
      <h2 className="text-lg font-semibold text-zinc-100">
        Strategy Lab recommendations <span className="text-sm font-normal text-zinc-500">({count})</span>
      </h2>
      <p className="text-xs text-zinc-500">{scanStatusText(lastLabScan())}</p>
      {cutoffNote && <p role="status" className="rounded-lg border border-amber-700/50 bg-amber-950/30 px-3 py-2 text-sm text-amber-200">{cutoffNote}</p>}
      {newest.length === 0 ? (
        <p className="text-sm text-zinc-500">No lab signals recorded yet.</p>
      ) : (
        newest.map((o) => <LabCard key={o.id} opp={o} />)
      )}
    </section>
  );
}

// A premium in rupees, or a dash when it is missing.
const rupees = (n: number | null | undefined) => (typeof n === "number" && Number.isFinite(n) ? `₹${numText(n)}` : "—");

// IST clock time for an ISO timestamp, or a dash when it cannot be read.
const istClock = (iso: string) => {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? `${new Date(t).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour12: false })} IST` : "—";
};

function statusLabel(opp: PaperOpportunity): string {
  if (opp.status === "OPEN" && !opp.openedPaperTradeId && opp.lastOpenAttempt) return "WATCH / NOT OPENED";
  return opp.status.replace(/_/g, " ");
}

function LabCard({ opp }: { opp: PaperOpportunity }) {
  const badge = recordBadge(opp) ?? "Strategy Lab";
  const label = opp.optionType ? `${opp.underlying} ${opp.strike} ${opp.optionType}` : (opp.symbol ?? opp.underlying);
  const profile = profileOf(opp);
  if (!isLabProfile(profile)) return null;
  const side = opp.direction === "BULLISH" ? "LONG" : "SHORT";
  return (
    <article className="rounded-2xl border border-sky-900/60 bg-zinc-950/40 p-5">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <span className="font-semibold text-zinc-100">{label}</span>{" "}
          <span className="text-xs text-zinc-400">{side}</span>
        </div>
        <div className="flex flex-wrap gap-2">
          <span className="rounded bg-sky-500/15 px-2 py-0.5 text-xs font-semibold text-sky-200">{badge}</span>
          {/* Still OPEN with no linked trade after an open attempt: the signal was refused, not held as a paper position. */}
          <span className="rounded bg-zinc-800 px-2 py-0.5 text-xs text-zinc-300">{statusLabel(opp)}</span>
        </div>
      </header>
      <dl className="mt-3 grid grid-cols-2 gap-2 text-sm text-zinc-300 sm:grid-cols-4">
        <div><dt className="text-xs text-zinc-500">Premium entry</dt><dd className="font-medium">{rupees(opp.entry)}</dd></div>
        <div><dt className="text-xs text-zinc-500">Premium stop</dt><dd className="font-medium">{rupees(opp.stop)}</dd></div>
        <div><dt className="text-xs text-zinc-500">Premium T1</dt><dd className="font-medium">{rupees(opp.target1)}</dd></div>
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
        <LabIntradayChart model={chartModel(opp.labMeta, side, badge)} />
      )}
    </article>
  );
}
