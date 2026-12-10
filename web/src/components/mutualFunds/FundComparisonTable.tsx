// Side-by-side comparison of up to three funds, then per-category detail cards: NAV, year-by-year returns, gross growth,
// reasons and any better alternative. Figures come from lib/mutualFunds; nothing is recomputed here.
import { Badge, Card, SectionTitle, num } from "@/components/ui";
import { pairOverlap } from "@/lib/mutualFunds/analytics";
import { OVERLAP_FLAG_PCT } from "@/lib/mutualFunds/holdings";
import { expenseDragRows } from "@/lib/mutualFunds/expenseDrag";
import type { FundReport } from "@/lib/mutualFunds/reports";
import { FundRuleNotes } from "./FundNotes";

// Fractions in, percentages out. A missing figure shows as "—", never NaN.
export const pct = (v: number | null | undefined, d = 2) => (typeof v === "number" && Number.isFinite(v) ? `${num(v * 100, d)}%` : "—");

export function categoryName(category: string | null): string {
  if (!category) return "Category not listed";
  return category.replace(/^Equity Scheme - /, "").replace(/^Hybrid Scheme - /, "").replace(/^Other Scheme - /, "");
}

const inr = (v: number | null | undefined) => (typeof v === "number" && Number.isFinite(v) ? `₹${Math.round(v).toLocaleString("en-IN")}` : "—");

function Comparison({ funds, bestCode }: { funds: FundReport[]; bestCode: number | null }) {
  const best = bestCode === null ? null : funds.find((f) => f.schemeCode === bestCode) ?? null;
  return (
    <>
      {best && (
        <div className="mb-3 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-sm text-emerald-300">
          <span className="font-semibold">Best Risk-Adjusted Pick:</span> {best.schemeName} · Consistency {best.consistencyScore}/100
        </div>
      )}
      <div className="overflow-x-auto">
        <table className="w-full min-w-160 text-left text-sm tabular-nums">
          <thead className="text-xs uppercase tracking-wider text-zinc-400">
            <tr>
              <th className="py-2 pr-3 font-medium">Fund</th>
              <th className="py-2 pr-3 font-medium">Plan</th>
              <th className="py-2 pr-3 text-right font-medium">Latest NAV</th>
              <th className="py-2 pr-3 text-right font-medium">1Y CAGR</th>
              <th className="py-2 pr-3 text-right font-medium">3Y CAGR</th>
              <th className="py-2 pr-3 text-right font-medium">5Y CAGR</th>
              <th className="py-2 pr-3 text-right font-medium">3Y rolling avg</th>
              <th className="py-2 pr-3 text-right font-medium">5Y rolling median</th>
              <th className="py-2 pr-3 text-right font-medium" title="Share of rolling windows whose CAGR beat the category median on the same end dates">Beats category</th>
              <th className="py-2 pr-3 text-right font-medium" title="Trailing 3 years: excess CAGR over 6% per unit of downside risk">Sortino (3Y)</th>
              <th className="py-2 pr-3 text-right font-medium">Max drawdown</th>
              <th className="py-2 text-right font-medium">Consistency</th>
            </tr>
          </thead>
          <tbody>
            {funds.map((f) => {
              const isBest = f.schemeCode === bestCode;
              return (
                <tr key={f.schemeCode} className={`border-t border-zinc-800 ${isBest ? "bg-emerald-500/5" : ""}`}>
                  <td className="py-2 pr-3">
                    <div className="font-medium text-zinc-100">{f.schemeName}</div>
                    <div className="text-xs text-zinc-500">{categoryName(f.category)} · {f.historyYears.toFixed(1)} years of NAVs</div>
                  </td>
                  <td className="py-2 pr-3">
                    {f.plan === "DIRECT" ? <Badge tone="bull">Direct</Badge> : f.plan === "REGULAR" ? <Badge tone="warn">Regular</Badge> : <Badge tone="neutral">Plan unknown</Badge>}
                    {f.plan === "REGULAR" && <div className="mt-1 max-w-48 text-xs text-amber-300">Regular plan: higher expense drag than Direct.</div>}
                  </td>
                  <td className="py-2 pr-3 text-right">
                    {f.latestNav !== null ? num(f.latestNav, 4) : "—"}
                    <div className="text-xs text-zinc-500">{f.latestNavDate ?? "no NAV"}</div>
                  </td>
                  <td className="py-2 pr-3 text-right">{pct(f.cagr1y)}</td>
                  <td className="py-2 pr-3 text-right">{pct(f.cagr3y)}</td>
                  <td className="py-2 pr-3 text-right">{pct(f.cagr5y)}</td>
                  <td className="py-2 pr-3 text-right">
                    {f.rolling3y ? `${pct(f.rolling3y.avg)}` : "—"}
                    {f.rolling3y && <div className="text-xs text-zinc-500">{pct(f.rolling3y.min)} to {pct(f.rolling3y.max)}</div>}
                  </td>
                  <td className="py-2 pr-3 text-right">
                    {f.rolling5y ? pct(f.rolling5y.median) : "—"}
                    {f.rolling5y && <div className="text-xs text-zinc-500">{pct(f.rolling5y.min)} to {pct(f.rolling5y.max)}</div>}
                  </td>
                  <td className="py-2 pr-3 text-right">
                    {`3Y ${pct(f.categoryBeat?.threeYear)}`}
                    <div className="text-xs text-zinc-500">{`5Y ${pct(f.categoryBeat?.fiveYear)}`}</div>
                  </td>
                  <td className="py-2 pr-3 text-right">{f.sortino === null ? "—" : num(f.sortino, 2)}</td>
                  <td className="py-2 pr-3 text-right text-red-300">{pct(f.maxDrawdown)}</td>
                  <td className="py-2 text-right font-semibold text-zinc-100" title="Equal thirds: positive 3-year windows, risk-adjusted return, and drawdown resilience">
                    {f.consistencyScore ?? "—"}
                    {f.consistencyScore === null && <div className="text-xs font-normal text-zinc-500">needs 3 years</div>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}

// One fund's detail: NAV and its day change, calendar-year returns, gross growth, reasons and the better alternative.
function FundDetail({ f }: { f: FundReport }) {
  const alt = f.betterAlternative;
  return (
    <div className="rounded-lg border border-zinc-800 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-zinc-100">{f.schemeName}</span>
        {f.plan === "DIRECT" ? <Badge tone="bull">Direct · Growth</Badge> : f.plan === "REGULAR" ? <Badge tone="warn">Regular</Badge> : null}
      </div>
      <div className="mt-2 text-sm text-zinc-300">
        NAV {f.latestNav !== null ? `₹${num(f.latestNav, 4)}` : "—"} on {f.latestNavDate ?? "—"}
        {f.navChange && (
          <span className={f.navChange.abs >= 0 ? " text-emerald-300" : " text-red-300"}>
            {" "}· 1-day {f.navChange.abs >= 0 ? "+" : "−"}₹{num(Math.abs(f.navChange.abs), 4)} ({pct(f.navChange.pct)})
          </span>
        )}
      </div>

      <div className="mt-2 flex flex-wrap gap-2 text-xs">
        {f.annualReturns.map((r, i) => (
          <span key={r.year} className="rounded bg-zinc-800 px-2 py-1 text-zinc-200">
            {r.year}
            {i === 0 ? " YTD" : ""}: {r.ret === null ? "—" : `${r.ret >= 0 ? "+" : ""}${pct(r.ret)}`}
          </span>
        ))}
      </div>

      <table className="mt-3 w-full text-left text-xs tabular-nums">
        <thead className="text-zinc-500">
          <tr>
            <th className="py-1 pr-3 font-medium">Horizon</th>
            <th className="py-1 pr-3 text-right font-medium">₹1,00,000 one-time</th>
            <th className="py-1 pr-3 text-right font-medium">₹10,000/mo SIP</th>
            <th className="py-1 text-right font-medium">SIP XIRR</th>
          </tr>
        </thead>
        <tbody className="text-zinc-300">
          {f.gross.map((g) => (
            <tr key={g.years} className="border-t border-zinc-800">
              <td className="py-1 pr-3">{g.years}Y</td>
              <td className="py-1 pr-3 text-right">
                {g.lumpsum ? `${inr(g.lumpsum.value)} (${pct(g.lumpsum.gainPct, 1)})` : "—"}
              </td>
              <td className="py-1 pr-3 text-right">{g.sip ? `${inr(g.sip.value)} on ${inr(g.sip.invested)}` : "—"}</td>
              <td className="py-1 text-right">{pct(g.sip?.xirr)}</td>
            </tr>
          ))}
        </tbody>
      </table>

      {f.reasons.length > 0 && (
        <ul className="mt-3 list-disc space-y-1 pl-5 text-xs text-zinc-300">
          {f.reasons.map((r) => (
            <li key={r}>{r}</li>
          ))}
        </ul>
      )}

      <FundRuleNotes category={f.category} name={f.schemeName} expenseRatioLoaded={f.expenseRatio !== null} />

      {alt && (
        <div className="mt-3 rounded-md border border-sky-700/50 bg-sky-950/30 px-3 py-2 text-xs text-sky-200">
          <span className="font-semibold">Better alternative:</span> {alt.schemeName} · +{alt.scoreDelta} pts
          {alt.extraSipValue5y !== null && ` · about ${inr(alt.extraSipValue5y)} more gross on ₹10,000/month SIP over 5 years`}
        </div>
      )}
    </div>
  );
}

// Stock overlap for every pair. Missing holdings show as unavailable, never as 0%.
function HoldingsOverlap({ funds }: { funds: FundReport[] }) {
  if (funds.length < 2) return null;
  const pairs = funds.flatMap((a, i) => funds.slice(i + 1).map((b) => ({ a, b, result: pairOverlap(a, b) })));
  return (
    <div className="mt-5">
      <h3 className="mb-2 text-xs font-medium uppercase tracking-wider text-zinc-400">Holdings overlap</h3>
      <ul className="space-y-1 text-sm text-zinc-300">
        {pairs.map(({ a, b, result }) => (
          <li key={`${a.schemeCode}-${b.schemeCode}`}>
            {a.schemeName} vs {b.schemeName}:{" "}
            {result.status === "UNAVAILABLE" ? (
              <span className="text-zinc-500">{result.reason}</span>
            ) : (
              <span className={result.flagged ? "text-amber-300" : ""}>
                {`${num(result.overlapPct, 1)}%${result.flagged ? ` · above ${OVERLAP_FLAG_PCT}%: mostly the same stocks` : ""}`}
              </span>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

// Direct vs Regular expense drag per horizon, in ₹ and %, from the disclosed TERs. Shown only when a fund has both ratios.
function ExpenseDrag({ funds }: { funds: FundReport[] }) {
  const rows = funds.map((f) => ({ f, drags: expenseDragRows(f) }));
  if (rows.every((r) => r.drags.length === 0)) return null;
  return (
    <div className="mt-5">
      <h3 className="mb-2 text-xs font-medium uppercase tracking-wider text-zinc-400">Expense drag: Direct vs Regular (lumpsum ₹1,00,000)</h3>
      <ul className="space-y-1 text-sm text-zinc-300">
        {rows.map(({ f, drags }) => (
          <li key={f.schemeCode}>
            {f.schemeName}:{" "}
            {f.plan !== "DIRECT" ? (
              <span className="text-zinc-500">the NAV is already a Regular plan, so there is no Direct-vs-Regular drag to show</span>
            ) : drags.length === 0 ? (
              <span className="text-zinc-500">expense ratios not loaded</span>
            ) : (
              <span>
                TER Direct {pct((f.expenseRatio?.direct ?? 0) / 100, 2)} vs Regular {pct((f.expenseRatio?.regular ?? 0) / 100, 2)} (as of {f.expenseRatio?.asOf}).{" "}
                {drags.map((d) => (
                  <span key={d.years} className="mr-3">
                    {d.years}y: {inr(d.dragRs)} ({pct(d.dragPct, 2)})
                  </span>
                ))}
              </span>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

export function FundComparisonTable({ funds, bestCode }: { funds: FundReport[]; bestCode: number | null }) {
  if (funds.length === 0) return null;
  // Category sections, in the order the funds were selected.
  const sections = new Map<string, FundReport[]>();
  for (const f of funds) {
    const key = categoryName(f.category);
    sections.set(key, [...(sections.get(key) ?? []), f]);
  }
  return (
    <Card className="p-4">
      <SectionTitle hint="Historical figures from real NAV history. Past returns do not predict future returns.">Fund comparison</SectionTitle>
      <Comparison funds={funds} bestCode={bestCode} />
      <HoldingsOverlap funds={funds} />
      <ExpenseDrag funds={funds} />
      {[...sections.entries()].map(([category, list]) => (
        <section key={category} className="mt-5">
          <h3 className="mb-2 text-xs font-medium uppercase tracking-wider text-zinc-400">{category}</h3>
          <div className="grid gap-3 md:grid-cols-2">
            {list.map((f) => (
              <FundDetail key={f.schemeCode} f={f} />
            ))}
          </div>
        </section>
      ))}
    </Card>
  );
}
