// Personal lots: LTCG/STCG per lot and allocation drift per scheme. Presentational; the server panel loads the data.
import type { HoldingLot, SchemeDrift } from "@/lib/mutualFunds/holdingsLedger";

export interface LotTerm { lot: HoldingLot; term: "LTCG" | "STCG"; ltcgFrom: string | null; daysToLtcg: number | null }

const rupees = (n: number) => `₹${Math.round(n).toLocaleString("en-IN")}`;

export function HoldingsView({ asOf, errors, terms, drift }: {
  asOf: string;
  errors: string[];
  terms: LotTerm[];
  drift: SchemeDrift[];
}) {
  return (
    <section aria-label="Personal mutual fund holdings" className="space-y-3 rounded-xl border border-zinc-800 bg-zinc-950/40 p-4">
      <h2 className="text-sm font-semibold text-zinc-100">Your holdings <span className="text-xs font-normal text-zinc-500">as of {asOf} · from .data/mf-holdings.csv</span></h2>
      {errors.length > 0 && (
        <ul role="alert" className="space-y-1 rounded-lg border border-red-700/50 bg-red-950/30 px-3 py-2 text-xs text-red-200">
          {errors.map((e) => <li key={e}>Row skipped: {e}</li>)}
        </ul>
      )}
      <div className="overflow-x-auto">
        <table className="w-full text-left text-xs text-zinc-300">
          <thead className="text-[11px] uppercase tracking-wider text-zinc-500">
            <tr><th className="py-1 pr-3">Scheme</th><th className="pr-3">Bought</th><th className="pr-3">Units</th><th className="pr-3">Cost</th><th>Tax term</th></tr>
          </thead>
          <tbody>
            {terms.map(({ lot, term, ltcgFrom, daysToLtcg }) => (
              <tr key={lot.line} className="border-t border-zinc-800">
                <td className="py-1 pr-3 text-zinc-100">{lot.schemeName}</td>
                <td className="pr-3 font-mono">{lot.purchaseDate}</td>
                <td className="pr-3 font-mono">{lot.units}</td>
                <td className="pr-3 font-mono">{rupees(lot.investedAmount)}</td>
                <td>
                  {term === "LTCG"
                    ? <span className="rounded border border-emerald-500/40 bg-emerald-500/10 px-1.5 py-0.5 font-semibold text-emerald-300">LTCG</span>
                    : <span className="rounded border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 font-semibold text-amber-300">STCG</span>}
                  {term === "STCG" && ltcgFrom && <span className="ml-2 text-zinc-500">LTCG from {ltcgFrom} ({daysToLtcg} days)</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="space-y-1">
        <p className="text-[11px] uppercase tracking-wider text-zinc-500">Allocation vs target</p>
        {drift.map((d) => (
          <p key={d.schemeCode} className="text-xs text-zinc-300">
            <span className="text-zinc-100">{d.schemeName}</span>
            {" · "}
            {d.currentPct === null ? "NAV unavailable" : `${d.currentPct.toFixed(2)}% now`}
            {d.targetPct !== null && ` · target ${d.targetPct}%`}
            {d.currentPct !== null && d.warning && <span role="status" className="ml-2 font-semibold text-red-400">{d.warning}</span>}
          </p>
        ))}
      </div>
    </section>
  );
}
