// Side-by-side comparison of up to three funds. Figures come from lib/mutualFunds/analytics; nothing is recomputed here.
import { Badge, Card, SectionTitle, num } from "@/components/ui";
import type { FundAnalytics } from "@/lib/mutualFunds/analytics";

// Fractions in, percentages out. A missing figure shows as "—", never NaN.
export const pct = (v: number | null | undefined, d = 2) => (typeof v === "number" && Number.isFinite(v) ? `${num(v * 100, d)}%` : "—");

export function categoryName(category: string | null): string {
  if (!category) return "Category not listed";
  return category.replace(/^Equity Scheme - /, "").replace(/^Hybrid Scheme - /, "").replace(/^Other Scheme - /, "");
}

export function FundComparisonTable({ funds, bestCode }: { funds: FundAnalytics[]; bestCode: number | null }) {
  if (funds.length === 0) return null;
  const best = bestCode === null ? null : funds.find((f) => f.schemeCode === bestCode) ?? null;
  return (
    <Card className="p-4">
      <SectionTitle hint="Historical figures from real NAV history. Past returns do not predict future returns.">Fund comparison</SectionTitle>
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
    </Card>
  );
}
