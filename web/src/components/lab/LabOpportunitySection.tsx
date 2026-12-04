import { listPaperOpportunities, isFixture, type PaperOpportunity } from "@/lib/services/paperOpportunityStore";
import { isLabProfile, labRuleSummary, profileOf } from "@/lib/lab/profiles";
import { chartModel, recordBadge, type ProfileFilter } from "@/lib/lab/present";
import { LabIntradayChart } from "./LabIntradayChart";

const MAX_CARDS = 20;

// Lab recommendations, newest first: one card per signal with its profile badge, rule summary and expandable chart.
// Exec-v1 records never appear here.
export function LabOpportunitySection({ filter }: { filter: ProfileFilter }) {
  const records = listPaperOpportunities().filter(
    (o) => !isFixture(o) && isLabProfile(profileOf(o)) && (filter === "all" || profileOf(o) === filter),
  );
  const newest = [...records].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, MAX_CARDS);
  return (
    <section aria-label="Strategy Lab recommendations" className="space-y-4">
      <h2 className="text-lg font-semibold text-zinc-100">
        Strategy Lab recommendations <span className="text-sm font-normal text-zinc-500">({records.length})</span>
      </h2>
      {newest.length === 0 ? (
        <p className="text-sm text-zinc-500">No lab signals recorded yet.</p>
      ) : (
        newest.map((o) => <LabCard key={o.id} opp={o} />)
      )}
    </section>
  );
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
          <span className="text-xs text-zinc-400">{opp.direction}</span>
        </div>
        <div className="flex flex-wrap gap-2">
          <span className="rounded bg-sky-500/15 px-2 py-0.5 text-xs font-semibold text-sky-200">{badge}</span>
          <span className="rounded bg-zinc-800 px-2 py-0.5 text-xs text-zinc-300">{opp.status.replace(/_/g, " ")}</span>
        </div>
      </header>
      <dl className="mt-3 grid grid-cols-2 gap-2 text-sm text-zinc-300 sm:grid-cols-4">
        <div>Premium entry: <span className="font-medium">₹{opp.entry}</span></div>
        <div>Premium stop: <span className="font-medium">₹{opp.stop}</span></div>
        <div>Premium T1: <span className="font-medium">₹{opp.target1}</span></div>
        <div>Signal: <span className="font-medium">{new Date(opp.createdAt).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata" })}</span></div>
      </dl>
      <p className="mt-2 text-xs text-zinc-500">{labRuleSummary(profile)}</p>
      {opp.labMeta && (
        <LabIntradayChart model={chartModel(opp.labMeta, side, badge)} />
      )}
    </article>
  );
}
