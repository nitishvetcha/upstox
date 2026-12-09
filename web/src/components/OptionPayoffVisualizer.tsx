"use client";

// Exact at-expiry payoff for a single-leg long option, per lot, before costs.
// Hidden (returns null) for spreads and when the lot size or premium is unknown: no stylized curve, no guessed lot size.

interface OptionPayoffVisualizerProps {
  strategyType: "LONG_CALL" | "LONG_PUT" | "BULL_CALL_SPREAD" | "BEAR_PUT_SPREAD" | string;
  underlying: string;
  strike: number;
  entry: number;
  stop: number;
  target1: number;
  target2: number;
  breakeven: number;
  maxLoss: number;
  maxProfit?: number | null;
  lotSize?: number | null;
  delta?: number | null;
  theta?: number | null;
  gamma?: number | null;
  vega?: number | null;
  iv?: number | null;
}

const W = 320;
const H = 100;
const PAD = 8;

export function OptionPayoffVisualizer({
  strategyType,
  strike,
  entry,
  target1,
  target2,
  breakeven,
  maxLoss,
  lotSize,
  theta,
  delta,
  gamma,
  vega,
  iv,
}: OptionPayoffVisualizerProps) {
  const isSingleLong = strategyType === "LONG_CALL" || strategyType === "LONG_PUT";
  const exact = isSingleLong && lotSize != null && lotSize > 0 && Number.isFinite(strike) && Number.isFinite(entry) && entry > 0;
  if (!exact) return null;
  const lot = lotSize;
  const isCall = strategyType === "LONG_CALL";

  // Payoff per lot at expiry: intrinsic value minus the premium paid.
  const pnlAt = (spot: number) => ((isCall ? Math.max(0, spot - strike) : Math.max(0, strike - spot)) - entry) * lot;

  // Span the strike with room for the targets and breakeven.
  const span = Math.max(Math.abs(target2 - strike), Math.abs(breakeven - strike), strike * 0.01) * 1.5;
  const xLo = strike - span;
  const xHi = strike + span;
  const pts: [number, number][] = [[xLo, pnlAt(xLo)], [strike, pnlAt(strike)], [xHi, pnlAt(xHi)]];
  const vals = pts.map((p) => p[1]).concat(0);
  const yMin = Math.min(...vals);
  const yMax = Math.max(...vals);
  const xToSvg = (x: number) => PAD + ((x - xLo) / (xHi - xLo)) * (W - 2 * PAD);
  const yToSvg = (v: number) => (yMax === yMin ? H / 2 : PAD + ((yMax - v) / (yMax - yMin)) * (H - 2 * PAD));
  const pathD = pts.map(([x, v], i) => `${i === 0 ? "M" : "L"} ${xToSvg(x).toFixed(1)} ${yToSvg(v).toFixed(1)}`).join(" ");
  const zeroY = yToSvg(0);

  const fmtRs = (v: number) => `${v < 0 ? "−" : "+"}₹${Math.abs(Math.round(v)).toLocaleString("en-IN")}`;
  const riskPerLot = Math.round(maxLoss * lot);
  const t1PerLot = Math.round((target1 - entry) * lot);
  const t2PerLot = Math.round((target2 - entry) * lot);
  const thetaPerLotDay = theta != null ? Math.round(theta * lot) : null;

  return (
    <div className="mt-3 rounded-lg border border-zinc-800 bg-zinc-950/70 p-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 pb-2">
        <div className="flex items-center gap-2">
          <span className="font-semibold text-zinc-200">At-expiry payoff (per lot, before costs)</span>
          <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] font-mono text-zinc-400">{lot} units/lot</span>
        </div>
        <div className="text-[11px] text-zinc-400">
          Breakeven: <span className="font-mono text-emerald-400">₹{breakeven.toFixed(2)}</span>
        </div>
      </div>

      <div className="relative mt-2 h-20 w-full overflow-hidden rounded bg-zinc-900/50">
        <svg viewBox={`0 0 ${W} ${H}`} className="h-full w-full" preserveAspectRatio="none" role="img" aria-label="Payoff at expiry per lot">
          <line x1="0" y1={zeroY} x2={W} y2={zeroY} stroke="#3f3f46" strokeDasharray="3 3" strokeWidth="1" />
          <path d={pathD} fill="none" stroke="#34d399" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </div>

      <div className="mt-2.5 grid grid-cols-2 gap-2 sm:grid-cols-4">
        <div className="rounded bg-zinc-900 px-2 py-1">
          <div className="text-[10px] text-zinc-500">Max risk / lot</div>
          <div className="mt-0.5 font-mono text-xs font-semibold text-red-400">{fmtRs(-riskPerLot)}</div>
        </div>
        <div className="rounded bg-zinc-900 px-2 py-1">
          <div className="text-[10px] text-zinc-500">Target 1 gain / lot</div>
          <div className="mt-0.5 font-mono text-xs font-semibold text-emerald-400">{fmtRs(t1PerLot)}</div>
        </div>
        <div className="rounded bg-zinc-900 px-2 py-1">
          <div className="text-[10px] text-zinc-500">Target 2 gain / lot</div>
          <div className="mt-0.5 font-mono text-xs font-semibold text-teal-400">{fmtRs(t2PerLot)}</div>
        </div>
        <div className="rounded bg-zinc-900 px-2 py-1">
          <div className="text-[10px] text-zinc-500">Theta decay / day</div>
          <div className="mt-0.5 font-mono text-xs text-amber-300">{thetaPerLotDay != null ? fmtRs(thetaPerLotDay) : "—"}</div>
        </div>
      </div>

      <div className="mt-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-1 rounded bg-zinc-900/60 px-2.5 py-1.5 text-[11px] text-zinc-400">
        <div>Delta (Δ): <span className="font-mono text-zinc-200">{delta != null ? delta.toFixed(3) : "—"}</span></div>
        <div>Gamma (Γ): <span className="font-mono text-zinc-200">{gamma != null ? gamma.toFixed(4) : "—"}</span></div>
        <div>Vega (ν): <span className="font-mono text-zinc-200">{vega != null ? vega.toFixed(2) : "—"}</span></div>
        <div>IV: <span className="font-mono text-zinc-200">{iv != null ? `${iv.toFixed(1)}%` : "—"}</span></div>
      </div>
    </div>
  );
}
