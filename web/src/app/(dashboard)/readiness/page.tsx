"use client";

import { useEffect, useState } from "react";
import type { StrategyReadinessReport } from "@/lib/services/strategyReadiness";
import type { McxContractHealth } from "@/lib/services/mcxContractHealth";
import type { LabComparisonRow, LossClusterRow } from "@/lib/lab/comparison";
import type { RunnerScorecard } from "@/lib/lab/runnerScorecard";
import { numText } from "@/lib/displayNumbers";
import { breakerLine, grossToNetText, persistenceLine, type HealthLine } from "@/lib/paperHealth";
import { execV1ScanText, type ExecV1ScanDay } from "@/lib/lab/scanStatus";

type Payload = {
  generatedAt: string;
  requirements: { minimumCompletedTrades: number; minimumProfitFactor: number; maximumDrawdownR: number; setupQuarantineTrades?: number };
  gate?: { entries: "ACTIVE" | "PAUSED" | "IDLE"; eventRisk: string; line: string };
  strategies: StrategyReadinessReport[];
  labComparison?: LabComparisonRow[];
  lossClusters?: LossClusterRow[];
  runnerScorecard?: RunnerScorecard;
  mcxContractHealth: McxContractHealth[];
  disclaimer: string;
  collectorFilterVersion?: string;
  ledger?: { closedTrades: number; grossPnL: number; totalCosts: number; netPnL: number };
  persistence?: { cloudConfigured: boolean; issue: string | null; restoreBlock: string | null };
  breaker?: { status: string; isTradeAllowed: boolean; activeReasons: string[] };
  execV1Scan?: ExecV1ScanDay | null;
  execution?: { mode: { ok: true; mode: string } | { ok: false; reason: string }; guard: { allowed: boolean; lockedOut: boolean; reasons: string[] }; telemetry: { orders: number; simulated: number; rejected: number; blocked: number; medianSlippageBps: number | null } };
  ivpTelemetry?: { index: string; sessionsCollected: number; required: number; currentAtmIv: number | null; ivp: number | null; reason: string | null }[];
};

const tone = (value: string) => value === "PAPER_EVIDENCE_SUFFICIENT" || value === "READY_FOR_LIVE_CHECK" || value === "LIVE_VERIFIED"
  ? "border-emerald-700/60 bg-emerald-950/30 text-emerald-300"
  : value === "HOLD" || value === "EXPIRY_UNCONFIGURED"
  ? "border-amber-700/60 bg-amber-950/30 text-amber-300"
  : "border-red-800/60 bg-red-950/30 text-red-300";

// A whole number or a win rate as text; a missing value reads "—", never "NaN" or "undefined".
const HEALTH_TONE: Record<HealthLine["tone"], string> = {
  ok: "border-emerald-800/60 bg-emerald-950/30 text-emerald-300",
  warn: "border-amber-700/60 bg-amber-950/30 text-amber-200",
  bad: "border-red-800/60 bg-red-950/30 text-red-300",
};

const plain = (n: number | null | undefined) => (typeof n === "number" && Number.isFinite(n) ? String(n) : "—");
const pct = (n: number | null | undefined) => (typeof n === "number" && Number.isFinite(n) ? `${Math.round(n * 100)}%` : "—");

// Execution readiness: the mode is fail closed, the guard is today's paper book, and the telemetry is today's simulated orders.
function ExecutionCard({ execution }: { execution: NonNullable<Payload["execution"]> }) {
  const { mode, guard, telemetry } = execution;
  return (
    <section aria-label="Execution readiness" className="rounded-xl border border-zinc-800 bg-zinc-900 p-3 text-xs">
      <p className="mb-2 font-semibold text-zinc-300">Execution <span className="font-normal text-zinc-500">· simulated only · no broker orders can be sent from this build</span></p>
      <ul className="grid gap-2 md:grid-cols-3">
        <li className="rounded border border-zinc-800 bg-zinc-950/60 px-2 py-1.5">
          <span className="text-zinc-500">Mode</span>
          <p className="font-mono text-zinc-200">{mode.ok ? mode.mode : "REFUSED"}</p>
          {!mode.ok && <p className="text-red-300">{mode.reason}</p>}
        </li>
        <li className={`rounded border px-2 py-1.5 ${guard.allowed ? "border-emerald-800/60 bg-emerald-950/30" : "border-red-800/60 bg-red-950/30"}`}>
          <span className="text-zinc-500">Entry guard</span>
          <p className="font-mono text-zinc-200">{guard.allowed ? "OPEN for new entries" : guard.lockedOut ? "LOCKED OUT" : "ENTRIES BLOCKED"}</p>
          {guard.reasons.map((r) => <p key={r} className="text-zinc-400">{r}</p>)}
        </li>
        <li className="rounded border border-zinc-800 bg-zinc-950/60 px-2 py-1.5">
          <span className="text-zinc-500">Simulated orders today</span>
          <p className="font-mono text-zinc-200">{telemetry.orders} · filled {telemetry.simulated} · rejected {telemetry.rejected} · guard-blocked {telemetry.blocked}</p>
          <p className="font-mono text-zinc-400">Median slippage vs expected limit: {telemetry.medianSlippageBps !== null ? `${telemetry.medianSlippageBps} bps` : "—"}</p>
        </li>
      </ul>
      <p className="mt-2 text-zinc-500">Exchange-side stop-loss orders are not built. They would need an order endpoint, which SAFETY-02 forbids in this build.</p>
    </section>
  );
}

// IV percentile warm-up. Exec-V1 grading does not read these values yet: its ivPercentile stays null.
function IvpPanel({ rows }: { rows: NonNullable<Payload["ivpTelemetry"]> }) {
  return (
    <section aria-label="IV percentile warm-up" className="rounded-xl border border-zinc-800 bg-zinc-900 p-3 text-xs">
      <p className="mb-2 font-semibold text-zinc-300">IV percentile (IVP) warm-up <span className="font-normal text-zinc-500">· Exec-V1 grading still uses no IVP</span></p>
      <ul className="grid gap-2 sm:grid-cols-3 md:grid-cols-5">
        {rows.map((row) => (
          <li key={row.index} className="rounded border border-zinc-800 bg-zinc-950/60 px-2 py-1.5">
            <span className="font-semibold text-zinc-200">{row.index}</span>
            <span className="ml-2 font-mono text-zinc-400">{row.sessionsCollected} / {row.required} sessions collected</span>
            <p className="mt-0.5 font-mono text-zinc-300">{row.ivp !== null ? `IVP ${row.ivp} · ATM IV ${row.currentAtmIv}` : `IVP warming up${row.currentAtmIv !== null ? ` · ATM IV today ${row.currentAtmIv}` : ""}`}</p>
          </li>
        ))}
      </ul>
    </section>
  );
}

const rupees = (n: number | null) => (n === null ? "—" : `${n < 0 ? "−" : ""}₹${Math.abs(Math.round(n)).toLocaleString("en-IN")}`);
const RUNNER_STATUS: Record<RunnerScorecard["status"], { text: string; tone: string }> = {
  COLLECTING: { text: "TOO EARLY TO JUDGE", tone: HEALTH_TONE.warn },
  PASS: { text: "PASSED PAPER TEST", tone: HEALTH_TONE.ok },
  FAIL: { text: "FAILED PAPER TEST", tone: HEALTH_TONE.bad },
};

function RunnerScorecardCard({ card }: { card: RunnerScorecard }) {
  const status = RUNNER_STATUS[card.status];
  const won = (n: number | null) => (n === null ? "—" : `₹${n.toFixed(2)}`);
  return (
    <section aria-label="Option Runner scorecard" className="rounded-xl border border-zinc-800 bg-zinc-900 p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <h2 className="font-semibold text-zinc-100">Option Runner scorecard</h2>
        <span className={`rounded border px-2 py-1 text-xs font-semibold ${status.tone}`}>{status.text}</span>
      </div>
      <dl className="mt-3 grid grid-cols-2 gap-3 text-sm md:grid-cols-4">
        <div><dt className="text-xs text-zinc-500">Closed trades</dt><dd className="font-mono text-zinc-100">{card.trades} of {card.required}</dd></div>
        <div><dt className="text-xs text-zinc-500">Won per ₹1 lost (needs ₹{card.minProfitFactor.toFixed(2)})</dt><dd className="font-mono text-zinc-100">{won(card.profitFactor)}</dd></div>
        <div><dt className="text-xs text-zinc-500">Net after costs</dt><dd className="font-mono text-zinc-100">{rupees(card.netPnl)}</dd></div>
        <div><dt className="text-xs text-zinc-500">Net without best 5 (needs above ₹0)</dt><dd className="font-mono text-zinc-100">{rupees(card.netWithoutBest)}</dd></div>
      </dl>
      <p className="mt-3 text-xs text-zinc-400">Counts trades entered from 24 Dec 2026, each contract once a day. The verdict uses the first {card.required} only. A pass is paper evidence, not a promise of profit.</p>
      <p className="mt-1 text-xs text-zinc-500">Open now {card.open} · repeats not counted {card.repeats} · closed but unusable {card.unusable}</p>
      <p className="mt-1 text-xs text-zinc-500">Before the test (reference only): {card.before.trades} trades · {won(card.before.profitFactor)} won per ₹1 lost · net {rupees(card.before.netPnl)}</p>
    </section>
  );
}

const MCX_LANES: string[] = ["MCX_CRUDEOIL", "MCX_NATURALGAS", "MCX_GOLDM", "MCX_SILVERM"];

function StrategyCard({ strategy, requirements }: { strategy: StrategyReadinessReport; requirements: Payload["requirements"] }) {
  return <article key={strategy.strategy} className="flex flex-col rounded-xl border border-zinc-800 bg-zinc-900 p-4">
        <div className="flex items-start justify-between gap-3">
          <h2 className="font-semibold text-zinc-100">{strategy.strategy.replace(/_/g, " ")}</h2>
          <span className={`shrink-0 rounded border px-2 py-1 text-xs font-semibold ${tone(strategy.verdict)}`}>{strategy.verdict.replace(/_/g, " ")}</span>
        </div>
        <dl className="mt-4 grid grid-cols-3 gap-2 text-sm">
          <div><dt className="text-zinc-500">Trades</dt><dd className="font-mono text-zinc-100">{plain(strategy.completedTrades)}</dd></div>
          <div><dt className="text-zinc-500">Net R</dt><dd className="font-mono text-zinc-100">{numText(strategy.netR)}</dd></div>
          <div><dt className="text-zinc-500">Profit factor</dt><dd className="font-mono text-zinc-100">{numText(strategy.profitFactor)}</dd></div>
        </dl>
        <p className="mt-3 text-xs text-zinc-400">Costed ledger: <span className="font-mono text-zinc-200">{plain(strategy.costedLedgerRecords)}</span> <span className="text-zinc-500">(needs {plain(requirements.setupQuarantineTrades ?? 30)}/setup to unlock readiness)</span></p>
        {strategy.blockers.length > 0 && <ul className="mt-3 list-disc space-y-1 pl-5 text-xs text-amber-200">{strategy.blockers.map((blocker) => <li key={blocker}>{blocker}</li>)}</ul>}
        <p className="mt-auto pt-3 text-xs text-zinc-400">{strategy.nextRequirement}</p>
        <details className="mt-3 border-t border-zinc-800 pt-2 text-xs text-zinc-500">
          <summary className="cursor-pointer hover:text-zinc-300">Ledger detail</summary>
          <p className="mt-2">Drawdown {numText(strategy.maxDrawdownR)}R · regimes {strategy.distinctRegimes.join(", ") || "none"} · costed ledger trades {plain(strategy.costedLedgerRecords)} · quarantined outcomes {plain(strategy.quarantinedTrades)} · excluded records {plain(strategy.excludedRecords)}</p>
          <p className="mt-1">Excluded: {Object.entries(strategy.exclusionReasons ?? {}).filter(([, n]) => n > 0).map(([k, n]) => `${k} ${n}`).join(" · ") || "none"}</p>
          {strategy.setups.length > 0 && <div className="mt-3 overflow-x-auto"><table className="w-full text-left text-xs tabular-nums"><thead className="text-zinc-500"><tr><th className="py-1">Setup</th><th>Trades</th><th>Net R</th><th>PF</th><th>Status</th></tr></thead><tbody>{strategy.setups.map((setup) => <tr key={setup.setup} className="border-t border-zinc-800"><td className="py-1.5">{setup.setup}</td><td>{plain(setup.completedTrades)}</td><td>{numText(setup.netR)}</td><td>{numText(setup.profitFactor)}</td><td>{setup.status.replace(/_/g, " ")}</td></tr>)}</tbody></table></div>}
        </details>
      </article>;
}

export default function ReadinessPage() {
  const [data, setData] = useState<Payload | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    fetch("/api/readiness/paper").then(async (response) => {
      const body = await response.json().catch(() => null);
      if (!response.ok) throw new Error(body?.error ?? `Readiness report unavailable (HTTP ${response.status})`);
      return body as Payload;
    }).then(setData).catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)));
  }, []);

  if (error) return <p className="text-red-300">{error}</p>;
  if (!data) return <p className="text-zinc-400">Loading live-paper readiness…</p>;
  // Exec-V1 is options-only, so the stock card would always read 0: it stays in the API payload, off this grid.
  const visible = data.strategies.filter((strategy) => strategy.strategy !== "EQUITY_STOCKS");
  const core = visible.filter((strategy) => !MCX_LANES.includes(strategy.strategy));
  const mcx = visible.filter((strategy) => MCX_LANES.includes(strategy.strategy));
  const mcxActive = mcx.some((strategy) => (strategy.completedTrades ?? 0) > 0);
  return <div className="mx-auto max-w-6xl space-y-6 text-zinc-200">
    <header>
      <p className="text-xs font-semibold uppercase tracking-widest text-sky-400">Validation control room</p>
      <h1 className="mt-1 text-2xl font-bold text-zinc-100">Strategy Readiness</h1>
      <p className="mt-2 max-w-3xl text-sm text-zinc-400">{data.disclaimer}</p>
      {data.gate && <p className={`mt-3 rounded-lg border px-3 py-2 font-mono text-xs ${data.gate.entries === "PAUSED" ? "border-amber-700/60 bg-amber-950/30 text-amber-200" : "border-zinc-800 bg-zinc-900 text-zinc-300"}`}>{data.gate.line}</p>}
    </header>

    <dl className="flex flex-wrap gap-x-8 gap-y-2 rounded-xl border border-zinc-800 bg-zinc-900 px-4 py-3 text-sm">
      <div><dt className="text-xs text-zinc-500">Live-paper trades required</dt><dd className="font-semibold text-zinc-100">{plain(data.requirements.minimumCompletedTrades)}</dd></div>
      <div><dt className="text-xs text-zinc-500">Minimum profit factor</dt><dd className="font-semibold text-zinc-100">{numText(data.requirements.minimumProfitFactor)}</dd></div>
      <div><dt className="text-xs text-zinc-500">Maximum drawdown</dt><dd className="font-semibold text-zinc-100">{`${plain(data.requirements.maximumDrawdownR)}R`}</dd></div>
    </dl>
    {data.persistence && data.breaker && (
      <section aria-label="Ledger health" className="space-y-2">
        <ul className="grid gap-2 md:grid-cols-2">
          {[persistenceLine(data.persistence), breakerLine(data.breaker, "Exec-V1 breaker")].map((line) => (
            <li key={line.text} className={`rounded-lg border px-3 py-2 text-xs ${HEALTH_TONE[line.tone]}`}>{line.text}</li>
          ))}
        </ul>
        {data.ledger && (
          <p className="text-xs text-zinc-400">Exec-V1 money after charges, {data.ledger.closedTrades} closed trades: <span className="font-mono text-zinc-200">{grossToNetText(data.ledger)}</span></p>
        )}
      </section>
    )}
    {data.collectorFilterVersion && (
      <details className="text-xs text-zinc-500">
        <summary className="cursor-pointer hover:text-zinc-300">About the collector filter</summary>
        <p className="mt-1">Collector filter version: <span className="font-mono text-zinc-300">{data.collectorFilterVersion}</span>. Trades opened under a different version are separated when reviewing results.</p>
      </details>
    )}

    {data.runnerScorecard && <RunnerScorecardCard card={data.runnerScorecard} />}

    <section aria-label="Exec-V1 option lanes" className="space-y-2">
      <p className="text-xs text-zinc-400">{execV1ScanText(data.execV1Scan, new Date())}</p>
      {data.execution && <ExecutionCard execution={data.execution} />}
      <IvpPanel rows={data.ivpTelemetry ?? []} />
      <div className="grid items-stretch gap-3 md:grid-cols-2">
        {core.map((strategy) => <StrategyCard key={strategy.strategy} strategy={strategy} requirements={data.requirements} />)}
      </div>
    </section>

    <details open={mcxActive} className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4">
      <summary className="cursor-pointer text-sm font-semibold text-zinc-200 hover:text-zinc-100">MCX Options Readiness (Optional){mcxActive ? " · trades recorded" : ""}</summary>
      <div className="mt-3 grid items-stretch gap-3 md:grid-cols-2">
        {mcx.map((strategy) => <StrategyCard key={strategy.strategy} strategy={strategy} requirements={data.requirements} />)}
      </div>
    </details>

    <section>
      <h2 className="mb-1 text-lg font-semibold text-zinc-100">Strategy Lab Comparison</h2>
      <p className="mb-3 text-xs text-zinc-500">Paper-only research profiles, kept out of the exec-v1 cards above. Not evidence for real-money trading.</p>
      <div className="max-h-[70vh] overflow-auto rounded-xl border border-zinc-800 bg-zinc-900 p-4">
        <table className="w-full min-w-180 text-left text-sm tabular-nums">
          <thead className="sticky top-0 z-10 bg-zinc-900 text-xs text-zinc-500"><tr>{["Profile", "Verdict", "Signals", "Open", "Closed", "Costed", "Net R", "Avg R / trade", "Win rate", "PF", "Rules", "Excluded"].map((h) => <th key={h} className="whitespace-nowrap px-3 py-2 text-left font-medium">{h}</th>)}</tr></thead>
          <tbody>{(data.labComparison ?? []).map((row) => <tr key={row.profile} className="border-t border-zinc-800 align-top"><td className="whitespace-nowrap px-3 py-2 font-medium text-zinc-100">{row.label}</td><td className="px-3 py-2 text-xs text-zinc-300">{row.verdict}</td><td className="whitespace-nowrap px-3 py-2">{plain(row.signals)}</td><td className="whitespace-nowrap px-3 py-2">{plain(row.openTrades)}</td><td className="whitespace-nowrap px-3 py-2">{plain(row.closedTrades)}</td><td className="whitespace-nowrap px-3 py-2">{plain(row.costedTrades)}</td><td className="whitespace-nowrap px-3 py-2 font-mono">{numText(row.netR)}</td><td className="whitespace-nowrap px-3 py-2 font-mono">{numText(row.avgR)}</td><td className="whitespace-nowrap px-3 py-2">{pct(row.winRate)}</td><td className="whitespace-nowrap px-3 py-2 font-mono">{numText(row.profitFactor)}</td><td className="px-3 py-2 text-xs text-zinc-400">{row.rules}</td><td className="px-3 py-2 text-xs text-zinc-500">{Object.entries(row.excluded).map(([k, n]) => `${k} ${n}`).join(" · ") || "none"}</td></tr>)}</tbody>
        </table>
      </div>
    </section>

    <section>
      <h2 className="mb-1 text-lg font-semibold text-zinc-100">Where paper trades make and lose money</h2>
      <p className="mb-3 text-xs text-zinc-500">Every closed paper option trade, all lanes, in ₹ after charges. A group that keeps losing over many trades is a case to block, then test the block only on new days.</p>
      {(data.lossClusters ?? []).length === 0 ? <p className="text-sm text-zinc-400">No closed paper option trades yet.</p> : (
        <div className="overflow-auto rounded-xl border border-zinc-800 bg-zinc-900 p-4">
          <table className="w-full min-w-120 text-left text-sm tabular-nums">
            <thead className="text-xs text-zinc-500"><tr>{["Group", "Case", "Trades", "Wins", "Net ₹"].map((h) => <th key={h} className="px-3 py-2 font-medium">{h}</th>)}</tr></thead>
            <tbody>{(data.lossClusters ?? []).map((r) => <tr key={r.group + r.bucket} className="border-t border-zinc-800"><td className="px-3 py-2 text-zinc-400">{r.group}</td><td className="px-3 py-2 text-zinc-100">{r.bucket}</td><td className="px-3 py-2">{plain(r.trades)}</td><td className="px-3 py-2">{plain(r.wins)}</td><td className={`px-3 py-2 font-mono ${r.netRupees < 0 ? "text-red-400" : "text-emerald-400"}`}>{numText(r.netRupees)}</td></tr>)}</tbody>
          </table>
        </div>
      )}
    </section>

    <section><h2 className="mb-3 text-lg font-semibold text-zinc-100">MCX Contract Health</h2><div className="grid gap-3 md:grid-cols-2">{data.mcxContractHealth.map((contract) => <article key={contract.underlying} className="rounded-xl border border-zinc-800 bg-zinc-900 p-4"><div className="flex justify-between gap-2"><h3 className="font-semibold">{contract.underlying.toUpperCase()}</h3><span className={`rounded border px-2 py-1 text-xs ${tone(contract.status)}`}>{contract.status.replace(/_/g, " ")}</span></div><p className="mt-2 font-mono text-xs text-zinc-400">{contract.instrumentKey}{contract.configuredExpiry ? ` · Exp: ${contract.configuredExpiry}` : ""}</p><p className="mt-2 text-sm text-zinc-300">{contract.message}</p></article>)}</div></section>
  </div>;
}
