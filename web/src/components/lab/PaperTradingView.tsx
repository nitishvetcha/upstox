// Paper Trading ledger: a KPI strip, then the open and closed trades. Each profile is its own account, so "All" lists the
// accounts side by side and never adds their starting capital together.
import { getPaperTradingEngine } from "@/lib/services/paperStore";
import type { ExitReason, PaperTrade } from "@/lib/paperTypes";
import { instrumentDetail, matchesProfileFilter, type ProfileFilter } from "@/lib/lab/present";
import { isLabProfile, LAB_ACCOUNT_CAPITAL, LAB_RULES, profileOf } from "@/lib/lab/profiles";
import { numText } from "@/lib/displayNumbers";
import { Card, Stat } from "@/components/ui";
import { ProfileFilterBar } from "@/components/lab/ProfileFilterBar";
import { LedgerHealthStrip } from "@/components/lab/LedgerHealthStrip";
import { grossToNetText } from "@/lib/paperHealth";
import { virtualAccount } from "@/lib/execution/virtualAccount";
import { VirtualAccountBanner } from "@/components/lab/VirtualAccountBanner";

const finite = (n: number | null | undefined): n is number => typeof n === "number" && Number.isFinite(n);
// Whole rupees, grouped as in India (1,00,000). Missing values show as "—".
const rupees = (n: number | null | undefined) => (finite(n) ? `₹${Math.round(n).toLocaleString("en-IN")}` : "—");
// Signed whole rupees for a P&L figure: +₹1,250 or -₹480.
function pnlText(n: number | null | undefined): string {
  if (!finite(n)) return "—";
  const v = Math.round(n);
  return `${v > 0 ? "+" : v < 0 ? "-" : ""}₹${Math.abs(v).toLocaleString("en-IN")}`;
}
const pnlTone = (n: number | null | undefined) => ((n ?? 0) >= 0 ? "text-emerald-400" : "text-red-400");
const rrText = (n: number | null | undefined) => (finite(n) ? `${n.toFixed(2)}×` : "—");
// Lots, quantity and the rupee risk the trade was opened with, e.g. "2 lots · 130 qty · ₹4,870 risk".
const sizeText = (t: PaperTrade) =>
  `${t.lots} lot${t.lots === 1 ? "" : "s"} · ${t.quantity} qty · ${rupees(t.riskAmount)} risk`;

// One tone per exit family: target good, stop bad, breakeven protective, timed and square-off exits neutral.
const EXIT_TONE: Record<ExitReason, string> = {
  TARGET: "border-emerald-500/40 bg-emerald-500/10 text-emerald-300",
  STOP_LOSS: "border-red-500/40 bg-red-500/10 text-red-300",
  BREAKEVEN_STOP: "border-teal-500/40 bg-teal-500/10 text-teal-300",
  TRAILING_SL: "border-teal-500/40 bg-teal-500/10 text-teal-300",
  TIME_EXIT_8M: "border-amber-500/40 bg-amber-500/10 text-amber-300",
  TIME_EXIT_EXPIRY: "border-amber-500/40 bg-amber-500/10 text-amber-300",
  TIME_EXIT_3D: "border-amber-500/40 bg-amber-500/10 text-amber-300",
  OVERNIGHT_GAP_EXIT: "border-rose-500/40 bg-rose-500/10 text-rose-300",
  PROFIT_LOCK_EXIT: "border-violet-500/40 bg-violet-500/10 text-violet-300",
  MOMENTUM_FADE_EXIT: "border-orange-500/40 bg-orange-500/10 text-orange-300",
  UNDERLYING_INVALID: "border-rose-500/40 bg-rose-500/10 text-rose-300",
  PREMIUM_STOP: "border-rose-500/40 bg-rose-500/10 text-rose-300",
  TIME_STOP: "border-amber-500/40 bg-amber-500/10 text-amber-300",
  TIME_EXIT_25M: "border-amber-500/40 bg-amber-500/10 text-amber-300",
  TIME_EXIT_45M: "border-amber-500/40 bg-amber-500/10 text-amber-300",
  EOD_SQUARE_OFF: "border-sky-500/40 bg-sky-500/10 text-sky-300",
  EXPIRY_SQUAREOFF: "border-sky-500/40 bg-sky-500/10 text-sky-300",
  EXPIRY: "border-zinc-600 bg-zinc-800 text-zinc-200",
  SETTLEMENT: "border-zinc-600 bg-zinc-800 text-zinc-200",
  MANUAL_CLOSE: "border-zinc-600 bg-zinc-800 text-zinc-200",
  CANCELLED: "border-zinc-600 bg-zinc-800 text-zinc-300",
};

// Post-entry manager exits also show the peak net R the trade reached before it was closed.
function ExitTag({ reason, peakNetR }: { reason: ExitReason | null; peakNetR?: number | null }) {
  if (!reason) return <span className="text-zinc-500">—</span>;
  const managed = (reason === "PROFIT_LOCK_EXIT" || reason === "MOMENTUM_FADE_EXIT") && peakNetR != null;
  return (
    <span className={`inline-flex items-center whitespace-nowrap rounded-md border px-1.5 py-0.5 text-[11px] font-semibold tracking-wide ${EXIT_TONE[reason] ?? EXIT_TONE.CANCELLED}`}>
      {reason.replace(/_/g, " ")}
      {managed ? ` · peak ${peakNetR >= 0 ? "+" : ""}${peakNetR.toFixed(2)}R` : ""}
    </span>
  );
}

const isSwingTrade = (t: PaperTrade) => t.strategy === "Swing-V1 Mode B";

function ProfileTag({ trade }: { trade: PaperTrade }) {
  const profile = profileOf(trade);
  if (isSwingTrade(trade)) {
    return <span className="whitespace-nowrap rounded border border-zinc-700 bg-zinc-800 px-1.5 py-0.5 text-[11px] font-semibold text-zinc-400">Swing-V1 · research</span>;
  }
  if (!isLabProfile(profile)) {
    return <span className="whitespace-nowrap rounded border border-zinc-700 bg-zinc-800 px-1.5 py-0.5 text-[11px] font-semibold text-zinc-300">Exec-V1</span>;
  }
  return <span className="whitespace-nowrap rounded border border-sky-500/30 bg-sky-500/10 px-1.5 py-0.5 text-[11px] font-semibold text-sky-300">{LAB_RULES[profile].label}</span>;
}

function Instrument({ trade }: { trade: PaperTrade }) {
  return (
    <div className="min-w-0">
      <div className="font-semibold uppercase text-zinc-100">{trade.index}</div>
      <div className="font-mono text-[11px] text-zinc-500">{instrumentDetail(trade)}</div>
    </div>
  );
}

const TH = "p-2 text-left text-[11px] font-semibold uppercase tracking-wider text-zinc-400 whitespace-nowrap";

export function PaperTradingView({ title, filter }: { title: string; filter: ProfileFilter }) {
  const engine = getPaperTradingEngine();
  const summary = engine.getPortfolioSummary(filter);
  const trades = engine.getTrades().filter((t) => matchesProfileFilter(t, filter));
  const openTrades = trades.filter((t) => t.status === "OPEN");
  const closedTrades = trades.filter((t) => t.status !== "OPEN" && t.status !== "PENDING");

  // The starting capital of one account. "All" is several accounts, so it names them instead of adding them up.
  const capital =
    filter === "all"
      ? { value: "Separate accounts", sub: `exec-v1 ${rupees(engine.getPortfolioSummary("exec-v1").startingCapital)} · each lab profile ${rupees(LAB_ACCOUNT_CAPITAL)}` }
      : { value: rupees(summary.startingCapital), sub: filter === "exec-v1" ? "Exec-V1 account" : `${LAB_RULES[filter].label} account` };

  return (
    <div className="mx-auto max-w-7xl space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-zinc-100">{title}</h1>
          <p className="mt-0.5 text-sm text-zinc-400">Simulated trades · each strategy profile is its own account</p>
        </div>
        <ProfileFilterBar basePath="/paper-trading" active={filter} />
      </div>

      <VirtualAccountBanner account={filter === "all" ? null : virtualAccount({ summary, trades, now: new Date() })} />

      <LedgerHealthStrip profile={filter} />

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Card className="p-4">
          <Stat label="Capital" value={capital.value} sub={capital.sub} />
        </Card>
        <Card className="p-4">
          <Stat
            label="Net P&L"
            value={pnlText(summary.totalPnL)}
            tone={(summary.totalPnL ?? 0) >= 0 ? "bull" : "bear"}
            sub={`${grossToNetText({ grossPnL: summary.grossPnL, totalCosts: summary.totalCosts, netPnL: summary.realizedPnL })} · open ${pnlText(summary.unrealizedPnL)} (net of costs)`}
          />
        </Card>
        <Card className="p-4">
          <Stat
            label="Win rate"
            value={summary.winRate == null ? "—" : `${numText(summary.winRate, 1)}%`}
            sub={`${summary.winningTrades} won · ${summary.losingTrades} lost`}
          />
        </Card>
        <Card className="p-4">
          <Stat
            label="Open risk"
            value={rupees(summary.openRisk)}
            tone={(summary.openRisk ?? 0) > 0 ? "warn" : undefined}
            sub={`${summary.openPositions} open position${summary.openPositions === 1 ? "" : "s"}`}
          />
        </Card>
      </div>

      <Card className="p-4">
        <h2 className="mb-3 text-sm font-semibold uppercase tracking-wider text-zinc-200">{`Open Positions (${openTrades.length})`}</h2>
        {openTrades.length === 0 ? (
          <p className="rounded-lg border border-dashed border-zinc-800 p-6 text-center text-sm text-zinc-500">No open paper positions. A LIVE recommendation opens one here.</p>
        ) : (
          <div className="max-h-[70vh] overflow-auto">
            <table className="w-full min-w-160 text-xs tabular-nums">
              <thead className="sticky top-0 z-10 border-b border-zinc-800 bg-zinc-900">
                <tr>
                  <th className={TH}>Instrument</th>
                  <th className={`${TH} text-right`}>Entry</th>
                  <th className={`${TH} text-right`}>Current</th>
                  <th className={`${TH} text-right`}>Stop</th>
                  <th className={`${TH} text-right`}>T1 / T2</th>
                  <th className={`${TH} text-right`}>R:R</th>
                  <th className={`${TH} text-right`}>Size / risk</th>
                  <th className={`${TH} text-right`}>Unrealized (net)</th>
                </tr>
              </thead>
              <tbody>
                {openTrades.map((t) => (
                  <tr key={t.id} className="border-b border-zinc-800/60 align-top hover:bg-zinc-800/30">
                    <td className="p-2">
                      <Instrument trade={t} />
                      <div className="mt-1"><ProfileTag trade={t} /></div>
                    </td>
                    <td className="p-2 text-right font-mono text-zinc-200">{numText(t.entryPrice)}</td>
                    <td className="p-2 text-right font-mono text-zinc-200">{numText(t.currentPrice)}</td>
                    <td className="p-2 text-right font-mono text-red-400">{numText(t.stopLoss)}</td>
                    <td className="p-2 text-right font-mono text-emerald-400">{`${numText(t.target1)} / ${numText(t.target2)}`}</td>
                    <td className="p-2 text-right font-mono text-zinc-300">{rrText(t.riskReward)}</td>
                    <td className="p-2 text-right font-mono text-zinc-300">{sizeText(t)}</td>
                    <td className={`p-2 text-right font-mono font-semibold ${pnlTone(t.unrealizedPnL)}`}>{pnlText(t.unrealizedPnL)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card className="p-4">
        <h2 className="mb-3 text-sm font-semibold uppercase tracking-wider text-zinc-200">{`Closed Trade History (${closedTrades.length})`}</h2>
        {closedTrades.length === 0 ? (
          <p className="rounded-lg border border-dashed border-zinc-800 p-6 text-center text-sm text-zinc-500">No closed paper trades yet.</p>
        ) : (
          <div className="max-h-[70vh] overflow-auto">
            <table className="w-full min-w-140 text-xs tabular-nums">
              <thead className="sticky top-0 z-10 border-b border-zinc-800 bg-zinc-900">
                <tr>
                  <th className={TH}>Instrument</th>
                  <th className={`${TH} text-right`}>Entry</th>
                  <th className={`${TH} text-right`}>Exit</th>
                  <th className={TH}>Exit reason</th>
                  <th className={`${TH} text-right`}>Net P&amp;L</th>
                </tr>
              </thead>
              <tbody>
                {closedTrades.map((t) => (
                  <tr key={t.id} className="border-b border-zinc-800/60 align-top hover:bg-zinc-800/30">
                    <td className="p-2">
                      <Instrument trade={t} />
                      <div className="mt-1"><ProfileTag trade={t} /></div>
                    </td>
                    <td className="p-2 text-right font-mono text-zinc-200">{numText(t.entryPrice)}</td>
                    <td className="p-2 text-right font-mono text-zinc-200">{numText(t.exitPrice)}</td>
                    <td className="p-2"><ExitTag reason={t.exitReason} peakNetR={t.peakNetR} /></td>
                    <td className={`p-2 text-right font-mono font-semibold ${pnlTone(t.realizedPnL)}`}>{pnlText(t.realizedPnL)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
