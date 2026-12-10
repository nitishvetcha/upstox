"use client";
// Investment plan builder for the selected fund. Up to three editable plans (one-time, SIP, SIP with extra top-ups) are
// compared over the fund's real NAV history (1, 3, 5, 10 years) or as a forward estimate (1-25 years at an assumed CAGR).
// History is one server request per change; the estimate is computed here and never leaves the page.
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Card, num, SectionTitle, signed } from "@/components/ui";
import {
  afterLtcg,
  checkScenarios,
  MAX_FUTURE_YEARS,
  MAX_SCENARIOS,
  projectScenario,
  type MutualFundScenario,
  type ScenarioResult,
  type ScenarioTopUpMode,
  type SipFrequency,
  type TopUp,
} from "@/lib/mutualFunds/scenario";
import type { TerDrag } from "@/lib/mutualFunds/expenseDrag";
import { pct } from "./FundComparisonTable";
import { FundRuleNotes, NavCutoffNote } from "./FundNotes";

type Mode = "HISTORY" | "FUTURE";
interface HistoryResponse {
  schemeName: string;
  horizons: number[];
  results: Record<string, Record<string, ScenarioResult | null>>;
}

const NA = "n/a";
const rupees = (n: number) => `₹${num(n, 0)}`; // whole rupees: plan amounts and corpus figures
const field = "w-full rounded-md border border-zinc-700 bg-zinc-900 px-2 py-1.5 text-sm text-zinc-100 tabular-nums";
const label = "text-xs font-medium uppercase tracking-wider text-zinc-400";
const FREQUENCY_LABEL: Record<SipFrequency, string> = { MONTHLY: "Monthly", WEEKLY: "Weekly", QUARTERLY: "Quarterly" };
const FREQUENCY_SHORT: Record<SipFrequency, string> = { MONTHLY: "mo", WEEKLY: "wk", QUARTERLY: "qtr" };
const TOPUP_LABEL: Record<ScenarioTopUpMode, string> = { UPFRONT: "Upfront", ANNUAL: "Every year", YEAR_N: "In year N", DIP_5PCT: "On 5% NAV dip" };
const PRESETS: { label: string; build: (id: string) => MutualFundScenario }[] = [
  { label: "₹5k/mo SIP", build: (id) => ({ id, type: "SIP", sipAmount: 5000, frequency: "MONTHLY", annualStepUpPct: 0 }) },
  { label: "₹10k SIP + 10% step-up", build: (id) => ({ id, type: "SIP", sipAmount: 10000, frequency: "MONTHLY", annualStepUpPct: 10 }) },
  { label: "₹1L one-time", build: (id) => ({ id, type: "ONE_TIME", lumpsumAmount: 100000 }) },
  {
    label: "₹10k SIP + ₹50k yearly top-up",
    build: (id) => ({ id, type: "SIP_WITH_TOPUP", sipAmount: 10000, frequency: "MONTHLY", annualStepUpPct: 0, topUps: [{ id: `${id}t`, mode: "ANNUAL", amount: 50000 }] }),
  },
];

const toNumber = (raw: string) => {
  const n = Number(raw.replace(/,/g, ""));
  return raw.trim() === "" || !Number.isFinite(n) ? 0 : n;
};

function planLabel(s: MutualFundScenario): string {
  if (s.type === "ONE_TIME") return `${rupees(s.lumpsumAmount)} one-time`;
  const sip = `${rupees(s.sipAmount)}/${FREQUENCY_SHORT[s.frequency]} SIP`;
  const step = s.annualStepUpPct > 0 ? ` +${s.annualStepUpPct}% step-up` : "";
  if (s.type === "SIP") return sip + step;
  return `${sip}${step} + ${s.topUps.length} top-up${s.topUps.length === 1 ? "" : "s"}`;
}

// Switches a plan's type and keeps the amounts that still apply.
function withType(s: MutualFundScenario, type: MutualFundScenario["type"]): MutualFundScenario {
  if (type === "ONE_TIME") return { id: s.id, type, lumpsumAmount: s.type === "ONE_TIME" ? s.lumpsumAmount : 100000 };
  const sip = s.type === "ONE_TIME"
    ? { id: s.id, sipAmount: 10000, frequency: "MONTHLY" as SipFrequency, annualStepUpPct: 0 }
    : { id: s.id, sipAmount: s.sipAmount, frequency: s.frequency, annualStepUpPct: s.annualStepUpPct };
  return type === "SIP" ? { ...sip, type } : { ...sip, type, topUps: s.type === "SIP_WITH_TOPUP" ? s.topUps : [] };
}

// Index of the plan with the highest final value, when at least two plans have one.
function bestIndex(cells: (ScenarioResult | null)[]): number {
  const valued = cells.flatMap((c, i) => (c ? [{ i, v: c.finalValue }] : []));
  if (valued.length < 2) return -1;
  return valued.reduce((a, b) => (b.v > a.v ? b : a)).i;
}

export function SipLumpsumPanel({
  code,
  fundName,
  cagr3y,
  category = null,
  now,
  expenseDrag = [],
}: {
  code: number | null;
  fundName: string | null;
  cagr3y: number | null;
  category?: string | null;
  now?: Date; // for tests; the page reads the clock
  expenseDrag?: TerDrag[]; // Direct-vs-Regular drag for the selected fund; empty when its TERs are not loaded
}) {
  const nextId = useRef(3); // "p1" and "p2" are the default plans
  const newId = () => `p${nextId.current++}`;
  const [plans, setPlans] = useState<MutualFundScenario[]>(() => [
    { id: "p1", type: "ONE_TIME", lumpsumAmount: 100000 },
    { id: "p2", type: "SIP", sipAmount: 10000, frequency: "MONTHLY", annualStepUpPct: 0 },
  ]);
  const [mode, setMode] = useState<Mode>("HISTORY");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [history, setHistory] = useState<HistoryResponse | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [futureYears, setFutureYears] = useState(10);
  const [futureCagrPct, setFutureCagrPct] = useState(12);
  const [showLtcg, setShowLtcg] = useState(true);

  const planProblem = checkScenarios(plans);
  const futureProblem = !Number.isInteger(futureYears) || futureYears < 1 || futureYears > MAX_FUTURE_YEARS
    ? `years must be 1 to ${MAX_FUTURE_YEARS}`
    : !(futureCagrPct >= 0 && futureCagrPct <= 30) ? "expected CAGR must be 0% to 30%" : null;

  // One request per change, after a short pause so typing does not send a request per keystroke.
  useEffect(() => {
    if (mode !== "HISTORY" || code === null || planProblem) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      setBusy(true);
      setHistoryError(null);
      try {
        const res = await fetch("/api/mutual-funds", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ code, scenarios: plans }),
          cache: "no-store",
        });
        const body = (await res.json()) as HistoryResponse & { error?: string };
        if (!res.ok) throw new Error(body.error ?? "history is unavailable");
        if (!cancelled) setHistory(body);
      } catch (e) {
        if (!cancelled) {
          setHistory(null);
          setHistoryError(e instanceof Error ? e.message : "history is unavailable");
        }
      } finally {
        if (!cancelled) setBusy(false);
      }
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      setBusy(false);
    };
  }, [mode, code, plans, planProblem]);

  const futureRows = useMemo(
    () => (futureProblem ? [] : plans.map((s) => projectScenario(s, futureYears, futureCagrPct / 100))),
    [plans, futureYears, futureCagrPct, futureProblem],
  );

  const update = (next: MutualFundScenario) => setPlans((ps) => ps.map((p) => (p.id === next.id ? next : p)));
  const add = (build: (id: string) => MutualFundScenario) => {
    const id = newId();
    setPlans((ps) => (ps.length < MAX_SCENARIOS ? [...ps, build(id)] : ps));
  };
  const remove = (id: string) => {
    setPlans((ps) => (ps.length > 1 ? ps.filter((p) => p.id !== id) : ps));
    if (editingId === id) setEditingId(null);
  };
  const full = plans.length >= MAX_SCENARIOS;

  return (
    <Card className="p-4">
      <SectionTitle hint="Compare up to three plans. History replays the fund's real NAVs; the estimate assumes a steady CAGR.">
        Investment plans
      </SectionTitle>
      {expenseDrag.length > 0 && (
        <div className="mb-3 rounded-md border border-zinc-800 bg-zinc-950/60 p-3 text-xs text-zinc-300" aria-label="Expense drag">
          <div className="text-[11px] text-zinc-500">Direct vs Regular, lumpsum ₹1,00,000 (what the Regular TER costs)</div>
          <ul className="mt-1 space-y-0.5">
            {expenseDrag.map((d) => (
              <li key={d.years}>
                {d.years} years: Direct {rupees(d.directValue)} vs Regular {rupees(d.regularValue)}, <span className="text-amber-300">{rupees(d.dragRs)} ({pct(d.dragPct, 2)}) lost to the higher TER</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="mb-3 flex gap-2" role="tablist" aria-label="Mode">
        {(["HISTORY", "FUTURE"] as const).map((m) => (
          <button
            key={m}
            type="button"
            role="tab"
            aria-selected={mode === m}
            onClick={() => setMode(m)}
            className={`min-h-9 rounded-md border px-3 text-sm ${mode === m ? "border-sky-700 bg-sky-950/50 text-sky-100" : "border-zinc-700 text-zinc-300"}`}
          >
            {m === "HISTORY" ? "Real fund NAV history" : "Future estimate"}
          </button>
        ))}
      </div>
      <NavCutoffNote now={now} />

      <div className="mb-3 flex flex-wrap gap-2">
        {PRESETS.map((p) => (
          <button
            key={p.label}
            type="button"
            disabled={full}
            onClick={() => add(p.build)}
            className="min-h-8 rounded-full border border-zinc-700 px-3 text-xs text-zinc-300 disabled:opacity-40"
          >
            {p.label}
          </button>
        ))}
      </div>

      <div className="grid gap-3 md:grid-cols-3">
        {plans.map((p) => (
          <div key={p.id} className="rounded-lg border border-zinc-800 p-3">
            <div className="flex items-start justify-between gap-2">
              <div className="text-sm font-semibold text-zinc-200">{planLabel(p)}</div>
              <div className="flex shrink-0 gap-2">
                <button type="button" onClick={() => setEditingId(editingId === p.id ? null : p.id)} className="min-h-8 rounded-md border border-zinc-700 px-2 text-xs text-zinc-200">
                  {editingId === p.id ? "Done" : "Edit"}
                </button>
                <button type="button" disabled={plans.length === 1} onClick={() => remove(p.id)} aria-label={`Remove ${planLabel(p)}`} className="min-h-8 rounded-md border border-zinc-700 px-2 text-xs text-zinc-300 disabled:opacity-40">
                  Remove
                </button>
              </div>
            </div>
            {editingId === p.id && <PlanEditor plan={p} onChange={update} newId={newId} />}
          </div>
        ))}
        {!full && (
          <button type="button" onClick={() => add((id) => ({ id, type: "SIP", sipAmount: 10000, frequency: "MONTHLY", annualStepUpPct: 0 }))} className="min-h-24 rounded-lg border border-dashed border-zinc-700 text-sm text-zinc-300">
            + Add Plan
          </button>
        )}
      </div>
      {full && <p className="mt-2 text-xs text-zinc-500">Up to {MAX_SCENARIOS} plans. Remove one to add another.</p>}
      {planProblem && <div className="mt-3 text-sm text-amber-300">{planProblem}</div>}

      {mode === "HISTORY" ? (
        <div className="mt-4 space-y-3">
          <div className="flex items-center gap-3 text-sm text-zinc-400">
            {code === null && <span>Select a fund to compare plans.</span>}
            {code !== null && fundName && <span>{fundName}</span>}
            {busy && <span>Updating…</span>}
          </div>
          {historyError && <div className="text-sm text-red-300">{historyError}</div>}
          {history && !planProblem && (
            <Grid
              headers={plans.map(planLabel)}
              groups={history.horizons.map((y) => {
                const cells = plans.map((p) => history.results[p.id]?.[String(y)] ?? null);
                return { title: `${y}-year window`, rows: resultRows(cells, bestIndex(cells)) };
              })}
            />
          )}
          {history && <p className="text-xs text-zinc-500">Pre-tax. Each purchase uses the first NAV on or after its date, as if placed before the 15:00 IST cut-off. Windows the history does not cover show n/a.</p>}
        </div>
      ) : (
        <div className="mt-4 space-y-3">
          <div className="grid grid-cols-2 items-end gap-3 md:grid-cols-4">
            <label><span className={label}>Years (1–{MAX_FUTURE_YEARS})</span>
              <input className={field} inputMode="numeric" aria-label="Estimate years" value={String(futureYears)} onChange={(e) => setFutureYears(toNumber(e.target.value))} /></label>
            <label><span className={label}>Expected CAGR %</span>
              <input className={field} inputMode="decimal" aria-label="Expected CAGR" value={String(futureCagrPct)} onChange={(e) => setFutureCagrPct(toNumber(e.target.value))} /></label>
            <div className="flex flex-col gap-2 text-sm text-zinc-300">
              {cagr3y !== null && (
                <button type="button" onClick={() => setFutureCagrPct(Math.round(cagr3y * 1000) / 10)} className="min-h-9 rounded-md border border-zinc-700 px-2">
                  Use fund&apos;s 3Y CAGR ({pct(cagr3y, 1)})
                </button>
              )}
            </div>
            <label className="flex items-center gap-2 text-sm text-zinc-300">
              <input type="checkbox" aria-label="Show LTCG estimate" checked={showLtcg} onChange={(e) => setShowLtcg(e.target.checked)} />
              Show LTCG estimate
            </label>
          </div>
          {futureProblem && <div className="text-sm text-amber-300">{futureProblem}</div>}
          {!futureProblem && !planProblem && (
            <Grid
              headers={plans.map(planLabel)}
              groups={[{ title: `${futureYears}-year estimate at ${futureCagrPct}% a year`, rows: futureRowsFor(futureRows, showLtcg) }]}
            />
          )}
          <p className="text-xs text-zinc-500">Projection only: no fund&apos;s future return is known. LTCG assumes one exit at the horizon, with the ₹1.25 lakh exemption applied once.</p>
        </div>
      )}
      {code !== null && fundName && <FundRuleNotes category={category} name={fundName} expenseRatioLoaded={expenseDrag.length > 0} />}
    </Card>
  );
}

// The plan's fields, shown under its card while it is being edited.
function PlanEditor({ plan, onChange, newId }: { plan: MutualFundScenario; onChange: (p: MutualFundScenario) => void; newId: () => string }) {
  const sip = plan.type === "ONE_TIME" ? null : plan;
  const withTopUps = plan.type === "SIP_WITH_TOPUP" ? plan : null;
  return (
    <div className="mt-3 space-y-3">
      <div className="grid grid-cols-2 gap-3">
        <label><span className={label}>Plan type</span>
          <select className={field} aria-label="Plan type" value={plan.type} onChange={(e) => onChange(withType(plan, e.target.value as MutualFundScenario["type"]))}>
            <option value="ONE_TIME">One-time lumpsum</option>
            <option value="SIP">SIP</option>
            <option value="SIP_WITH_TOPUP">SIP + extra top-ups</option>
          </select></label>
        <label><span className={label}>{plan.type === "ONE_TIME" ? "Lumpsum ₹" : "SIP amount ₹"}</span>
          <input
            className={field}
            inputMode="numeric"
            aria-label="Amount"
            value={String(plan.type === "ONE_TIME" ? plan.lumpsumAmount : plan.sipAmount)}
            onChange={(e) => onChange(plan.type === "ONE_TIME" ? { ...plan, lumpsumAmount: toNumber(e.target.value) } : { ...plan, sipAmount: toNumber(e.target.value) })}
          /></label>
      </div>
      {sip && (
        <div className="grid grid-cols-2 gap-3">
          <label><span className={label}>Frequency</span>
            <select className={field} aria-label="Frequency" value={sip.frequency} onChange={(e) => onChange({ ...sip, frequency: e.target.value as SipFrequency })}>
              {(Object.keys(FREQUENCY_LABEL) as SipFrequency[]).map((f) => <option key={f} value={f}>{FREQUENCY_LABEL[f]}</option>)}
            </select></label>
          <label><span className={label}>Annual step-up %</span>
            <input className={field} inputMode="decimal" aria-label="Annual step-up" value={String(sip.annualStepUpPct)} onChange={(e) => onChange({ ...sip, annualStepUpPct: toNumber(e.target.value) })} /></label>
        </div>
      )}
      {withTopUps && <TopUpEditor topUps={withTopUps.topUps} newId={newId} onChange={(topUps) => onChange({ ...withTopUps, topUps })} />}
    </div>
  );
}

function TopUpEditor({ topUps, onChange, newId }: { topUps: TopUp[]; onChange: (next: TopUp[]) => void; newId: () => string }) {
  const replace = (next: TopUp) => onChange(topUps.map((t) => (t.id === next.id ? next : t)));
  return (
    <div className="space-y-2">
      <div className={label}>Extra top-ups</div>
      {topUps.length === 0 && <div className="text-xs text-zinc-500">No top-ups yet.</div>}
      {topUps.map((t) => (
        <div key={t.id} className="grid grid-cols-[1.4fr_1fr_0.6fr_auto] items-end gap-2">
          <select className={field} aria-label="Top-up timing" value={t.mode} onChange={(e) => {
            const mode = e.target.value as ScenarioTopUpMode;
            const next: TopUp = { id: t.id, mode, amount: t.amount };
            if (mode === "YEAR_N") next.year = t.year ?? 2;
            replace(next);
          }}>
            {(Object.keys(TOPUP_LABEL) as ScenarioTopUpMode[]).map((m) => <option key={m} value={m}>{TOPUP_LABEL[m]}</option>)}
          </select>
          <input className={field} inputMode="numeric" aria-label="Top-up amount" value={String(t.amount)} onChange={(e) => replace({ ...t, amount: toNumber(e.target.value) })} />
          {t.mode === "YEAR_N" ? (
            <input className={field} inputMode="numeric" aria-label="Top-up year" value={String(t.year ?? 2)} onChange={(e) => replace({ ...t, year: toNumber(e.target.value) })} />
          ) : (
            <span />
          )}
          <button type="button" aria-label="Remove top-up" onClick={() => onChange(topUps.filter((x) => x.id !== t.id))} className="min-h-9 rounded-md border border-zinc-700 px-2 text-xs text-zinc-300">Remove</button>
        </div>
      ))}
      <div className="flex items-center justify-between gap-2">
        <button type="button" onClick={() => onChange([...topUps, { id: newId(), mode: "ANNUAL", amount: 10000 }])} className="min-h-9 rounded-md border border-zinc-700 px-3 text-xs text-zinc-200">
          + Add top-up
        </button>
        <span className="text-xs text-zinc-500">A year outside the window is not counted.</span>
      </div>
    </div>
  );
}

interface Row { label: string; cells: ReactNode[]; best?: number }
interface Group { title: string; rows: Row[] }

const naCell = (c: ScenarioResult | null, render: (r: ScenarioResult) => ReactNode): ReactNode => (c ? render(c) : NA);

// Rows for one window: gross value (with the highest-corpus flag), invested, gain, XIRR.
function resultRows(cells: (ScenarioResult | null)[], best: number): Row[] {
  return [
    { label: "Gross value", cells: cells.map((c) => naCell(c, (r) => rupees(r.finalValue))), best },
    { label: "Total invested", cells: cells.map((c) => naCell(c, (r) => rupees(r.invested))) },
    { label: "Gain", cells: cells.map((c) => naCell(c, (r) => <span className={r.gain >= 0 ? "text-emerald-300" : "text-red-300"}>{signed(r.gain, 0)} ({pct(r.gainPct)})</span>)) },
    { label: "XIRR", cells: cells.map((c) => naCell(c, (r) => pct(r.xirr))) },
  ];
}

// Rows for the forward estimate, with the LTCG estimate when it is switched on.
function futureRowsFor(rows: (ScenarioResult | null)[], ltcg: boolean): Row[] {
  const base = resultRows(rows, bestIndex(rows));
  if (!ltcg) return base;
  return [
    ...base,
    { label: "LTCG estimate", cells: rows.map((c) => naCell(c, (r) => rupees(afterLtcg(r).ltcg))) },
    { label: "Net value after LTCG", cells: rows.map((c) => naCell(c, (r) => rupees(afterLtcg(r).netValue))) },
  ];
}

// Plans as columns; each group is a window or estimate, with its metric rows.
function Grid({ headers, groups }: { headers: string[]; groups: Group[] }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-120 text-left text-sm tabular-nums">
        <thead className="text-xs uppercase tracking-wider text-zinc-400">
          <tr>
            <th className="py-2 pr-3 font-medium">Horizon</th>
            <th className="py-2 pr-3 font-medium">Metric</th>
            {headers.map((h, i) => <th key={i} className="py-2 pr-3 text-right font-medium">{h}</th>)}
          </tr>
        </thead>
        <tbody>
          {groups.map((g) => g.rows.map((r, i) => (
            <tr key={`${g.title}-${r.label}`} className="border-t border-zinc-800">
              {i === 0 && <th rowSpan={g.rows.length} scope="rowgroup" className="py-2 pr-3 text-left align-top font-medium text-zinc-200">{g.title}</th>}
              <td className="py-2 pr-3 text-zinc-400">{r.label}</td>
              {r.cells.map((c, j) => (
                <td key={j} className="py-2 pr-3 text-right">
                  {c}
                  {r.best === j && <span className="ml-2 rounded bg-emerald-950 px-1.5 py-0.5 text-xs text-emerald-200">Highest corpus</span>}
                </td>
              ))}
            </tr>
          )))}
        </tbody>
      </table>
    </div>
  );
}
