"use client";
// SIP vs one-time vs SIP + top-up. Backtest replays the selected fund's real NAVs (server side). Projection assumes a CAGR.
// Backtests are pre-tax. Projection shows an LTCG estimate: 12.5% above ₹1.25 lakh of gain, assumed to be a single exit at the horizon.
import { useState } from "react";
import { Card, SectionTitle, Stat, inr, signed } from "@/components/ui";
import { checkProjection, projectOptions, type ProjectionRow, type TopUpMode } from "@/lib/mutualFunds/simulate";
import { pct } from "./FundComparisonTable";

type Mode = "BACKTEST" | "PROJECTION";
type PlanKey = "sip" | "lumpsum" | "sipTopUp";

interface BacktestPlan {
  startDate: string;
  endDate: string;
  invested: number;
  finalValue: number;
  gain: number;
  xirr: number | null;
  purchases: number;
}
interface BacktestResponse {
  schemeName: string;
  years: number;
  results: Record<PlanKey, BacktestPlan | null>;
}

const PLAN_LABEL: Record<PlanKey, string> = { sip: "Monthly SIP", lumpsum: "One-time lumpsum", sipTopUp: "SIP + top-up" };
const PROJECTION_LABEL: Record<ProjectionRow["label"], PlanKey> = { SIP: "sip", LUMPSUM: "lumpsum", SIP_TOPUP: "sipTopUp" };
const toNum = (s: string) => (s.trim() === "" ? 0 : Number(s));

const field = "w-full rounded-md border border-zinc-700 bg-zinc-900 px-2 py-1.5 text-sm text-zinc-100 tabular-nums";
const label = "text-xs font-medium uppercase tracking-wider text-zinc-400";

export function SipLumpsumPanel({ code, fundName }: { code: number | null; fundName: string | null }) {
  const [mode, setMode] = useState<Mode>("BACKTEST");
  const [years, setYears] = useState("5");
  const [sip, setSip] = useState("5000");
  const [lump, setLump] = useState("100000");
  const [topUp, setTopUp] = useState("5000");
  const [topUpMode, setTopUpMode] = useState<TopUpMode>("ANNUAL");
  const [dip, setDip] = useState("5");
  const [projYears, setProjYears] = useState("10");
  const [cagrPct, setCagrPct] = useState("12");
  const [projSip, setProjSip] = useState("10000");
  const [projLump, setProjLump] = useState("0");
  const [projTopUp, setProjTopUp] = useState("0");
  const [backtest, setBacktest] = useState<BacktestResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function runBacktest() {
    if (code === null) return;
    setBusy(true);
    setError(null);
    const params = new URLSearchParams({
      code: String(code), years, sip, lump, topUp, topUpMode, dip, sipDay: "1",
    });
    try {
      const res = await fetch(`/api/mutual-funds?${params}`, { cache: "no-store" });
      const body = (await res.json()) as BacktestResponse & { error?: string };
      if (!res.ok) throw new Error(body.error ?? "backtest failed");
      setBacktest(body);
    } catch (e) {
      setBacktest(null);
      setError(e instanceof Error ? e.message : "backtest failed");
    } finally {
      setBusy(false);
    }
  }

  const projectionInput = {
    years: Math.round(toNum(projYears)),
    expectedCagr: toNum(cagrPct) / 100,
    monthlySip: toNum(projSip),
    lumpsum: toNum(projLump),
    annualTopUp: toNum(projTopUp),
  };
  const projectionProblem = mode === "PROJECTION" ? checkProjection(projectionInput) : null;
  const projectionRows = projectionProblem ? [] : projectOptions(projectionInput);
  const maxFinal = Math.max(1, ...projectionRows.map((r) => r.finalValue));

  return (
    <Card className="p-4">
      <SectionTitle hint="Backtest uses real NAV history. Projection is hypothetical and assumes a steady CAGR.">
        SIP vs one-time vs SIP + top-up
      </SectionTitle>
      <div className="mb-3 flex gap-2" role="tablist" aria-label="Mode">
        {(["BACKTEST", "PROJECTION"] as const).map((m) => (
          <button
            key={m}
            type="button"
            role="tab"
            aria-selected={mode === m}
            onClick={() => setMode(m)}
            className={`min-h-9 rounded-md border px-3 text-sm ${mode === m ? "border-sky-700 bg-sky-950/50 text-sky-100" : "border-zinc-700 text-zinc-300"}`}
          >
            {m === "BACKTEST" ? "Real fund backtest" : "Future projection"}
          </button>
        ))}
      </div>

      {mode === "BACKTEST" ? (
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <label><span className={label}>Window (years)</span>
              <select className={field} value={years} onChange={(e) => setYears(e.target.value)}>
                {["1", "3", "5", "10"].map((y) => <option key={y} value={y}>{y}Y</option>)}
              </select></label>
            <label><span className={label}>Monthly SIP ₹</span><input className={field} inputMode="numeric" value={sip} onChange={(e) => setSip(e.target.value)} /></label>
            <label><span className={label}>Lumpsum ₹</span><input className={field} inputMode="numeric" value={lump} onChange={(e) => setLump(e.target.value)} /></label>
            <label><span className={label}>Top-up ₹</span><input className={field} inputMode="numeric" value={topUp} onChange={(e) => setTopUp(e.target.value)} /></label>
            <label><span className={label}>Top-up when</span>
              <select className={field} value={topUpMode} onChange={(e) => setTopUpMode(e.target.value as TopUpMode)}>
                <option value="UPFRONT">Upfront</option>
                <option value="ANNUAL">Every year</option>
                <option value="DIP">On a NAV dip</option>
                <option value="NONE">Never</option>
              </select></label>
            <label><span className={label}>Dip trigger %</span><input className={field} inputMode="decimal" value={dip} onChange={(e) => setDip(e.target.value)} /></label>
          </div>
          <div className="flex items-center gap-3">
            <button type="button" disabled={code === null || busy} onClick={runBacktest} className="min-h-9 rounded-md border border-sky-700 px-3 text-sm text-sky-100 disabled:opacity-50">
              {busy ? "Running…" : "Run backtest"}
            </button>
            {code === null && <span className="text-sm text-zinc-400">Select a fund to backtest.</span>}
            {fundName && code !== null && <span className="text-sm text-zinc-400">{fundName}</span>}
          </div>
          {error && <div className="text-sm text-red-300">{error}</div>}
          {backtest && <BacktestTable data={backtest} />}
        </div>
      ) : (
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
            <label><span className={label}>Years (1–25)</span><input className={field} inputMode="numeric" value={projYears} onChange={(e) => setProjYears(e.target.value)} /></label>
            <label><span className={label}>Expected CAGR % (8–18)</span><input className={field} inputMode="decimal" value={cagrPct} onChange={(e) => setCagrPct(e.target.value)} /></label>
            <label><span className={label}>Monthly SIP ₹</span><input className={field} inputMode="numeric" value={projSip} onChange={(e) => setProjSip(e.target.value)} /></label>
            <label><span className={label}>Lumpsum ₹</span><input className={field} inputMode="numeric" value={projLump} onChange={(e) => setProjLump(e.target.value)} /></label>
            <label><span className={label}>Yearly top-up ₹</span><input className={field} inputMode="numeric" value={projTopUp} onChange={(e) => setProjTopUp(e.target.value)} /></label>
          </div>
          {projectionProblem && <div className="text-sm text-amber-300">{projectionProblem}</div>}
          {projectionRows.length > 0 && (
            <div className="space-y-3">
              {projectionRows.map((r) => (
                <div key={r.label} className="rounded-lg border border-zinc-800 p-3">
                  <div className="mb-2 text-sm font-semibold text-zinc-200">{PLAN_LABEL[PROJECTION_LABEL[r.label]]}</div>
                  <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
                    <Stat label="Invested" value={inr(r.invested)} />
                    <Stat label="Final value" value={inr(r.finalValue)} />
                    <Stat label="Net profit after LTCG" value={inr(r.netGain)} tone={r.netGain >= 0 ? "bull" : "bear"} sub={`LTCG est. ${inr(r.ltcg)}`} />
                    <Stat label="Net value after LTCG" value={inr(r.netValue)} />
                  </div>
                  <div className="mt-2 h-2 w-full rounded bg-zinc-800" aria-hidden>
                    <div className="h-2 rounded bg-sky-600" style={{ width: `${(r.finalValue / maxFinal) * 100}%` }} />
                  </div>
                </div>
              ))}
              <p className="text-xs text-zinc-500">Projection only: no fund's future return is known. LTCG assumes one exit at the horizon, with the ₹1.25 lakh exemption applied once.</p>
            </div>
          )}
        </div>
      )}
    </Card>
  );
}

function BacktestTable({ data }: { data: BacktestResponse }) {
  const keys = Object.keys(PLAN_LABEL) as PlanKey[];
  return (
    <div className="overflow-x-auto">
      <div className="mb-2 text-xs text-zinc-500">{data.schemeName} · {data.years}-year window</div>
      <table className="w-full min-w-120 text-left text-sm tabular-nums">
        <thead className="text-xs uppercase tracking-wider text-zinc-400">
          <tr>
            <th className="py-2 pr-3 font-medium">Plan</th>
            <th className="py-2 pr-3 text-right font-medium">Invested</th>
            <th className="py-2 pr-3 text-right font-medium">Final value</th>
            <th className="py-2 pr-3 text-right font-medium">Gain</th>
            <th className="py-2 pr-3 text-right font-medium">XIRR</th>
            <th className="py-2 text-right font-medium">Purchases</th>
          </tr>
        </thead>
        <tbody>
          {keys.map((k) => {
            const r = data.results[k];
            return (
              <tr key={k} className="border-t border-zinc-800">
                <td className="py-2 pr-3 font-medium text-zinc-200">{PLAN_LABEL[k]}</td>
                {r ? (
                  <>
                    <td className="py-2 pr-3 text-right">{inr(r.invested)}</td>
                    <td className="py-2 pr-3 text-right">{inr(r.finalValue)}</td>
                    <td className={`py-2 pr-3 text-right ${r.gain >= 0 ? "text-emerald-300" : "text-red-300"}`}>{signed(r.gain, 0)}</td>
                    <td className="py-2 pr-3 text-right">{pct(r.xirr)}</td>
                    <td className="py-2 text-right">{r.purchases}</td>
                  </>
                ) : (
                  <td colSpan={5} className="py-2 text-right text-zinc-500">not entered, or NAV history does not cover this window</td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="mt-2 text-xs text-zinc-500">Pre-tax. Each purchase uses the first NAV on or after its date.</p>
    </div>
  );
}
