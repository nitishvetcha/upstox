"use client";
// Mutual Funds page body: choose up to three funds (curated watchlist or live AMFI search), compare them, then run the SIP panel.
import { useEffect, useState } from "react";
import { Card, SectionTitle } from "@/components/ui";
import { bestRiskAdjusted } from "@/lib/mutualFunds/analytics";
import type { OptionKind } from "@/lib/mutualFunds/alternatives";
import { MF_CATEGORY_LABEL, MF_WATCHLIST, type MfCategory, type MfPlan } from "@/lib/mutualFunds/schemes";
import { expenseDragRows } from "@/lib/mutualFunds/expenseDrag";
import type { FundReport } from "@/lib/mutualFunds/reports";
import { FundComparisonTable } from "./FundComparisonTable";
import { MonthlySpotlight } from "./MonthlySpotlight";
import { SipLumpsumPanel } from "./SipLumpsumPanel";

const MAX_SELECTED = 3;
const CATEGORIES = Object.keys(MF_CATEGORY_LABEL) as MfCategory[];

// Search results arrive ranked by the server: Direct-Growth first.
interface SearchHit {
  schemeCode: number;
  schemeName: string;
  plan: MfPlan;
  option: OptionKind;
}

export function MutualFundsView() {
  const [selected, setSelected] = useState<number[]>([]);
  const [funds, setFunds] = useState<FundReport[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [spotlight, setSpotlight] = useState<{ equity: FundReport | null; conservative: FundReport | null } | null>(null);

  // This month's two picks: one request on load, not polled.
  useEffect(() => {
    let cancelled = false;
    fetch("/api/mutual-funds?spotlight=1", { cache: "no-store" })
      .then(async (res) => (res.ok ? ((await res.json()) as { equity: FundReport | null; conservative: FundReport | null }) : null))
      .then((body) => {
        if (!cancelled && body) setSpotlight(body);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (selected.length === 0) {
      setFunds([]);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    fetch(`/api/mutual-funds?codes=${selected.join(",")}`, { cache: "no-store" })
      .then(async (res) => {
        const body = (await res.json()) as { funds?: FundReport[]; error?: string };
        if (!res.ok || !body.funds) throw new Error(body.error ?? "could not load these funds");
        return body.funds;
      })
      .then((loaded) => {
        if (!cancelled) setFunds(loaded);
      })
      .catch((e: unknown) => {
        if (!cancelled) {
          setFunds([]);
          setError(e instanceof Error ? e.message : "could not load these funds");
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selected]);

  const toggle = (code: number) =>
    setSelected((cur) => (cur.includes(code) ? cur.filter((c) => c !== code) : cur.length < MAX_SELECTED ? [...cur, code] : cur));

  async function search() {
    const term = query.trim();
    if (term.length < 3) {
      setSearchError("Type at least 3 characters.");
      return;
    }
    setSearchError(null);
    try {
      const res = await fetch(`/api/mutual-funds?q=${encodeURIComponent(term)}`, { cache: "no-store" });
      const body = (await res.json()) as { results?: SearchHit[]; error?: string };
      if (!res.ok || !body.results) throw new Error(body.error ?? "search failed");
      setHits(body.results.slice(0, 25));
    } catch (e) {
      setHits([]);
      setSearchError(e instanceof Error ? e.message : "search failed");
    }
  }

  const best = bestRiskAdjusted(funds);
  const full = selected.length >= MAX_SELECTED;

  return (
    <div className="space-y-4">
      {spotlight && <MonthlySpotlight equity={spotlight.equity} conservative={spotlight.conservative} />}
      <Card className="p-4">
        <SectionTitle hint={`Pick up to ${MAX_SELECTED} funds to compare.`}>Choose funds</SectionTitle>
        <div className="space-y-3">
          {CATEGORIES.map((cat) => (
            <div key={cat}>
              <div className="mb-1 text-xs font-medium uppercase tracking-wider text-zinc-400">{MF_CATEGORY_LABEL[cat]}</div>
              <div className="flex flex-wrap gap-2">
                {MF_WATCHLIST.filter((f) => f.category === cat).map((f) => {
                  const on = selected.includes(f.code);
                  return (
                    <button
                      key={f.code}
                      type="button"
                      aria-pressed={on}
                      disabled={!on && full}
                      onClick={() => toggle(f.code)}
                      className={`min-h-9 rounded-md border px-3 text-left text-xs disabled:opacity-40 ${on ? "border-sky-700 bg-sky-950/50 text-sky-100" : "border-zinc-700 text-zinc-300"}`}
                    >
                      {f.name}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-2">
          <input
            className="min-h-9 min-w-64 flex-1 rounded-md border border-zinc-700 bg-zinc-900 px-3 text-sm text-zinc-100"
            placeholder="Search any AMFI scheme, e.g. parag parikh flexi"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void search();
            }}
            aria-label="Search mutual fund schemes"
          />
          <button type="button" onClick={() => void search()} className="min-h-9 rounded-md border border-zinc-700 px-3 text-sm text-zinc-200">
            Search
          </button>
        </div>
        {searchError && <div className="mt-2 text-sm text-amber-300">{searchError}</div>}
        {hits.length > 0 && (
          <ul className="mt-3 divide-y divide-zinc-800 rounded-md border border-zinc-800 text-sm">
            {hits.map((h) => {
              const on = selected.includes(h.schemeCode);
              return (
                <li key={h.schemeCode} className="flex items-center justify-between gap-3 px-3 py-2">
                  <span className="min-w-0 text-zinc-200">
                    {h.schemeName}
                    <span className={`ml-2 text-xs ${h.plan === "DIRECT" ? "text-emerald-300" : h.plan === "REGULAR" ? "text-amber-300" : "text-zinc-400"}`}>
                      {h.plan === "DIRECT" ? "Direct" : h.plan === "REGULAR" ? "Regular" : "Plan unknown"} · {h.option === "GROWTH" ? "Growth" : "IDCW"}
                    </span>
                  </span>
                  <button
                    type="button"
                    disabled={!on && full}
                    onClick={() => toggle(h.schemeCode)}
                    className="min-h-8 shrink-0 rounded-md border border-zinc-700 px-2 text-xs text-zinc-200 disabled:opacity-40"
                  >
                    {on ? "Remove" : "Add"}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </Card>

      {loading && <div className="text-sm text-zinc-400">Loading NAV history…</div>}
      {error && <div className="text-sm text-red-300">{error}</div>}
      {!loading && !error && funds.length > 0 && <FundComparisonTable funds={funds} bestCode={best} />}
      {!error && funds.length === 0 && !loading && <div className="text-sm text-zinc-400">Select a fund to see its history.</div>}

      <SipLumpsumPanel
        code={selected[0] ?? null}
        fundName={funds[0]?.schemeName ?? null}
        category={funds[0]?.category ?? null}
        cagr3y={funds[0]?.cagr3y ?? null}
        expenseDrag={funds[0] ? expenseDragRows(funds[0]) : []}
      />
    </div>
  );
}
