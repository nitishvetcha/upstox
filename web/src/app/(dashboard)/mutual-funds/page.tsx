import { MutualFundsView } from "@/components/mutualFunds/MutualFundsView";
import { HoldingsPanel } from "@/components/mutualFunds/HoldingsPanel";

export default function MutualFundsPage() {
  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-xl font-semibold text-zinc-100">Mutual Funds</h1>
        <p className="text-sm text-zinc-400">
          Research and SIP analysis from real NAV history. Past returns do not predict future returns. Figures are pre-tax unless marked as LTCG.
        </p>
      </div>
      <HoldingsPanel />
      <MutualFundsView />
    </div>
  );
}
