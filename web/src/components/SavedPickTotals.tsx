// Header strip for the active saved picks: gross ₹, net ₹ (stock picks, after costs) and total R. Display only.
import type { PickTotals } from "@/lib/savedPickDisplay";

const inr = (n: number | null) =>
  n === null ? "—" : `${n >= 0 ? "+" : "−"}₹${Math.abs(n).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;

export function PickTotalsStrip({ totals, count }: { totals: PickTotals; count: number }) {
  const r = totals.totalR === null ? "—" : `${totals.totalR >= 0 ? "+" : "−"}${Math.abs(totals.totalR).toFixed(2)}R`;
  return (
    <section aria-label="Active picks totals" className="grid grid-cols-3 gap-2 rounded-xl border border-zinc-800 bg-zinc-950/80 p-3 text-xs">
      <div>
        <div className="text-zinc-400">Gross ₹</div>
        <div data-testid="total-gross" className="font-mono text-base text-zinc-100">{inr(totals.gross)}</div>
        <div className="text-[10px] text-zinc-500">{count} active pick{count === 1 ? "" : "s"}</div>
      </div>
      <div>
        <div className="text-zinc-400">Net ₹ (after costs)</div>
        <div data-testid="total-net" className="font-mono text-base text-zinc-100">{inr(totals.net)}</div>
        <div className="text-[10px] text-zinc-500">{totals.netPriced} stock pick{totals.netPriced === 1 ? "" : "s"} costed</div>
      </div>
      <div>
        <div className="text-zinc-400">Total R</div>
        <div data-testid="total-r" className="font-mono text-base text-zinc-100">{r}</div>
        <div className="text-[10px] text-zinc-500">{totals.rPriced} with a stop · R = P&amp;L ÷ (|entry − SL| × qty)</div>
      </div>
    </section>
  );
}
