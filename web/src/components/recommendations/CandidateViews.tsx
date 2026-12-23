import type { GradedCandidate } from "@/lib/recommendations/candidates";
import type { FillGrade } from "@/lib/recommendations/grade";
import { actionVerdict, type ActionVerdict } from "@/lib/recommendations/actionVerdict";
import { entryTimeBlock, scanAgeBlock } from "@/lib/recommendations/entryGate";
import { labCardMoney } from "@/lib/lab/cardMoney";
import { rationaleLine, tradingDaysUntil } from "@/lib/recommendations/rationale";
import { istToday } from "@/lib/time";
import type { LaneCard } from "@/lib/overview/summary";
import { formatCountdown } from "@/lib/countdown";

// Three grade colours only: green, blue, amber. Neutral zinc for anything that is not a grade.
const CONVICTION_TONE: Record<string, string> = { "A+": "bg-emerald-500/15 text-emerald-300", A: "bg-sky-500/15 text-sky-300" };
const FILL_TONE: Record<FillGrade, string> = { Prime: "bg-emerald-500/15 text-emerald-300", Standard: "bg-sky-500/15 text-sky-300", Rejected: "bg-zinc-700/40 text-zinc-300" };
const VERDICT_TONE: Record<ActionVerdict["tone"], string> = {
  green: "border-emerald-600/60 bg-emerald-500/15 text-emerald-100",
  blue: "border-sky-600/60 bg-sky-500/15 text-sky-100",
  yellow: "border-amber-600/60 bg-amber-500/15 text-amber-100",
  red: "border-red-600/60 bg-red-500/15 text-red-100",
  grey: "border-zinc-600 bg-zinc-700/40 text-zinc-100",
};

// Full-width verdict line: the first thing a card shows. The state comes from actionVerdict (pure, shared with Telegram).
export function VerdictLine({ verdict }: { verdict: ActionVerdict }) {
  return (
    <div role="status" data-verdict={verdict.state} className={`rounded-md border px-3 py-2 text-sm font-semibold ${VERDICT_TONE[verdict.tone]}`}>
      <span>{verdict.headline}</span>
      <span className="block text-xs font-normal opacity-80">{verdict.reason}</span>
    </div>
  );
}

export function GradeBadges({ grade, fillGrade }: { grade: string; fillGrade: FillGrade }) {
  const conviction = CONVICTION_TONE[grade] ?? "bg-amber-500/15 text-amber-300";
  return (
    <span className="flex flex-wrap items-center gap-2 text-xs">
      <span className={`rounded px-2 py-0.5 font-medium ${conviction}`}>{grade}</span>
      <span className="text-zinc-500">·</span>
      <span className={`rounded px-2 py-0.5 font-medium ${FILL_TONE[fillGrade]}`}>{fillGrade}</span>
    </span>
  );
}

// Max Entry is the ceiling from the card's own entry/stop/T1 and lot. No lot or no live LTP leaves it null, so the verdict
// waits (NO LIVE PRICE) rather than reading BUY on a guess.
export function candidateMaxEntry(c: GradedCandidate): number | null {
  if (c.lotSize == null) return null;
  return labCardMoney({ entry: c.entry, stop: c.stop, target1: c.t1, lotSize: c.lotSize }).maxEntry;
}

// Deterministic one-liner under the card. Trend and RVOL are not in the candidate payload, so they read n/a.
export function candidateRationale(c: GradedCandidate, now: Date): string {
  const money = labCardMoney({ entry: c.entry, stop: c.stop, target1: c.t1, lotSize: c.lotSize });
  const netRr = money.netAtTarget1 !== null && money.netAtStop !== null && money.netAtStop < 0 ? money.netAtTarget1 / -money.netAtStop : null;
  return rationaleLine({
    conviction: c.grade,
    fill: c.fillGrade,
    spreadPct: c.entry_spread_pct,
    quoteAgeMs: c.entry_quote_age_ms,
    netRr,
    dte: c.expiry ? tradingDaysUntil(istToday(now), c.expiry) : null,
    rvol: null,
    trendAligned: null,
  });
}

export function candidateVerdict(c: GradedCandidate, lockedOut: boolean | null, now?: Date): ActionVerdict {
  return actionVerdict({
    lane: "EXEC_V1",
    underlying: c.symbol,
    conviction: c.grade,
    fill: c.fillGrade,
    ltp: c.liveLtp ?? null,
    maxEntry: candidateMaxEntry(c),
    lockedOut,
    gateBlock: now ? entryTimeBlock("EXEC_V1", c.expiry, now) ?? scanAgeBlock(c.createdAt, now) : null,
  });
}

// lockedOut: the daily loss lockout from the ledger (null when unknown).
export function CandidateCard({ c, lockedOut = null, now }: { c: GradedCandidate; lockedOut?: boolean | null; now?: Date }) {
  const verdict = candidateVerdict(c, lockedOut, now);
  const maxEntry = candidateMaxEntry(c);
  return (
    <article className="rounded-lg border border-zinc-800 p-4">
      <VerdictLine verdict={verdict} />
      <header className="mt-3 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-base font-semibold text-zinc-50">{c.symbol} {c.strike} {c.optionType}</h3>
        <GradeBadges grade={c.grade} fillGrade={c.fillGrade} />
      </header>
      <dl className="mt-3 grid grid-cols-3 gap-3 font-mono text-sm text-zinc-200">
        <div><dt className="text-xs text-zinc-500">Entry</dt><dd>{c.entry}</dd></div>
        <div><dt className="text-xs text-zinc-500">Stop</dt><dd>{c.stop}</dd></div>
        <div><dt className="text-xs text-zinc-500">T1</dt><dd>{c.t1}</dd></div>
        <div><dt className="text-xs text-zinc-500">Max entry</dt><dd>{maxEntry === null ? "n/a" : maxEntry.toFixed(2)}</dd></div>
        <div><dt className="text-xs text-zinc-500">Live LTP</dt><dd>{c.liveLtp == null ? "n/a" : c.liveLtp.toFixed(2)}</dd></div>
      </dl>
      <p className="mt-3 text-xs text-zinc-300">{candidateRationale(c, new Date())}</p>
      <p className="mt-1 text-xs text-zinc-400">{c.fillReason}</p>
      <p className="mt-1 text-xs text-zinc-500">Lane {c.lane}</p>
    </article>
  );
}

export function CandidateRow({ c, lockedOut = null, now }: { c: GradedCandidate; lockedOut?: boolean | null; now?: Date }) {
  const verdict = candidateVerdict(c, lockedOut, now);
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 py-2 text-sm">
      <span className="font-medium text-zinc-100">{c.symbol} {c.strike} {c.optionType}</span>
      <span className="font-mono text-zinc-300">{c.entry} / {c.stop} / {c.t1}</span>
      <GradeBadges grade={c.grade} fillGrade={c.fillGrade} />
      <span data-verdict={verdict.state} className={`rounded border px-2 py-0.5 text-xs font-semibold ${VERDICT_TONE[verdict.tone]}`}>{verdict.headline}</span>
    </div>
  );
}

export function MarketWindowPanel({ lanes }: { lanes: LaneCard[] }) {
  return (
    <section className="rounded-lg border border-zinc-800 p-4">
      <h2 className="text-sm font-semibold text-zinc-100">When to check the market</h2>
      <ul className="mt-2 space-y-2 text-sm">
        {lanes.map((l) => (
          <li key={l.lane} className="flex flex-wrap items-baseline justify-between gap-2">
            <span>
              <span className="font-medium text-zinc-100">{l.lane}</span>
              {l.versionBadge && <span className="ml-2 rounded border border-zinc-700 px-1.5 py-0.5 text-xs text-zinc-400">{l.versionBadge}</span>}
              <span className="block text-xs text-zinc-500">{l.whenToCheck}</span>
            </span>
            <span className="text-xs text-zinc-300">{l.state}{l.state === "CLOSED" ? "" : ` · last entry in ${formatCountdown(l.msUntilLastEntry)}`}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
