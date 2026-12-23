// Page lives at /scan (not /recommendations) because /recommendations
// is the existing operator analysis section. See navigation.ts.
import Link from "next/link";
import { CandidateCard, CandidateRow, MarketWindowPanel } from "@/components/recommendations/CandidateViews";
import { LiveDiagnosticsCard } from "@/components/recommendations/LiveDiagnosticsCard";
import { loadDepthHealth } from "@/lib/overview/depthHealth";
import { buildOverviewSummary } from "@/lib/overview/summary";
import { filterCandidates, PROVISIONAL_PRIME_NOTE, toGraded } from "@/lib/recommendations/candidates";
import { loadLiveCandidates, withLiveQuote } from "@/lib/recommendations/liveCandidates";
import { getPaperTradingEngine } from "@/lib/services/paperStore";
import { dailyRiskWithManual } from "@/lib/execution/guardState";
import { getAccessToken } from "@/lib/services/upstoxAuth";
import { fetchOptionLtps, type LtpFetchResult } from "@/lib/services/liveOptionLtp";
import { TradeReadinessBanner } from "@/components/TradeReadinessBanner";
import { bannerServerInputs, worstEligibleQuoteAge } from "@/lib/services/readinessInputs";
import { boundedAwait } from "@/lib/boundedAwait";

export const dynamic = "force-dynamic";

export default async function RecommendationsPage({ searchParams }: { searchParams: Promise<{ debug?: string; perfect?: string }> }) {
  const sp = await searchParams;
  const perfect = sp.perfect === "1";
  const debug = sp.debug === "1";
  const now = new Date();
  // Fresh option LTPs for the candidates, one batched read. No session or a failed read leaves liveLtp null: the card waits.
  const rows = loadLiveCandidates(now);
  const keys = rows.flatMap((c) => (c.instrumentKey ? [c.instrumentKey] : []));
  // Bounded: the page used to wait on the token read and the LTP batch with no limit, which kept the loading
  // skeleton on screen after the market closed. Past the bound, the table renders and the quote shows as waiting.
  const token = keys.length ? await boundedAwait(getAccessToken().catch(() => null), 2_500, null) : null;
  const live: LtpFetchResult = keys.length === 0
    ? { quotes: new Map(), error: null }
    : token
      ? await boundedAwait(fetchOptionLtps(token, keys), 4_500, { quotes: new Map(), error: "Live quote read timed out" })
      : { quotes: new Map(), error: "Live LTP unavailable: no connected Upstox session" };
  const at = new Date().toISOString();
  const all = rows.map((c) => toGraded(withLiveQuote(c, live.quotes, at)));
  const lockedOut = dailyRiskWithManual(getPaperTradingEngine().getTrades(), now)?.lockedOut ?? null;
  const shown = filterCandidates(all, { perfect });
  const prime = shown.filter((c) => c.fillGrade === "Prime");
  const standard = shown.filter((c) => c.fillGrade === "Standard");
  const rejected = all.filter((c) => c.fillGrade === "Rejected");
  // Lane timing needs no store reads, so this stays on the config.
  const lanes = buildOverviewSummary({ now: new Date(), openPositions: 0, readiness: null }).lanes;
  // Debug only: the operator's E2E check reads depth flow from this card.
  const depth = debug ? await loadDepthHealth() : null;

  return (
    <div className="space-y-6">
      <TradeReadinessBanner
        {...(await bannerServerInputs(now))}
        dailyLossCapHit={Boolean(lockedOut)}
        worstQuoteAgeSeconds={worstEligibleQuoteAge(shown, new Date())}
      />
      <p className="text-xs text-zinc-500">Source: paper_opportunities (exec-v1.2, today IST).</p>

      <h1 className="text-2xl font-semibold tracking-tight text-zinc-50">Live Scan</h1>

      {live.error && (
        <p className="rounded border border-sky-500/40 bg-sky-500/10 px-3 py-2 text-xs text-sky-200">
          {live.error}. Candidates wait (NOT ACTIONABLE), none reads BUY.
        </p>
      )}

      <MarketWindowPanel lanes={lanes} />

      {depth && <LiveDiagnosticsCard initial={depth} />}

      <nav className="flex flex-wrap gap-4 text-sm">
        <Link className="text-sky-300 hover:underline" href={perfect ? "/scan" : "/scan?perfect=1"}>
          {perfect ? "Show all grades" : "Perfect only (A+ and Prime)"}
        </Link>
        <Link className="text-zinc-400 hover:underline" href={debug ? "/scan" : "/scan?debug=1"}>
          {debug ? "Hide rejected" : "Show rejected (debug)"}
        </Link>
      </nav>

      {prime.length === 0 && standard.length === 0 && (
        <p className="rounded border border-zinc-700 px-3 py-3 text-sm text-zinc-300">
          No candidate passes the fill gates right now. Nothing is recommended.
        </p>
      )}

      <details open className="space-y-3">
        <summary className="cursor-pointer text-sm font-semibold text-zinc-100">Prime ({prime.length})</summary>
        <p className="text-xs text-zinc-500">{PROVISIONAL_PRIME_NOTE}</p>
        {prime.map((c) => <CandidateCard key={c.id} c={c} lockedOut={lockedOut} now={now} />)}
      </details>

      <details open>
        <summary className="cursor-pointer text-sm font-semibold text-zinc-100">Standard ({standard.length})</summary>
        <div className="mt-2">{standard.map((c) => <CandidateRow key={c.id} c={c} lockedOut={lockedOut} now={now} />)}</div>
      </details>

      {debug && (
        <details open>
          <summary className="cursor-pointer text-sm font-semibold text-zinc-400">Rejected ({rejected.length})</summary>
          <ul className="mt-2 space-y-1 font-mono text-xs text-zinc-400">
            {rejected.map((c) => <li key={c.id}>{c.symbol} {c.strike} {c.optionType}: {c.fillReason}</li>)}
          </ul>
        </details>
      )}
    </div>
  );
}
