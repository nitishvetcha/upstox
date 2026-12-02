// Server component: compact summary of the long-term module for the Overview page.
import Link from "next/link";
import { listHoldings } from "@/lib/services/longTermSavedStore";
import { holdingsIo, productionStore } from "@/lib/services/longTermProduction";
import { latestSnapshot } from "@/lib/services/longTermScanner";

export async function LongTermOverviewCard() {
  let picks: number | null = null;
  let week: string | null = null;
  let saved: number | null = null;
  try {
    const [rec, hold] = await Promise.all([latestSnapshot(productionStore), listHoldings(holdingsIo)]);
    picks = rec.available ? (rec.snapshot?.picks.length ?? 0) : null;
    week = rec.snapshot?.weekKey ?? null;
    saved = hold.available ? hold.holdings.length : null;
  } catch {
    // The card never breaks the Overview: unknown counts show as unavailable.
  }
  const fmt = (n: number | null) => (n == null ? "—" : String(n));
  return (
    <section className="rounded-2xl border border-zinc-800 bg-zinc-950/80 p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-zinc-100">Long-Term Investing</h2>
          <p className="mt-0.5 text-xs text-zinc-500">
            Multi-month fundamental picks, kept separate from intraday and swing setups{week ? ` · week of ${week}` : ""}.
          </p>
        </div>
        <Link href="/long-term" className="rounded-lg bg-zinc-100 px-3 py-2 text-xs font-semibold text-zinc-900 hover:bg-white">
          Open Long-Term →
        </Link>
      </div>
      <dl className="mt-3 grid grid-cols-2 gap-3 text-sm">
        <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-3">
          <dt className="text-[11px] text-zinc-500">Top recommendations (latest weekly scan)</dt>
          <dd className="mt-1 font-mono text-lg font-bold text-zinc-100">{fmt(picks)}</dd>
        </div>
        <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-3">
          <dt className="text-[11px] text-zinc-500">Saved long-term holdings</dt>
          <dd className="mt-1 font-mono text-lg font-bold text-zinc-100">{fmt(saved)}</dd>
        </div>
      </dl>
    </section>
  );
}
