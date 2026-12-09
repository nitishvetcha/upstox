// This month's two picks: the Equity Wealth Pick for a long SIP, and the Conservative / Lumpsum Parking Pick. Figures come
// from lib/mutualFunds; nothing is recomputed here.
import { Badge, Card, SectionTitle, num } from "@/components/ui";
import type { FundReport } from "@/lib/mutualFunds/reports";
import { WHY_CONSERVATIVE_PICK, WHY_EQUITY_PICK } from "@/lib/mutualFunds/schemes";
import { categoryName, pct } from "./FundComparisonTable";
import { NavCutoffNote } from "./FundNotes";

const inr = (v: number | null | undefined) => (typeof v === "number" && Number.isFinite(v) ? `₹${Math.round(v).toLocaleString("en-IN")}` : "—");

function Pick({ title, note, fund }: { title: string; note: string; fund: FundReport | null }) {
  if (!fund) {
    return (
      <div className="rounded-lg border border-zinc-800 p-3 text-sm text-zinc-400">
        <div className="font-medium text-zinc-200">{title}</div>
        No fund qualifies this month (needs Direct-Growth, three years of NAVs and a score).
      </div>
    );
  }
  const g3 = fund.gross.find((g) => g.years === 3);
  return (
    <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/5 p-3">
      <div className="text-xs font-medium uppercase tracking-wider text-emerald-300">{title}</div>
      <div className="mt-1 font-semibold text-zinc-100">{fund.schemeName}</div>
      <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-zinc-400">
        <Badge tone="bull">Direct · Growth</Badge>
        <span>{categoryName(fund.category)}</span>
        <span className="font-semibold text-zinc-100">Score {fund.consistencyScore}/100</span>
      </div>
      <div className="mt-2 text-sm text-zinc-300">
        NAV {fund.latestNav !== null ? `₹${num(fund.latestNav, 4)}` : "—"} on {fund.latestNavDate ?? "—"}
      </div>
      <div className="mt-1 text-sm text-zinc-300">
        1Y {pct(fund.cagr1y)} · 3Y CAGR {pct(fund.cagr3y)} · 5Y CAGR {pct(fund.cagr5y)}
      </div>
      <div className="mt-1 text-xs text-zinc-400">
        {`Sortino (3Y) ${fund.sortino === null ? "—" : fund.sortino.toFixed(2)} · 3Y windows beating category: ${pct(fund.categoryBeat?.threeYear)}`}
      </div>
      <div className="mt-1 text-xs text-zinc-400">
        ₹1,00,000 one-time over 3Y: {inr(g3?.lumpsum?.value)} · ₹10,000/month SIP over 3Y: {inr(g3?.sip?.value)} on {inr(g3?.sip?.invested)}
      </div>
      <ul className="mt-2 list-disc space-y-1 pl-5 text-xs text-zinc-300">
        {fund.reasons.map((r) => (
          <li key={r}>{r}</li>
        ))}
      </ul>
      <p className="mt-2 text-xs text-zinc-500">{note}</p>
    </div>
  );
}

export function MonthlySpotlight({ equity, conservative, now }: { equity: FundReport | null; conservative: FundReport | null; now?: Date }) {
  return (
    <Card className="p-4">
      <SectionTitle hint="Chosen from the curated Direct-Growth watchlist. Past returns do not predict future returns.">This month&apos;s picks</SectionTitle>
      <div className="mb-3">
        <NavCutoffNote now={now} />
      </div>
      <div className="grid gap-3 md:grid-cols-2">
        <Pick title="#1 Equity Wealth Pick" note={WHY_EQUITY_PICK} fund={equity} />
        <Pick title="#1 Conservative / Lumpsum Parking Pick" note={WHY_CONSERVATIVE_PICK} fund={conservative} />
      </div>
    </Card>
  );
}
