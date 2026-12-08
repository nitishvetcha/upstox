// The four saved-pick zones, shared by the desktop row and the mobile card so both views stay identical.
// Display only: every number comes from the existing analysis, meta and P&L helpers.
import type { ReactNode } from "react";
import { Calculator, Check, Clock, Pencil, Shield, Trash2 } from "lucide-react";
import type { SavedPick } from "@/lib/savedPicks";
import type { PickLiveAnalysis } from "@/lib/savedPickAnalytics";
import type { HoldBadge, PositionPnlSummary, PickTotals, SwingPickDisplayMeta } from "@/lib/savedPickDisplay";
import { impliedStopPct, recalcSwingLevels, SWING_DEFAULT_STOP_PCT } from "@/lib/levelRecalc";
import { plainNextAction } from "@/lib/nextAction";
import { istToday } from "@/lib/time";

export interface PickEditState {
  entry: string;
  qty: string;
  entryDate: string;
  setEntry: (v: string) => void;
  setQty: (v: string) => void;
  setEntryDate: (v: string) => void;
  saving: boolean;
  onStart: () => void;
  onSave: () => void;
  onCancel: () => void;
}

export interface PickZoneProps {
  p: SavedPick & { statusLabel?: string };
  analysis: PickLiveAnalysis;
  meta: SwingPickDisplayMeta;
  posPnl: PositionPnlSummary;
  ist: { date: string; time: string };
  isLong: boolean;
  isCompleted: boolean;
  isIntraday: boolean;
  isEditing: boolean;
  edit: PickEditState;
  calculatorOpen: boolean;
  onToggleCalculator: () => void;
  onDelete: () => void;
  hold: HoldBadge; // hold type and window, shown on the pick's header
  isArchived: boolean; // set by a manual Archive; completed picks are archived by time and get no Archive button
  onArchiveToggle: () => void;
  chartOpen: boolean;
  onToggleChart: () => void;
}

const money = (n: number) => `${n >= 0 ? "+" : ""}₹${n.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;

// Thesis notes and the status line, tucked inside ▶ Details.
export function PickDetails({ pick, extra }: { pick: { note?: string; source: string; statusLabel?: string }; extra?: ReactNode }) {
  const cleanTags = (pick.note ?? "")
    .replace(/\. Not a validated signal\.?$/i, "")
    .split("·")
    .map((x) => x.trim())
    .filter(Boolean);
  return (
    <details className="mt-1.5 text-[11px] text-zinc-400">
      <summary className="cursor-pointer select-none text-zinc-500 hover:text-zinc-300">▶ Details</summary>
      <div className="mt-1.5 space-y-1 rounded-lg border border-zinc-800/80 bg-zinc-900/60 p-2 text-[10px]">
        {extra}
        <div className="flex flex-wrap gap-1.5">
          <span className="rounded border border-zinc-700/60 bg-zinc-800/80 px-1.5 py-0.5 text-zinc-300">Status: {pick.statusLabel ?? "—"}</span>
          <span className="rounded border border-zinc-700/60 bg-zinc-800/80 px-1.5 py-0.5 text-zinc-300">Plan: Discretionary Paper Setup</span>
          <span className="rounded border border-zinc-700/60 bg-zinc-800/80 px-1.5 py-0.5 text-zinc-400">Source: {pick.source}</span>
        </div>
        {cleanTags.length > 0 && (
          <div className="flex flex-wrap gap-1 pt-0.5">
            {cleanTags.map((tag) => (
              <span key={tag} className="rounded bg-zinc-950/80 px-1.5 py-0.5 font-mono text-zinc-400">{tag}</span>
            ))}
          </div>
        )}
      </div>
    </details>
  );
}

// Zone 1: symbol, direction, day counter, quantity @ entry. The edit form replaces the quantity line while editing.
export function ZoneStockTime(z: PickZoneProps) {
  const { p, meta, analysis, ist, hold, isLong, isEditing, edit } = z;
  return (
    <div>
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-sm font-bold text-white">{p.instrument}</span>
        <span
          className={`inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-bold ${
            isLong ? "border border-emerald-800 bg-emerald-950 text-emerald-400" : "border border-red-800 bg-red-950 text-red-400"
          }`}
        >
          {p.direction}
        </span>
        <span
          data-testid="hold-badge"
          className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${hold.closed ? "bg-zinc-800 text-zinc-400" : "bg-amber-950/60 text-amber-200"}`}
        >
          {hold.text}
        </span>
      </div>
      {isEditing ? (
        <div className="mt-2 space-y-1.5 rounded-lg border border-sky-800/60 bg-zinc-900 p-2 text-xs">
          <label className="flex items-center gap-1.5">
            <span className="w-12 text-[10px] text-zinc-400">Fill ₹</span>
            <input type="number" step="0.05" aria-label={`Edit fill entry for ${p.instrument}`} value={edit.entry} onChange={(e) => edit.setEntry(e.target.value)} className="w-24 rounded border border-zinc-700 bg-zinc-950 px-1.5 py-0.5 text-xs text-zinc-100" />
          </label>
          <label className="flex items-center gap-1.5">
            <span className="w-12 text-[10px] text-zinc-400">Qty</span>
            <input type="number" step="1" min="1" aria-label={`Edit quantity for ${p.instrument}`} value={edit.qty} onChange={(e) => edit.setQty(e.target.value)} className="w-24 rounded border border-zinc-700 bg-zinc-950 px-1.5 py-0.5 text-xs text-zinc-100" />
          </label>
          <label className="flex items-center gap-1.5">
            <span className="w-12 text-[10px] text-zinc-400">Date</span>
            <input type="date" aria-label={`Edit entry date for ${p.instrument}`} max={istToday(new Date())} value={edit.entryDate} onChange={(e) => edit.setEntryDate(e.target.value)} className="rounded border border-zinc-700 bg-zinc-950 px-1.5 py-0.5 text-xs text-zinc-100" />
          </label>
          {meta.isSwing && Number(edit.entry) > 0 && (() => {
            const pct = p.entry != null && p.stopLoss != null ? impliedStopPct(p.entry, p.stopLoss) : SWING_DEFAULT_STOP_PCT;
            const l = recalcSwingLevels(Number(edit.entry), pct);
            return (
              <p className="font-mono text-[11px] text-sky-300">
                Recalculated at ₹{edit.entry}: stop ₹{l.stopLoss} (−{pct}%) · target ₹{l.target1} · BE ₹{l.breakevenTrigger}
              </p>
            );
          })()}
          <div className="flex items-center gap-1.5 pt-0.5">
            <button type="button" disabled={edit.saving} onClick={edit.onSave} className="inline-flex items-center gap-1 rounded bg-sky-600 px-2 py-0.5 text-[11px] font-semibold text-white hover:bg-sky-500 disabled:opacity-60">
              <Check size={11} /> Save Fill
            </button>
            <button type="button" onClick={edit.onCancel} className="rounded border border-zinc-700 px-2 py-0.5 text-[11px] text-zinc-300 hover:bg-zinc-800">Cancel</button>
          </div>
        </div>
      ) : (
        <div className="mt-1.5 font-mono text-xs text-zinc-200">
          {meta.qty} sh @ ₹{p.entry != null ? p.entry.toLocaleString("en-IN", { maximumFractionDigits: 2 }) : "–"}
        </div>
      )}
      <PickDetails
        pick={p}
        extra={
          <div className="grid grid-cols-1 gap-1 font-mono text-[10px] text-zinc-300">
            <div>Saved: {ist.date}{ist.time ? ` · ${ist.time}` : ""}</div>
            {meta.maxExitDate && <div>Max Exit: {meta.maxExitDate}</div>}
            {analysis.rr1 > 0 && <div>R:R 1:{analysis.rr1.toFixed(2)}x</div>}
            {meta.beTrigger != null && (
              <div>
                BE (+1.5R): ₹{meta.beTrigger}
                {p.entry != null && p.stopLoss != null && <span className="text-zinc-500"> = entry + 1.5 × (entry − SL)</span>}
              </div>
            )}
            <div className="text-zinc-400">Odds {analysis.probability}% · break-even win rate {analysis.breakevenWinRate}%</div>
          </div>
        }
      />
    </div>
  );
}

// Zone 2: live price with % change, net P&L after delivery costs as the primary figure, gross as secondary.
export function ZoneLivePnl({ analysis, posPnl }: PickZoneProps) {
  if (!analysis.hasLivePrice) {
    return (
      <span className="inline-flex items-center gap-1 rounded bg-zinc-800 px-2 py-0.5 text-[10px] text-zinc-400">
        <Clock size={10} /> Quote pending
      </span>
    );
  }
  const net = posPnl.estimatedNetPnl;
  return (
    <div className="space-y-0.5">
      <div className="flex items-center gap-1.5 font-mono text-xs">
        <span className="text-[10px] text-zinc-500">LTP</span>
        <span className="font-bold text-white">₹{analysis.livePrice}</span>
        <span className={(analysis.pnlPercent ?? 0) >= 0 ? "text-emerald-400" : "text-red-400"}>
          {(analysis.pnlPercent ?? 0) >= 0 ? "+" : ""}
          {analysis.pnlPercent}%
        </span>
      </div>
      <div className={`text-sm font-bold ${(net ?? 0) >= 0 ? "text-emerald-400" : "text-red-400"}`} title="Estimated net P&L after delivery costs">
        {net == null ? "—" : money(net)}
        <span className="ml-1 text-[10px] font-normal text-zinc-400">est. net after delivery costs</span>
      </div>
      <div className="font-mono text-[11px] text-zinc-500">Gross {posPnl.totalGrossPnl == null ? "—" : money(posPnl.totalGrossPnl)}</div>
    </div>
  );
}

// Zone 3: SL → Entry → T1 bar with the entry tick, the live marker, and plain-English distances.
export function ZoneBar({ p, analysis }: PickZoneProps) {
  const sl = p.stopLoss ?? null;
  const t1 = p.targets?.[0] ?? null;
  const entry = p.entry ?? null;
  if (sl == null || t1 == null || entry == null || t1 === sl) {
    return <span className="text-[11px] text-zinc-500">Levels incomplete</span>;
  }
  const lo = Math.min(sl, t1);
  const hi = Math.max(sl, t1);
  const at = (x: number) => Math.min(100, Math.max(0, ((x - lo) / (hi - lo)) * 100));
  const live = analysis.hasLivePrice ? analysis.livePrice : null;
  return (
    <div className="w-full max-w-xs">
      <div className="flex justify-between font-mono text-[10px]">
        <span className="text-red-400">SL ₹{sl}</span>
        <span className="text-emerald-400">T1 ₹{t1}</span>
      </div>
      <div className="relative mt-1 h-2 rounded-full bg-zinc-800">
        <div className="absolute top-0 h-full w-0.5 bg-white" style={{ left: `${at(entry)}%` }} title={`Entry ₹${entry}`} />
        {live != null && <div className="absolute -top-0.5 h-3 w-1.5 rounded bg-sky-400" style={{ left: `${at(live)}%` }} title={`LTP ₹${live}`} />}
      </div>
      <div className="relative mt-0.5 h-3 font-mono text-[10px] text-zinc-400">
        <span className="absolute -translate-x-1/2 whitespace-nowrap" style={{ left: `${at(entry)}%` }}>Entry ₹{entry}</span>
      </div>
      <div className="mt-1 text-[11px] text-zinc-300">
        {analysis.hasLivePrice && analysis.distanceToStopPercent != null && analysis.distanceToTarget1Percent != null
          ? `${analysis.distanceToStopPercent}% above SL · ${analysis.distanceToTarget1Percent}% to Target`
          : "Distances appear with a live quote"}
      </div>
    </div>
  );
}

// Zone 4: one plain-English action line.
export function ZoneAction({ p, analysis, meta, isCompleted }: PickZoneProps) {
  if (isCompleted) {
    return (
      <div className="space-y-1">
        <span className="inline-flex items-center gap-1 rounded-lg border border-amber-800/80 bg-amber-950/70 px-2.5 py-1 text-xs font-bold text-amber-300">
          <Clock size={12} />
          <span>SESSION COMPLETED</span>
        </span>
        <div className="text-[10px] text-sky-400">👉 Click &ldquo;Clean Completed Picks&rdquo; above to purge from storage.</div>
      </div>
    );
  }
  const action = plainNextAction(p, analysis.hasLivePrice ? analysis.livePrice : null, meta.beTrigger, analysis.distanceToStopPercent ?? null);
  const tone =
    action.tone === "amber"
      ? "border-amber-600 bg-amber-950 text-amber-300"
      : action.tone === "red"
      ? "border-red-600 bg-red-950 text-red-300"
      : "border-sky-700 bg-sky-950/60 text-sky-200";
  return <span className={`inline-block rounded-lg border px-2.5 py-1 text-xs font-semibold leading-snug ${tone}`}>{action.text}</span>;
}

// Controls: Edit (pencil), Calculate, Track, Delete. Same order and labels on desktop and mobile.
export function PickControls({ p, calculatorOpen, edit, onToggleCalculator, onDelete, stacked, isArchived, canArchive, onArchiveToggle, chartOpen, onToggleChart }: {
  p: { id: string; instrument: string };
  calculatorOpen: boolean;
  edit: PickEditState;
  onToggleCalculator: () => void;
  onDelete: () => void;
  stacked?: boolean;
  isArchived: boolean;
  canArchive: boolean; // false for picks already archived by time (completed sessions)
  onArchiveToggle: () => void;
  chartOpen: boolean;
  onToggleChart: () => void;
}) {
  return (
    <div className={stacked ? "flex flex-wrap gap-2" : "flex flex-col items-end gap-1.5"}>
      <button type="button" aria-expanded={chartOpen} aria-label={`Chart for ${p.instrument}`} onClick={onToggleChart} className={`inline-flex min-h-[30px] items-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors ${chartOpen ? "border-sky-500 bg-sky-950 text-sky-200" : "border-zinc-700 text-zinc-300 hover:border-sky-600 hover:text-sky-300"}`}>
        <span>{chartOpen ? "▲ Chart" : "▼ Chart"}</span>
      </button>
      {(canArchive || isArchived) && (
        <button type="button" aria-label={`${isArchived ? "Re-open" : "Archive"} ${p.instrument}`} onClick={onArchiveToggle} className="inline-flex min-h-[30px] items-center gap-1 rounded-md border border-zinc-700 px-2.5 py-1 text-xs text-zinc-300 transition-colors hover:border-sky-600 hover:text-sky-300">
          <span>{isArchived ? "Re-open" : "Archive"}</span>
        </button>
      )}
      <button type="button" onClick={edit.onStart} aria-label={`Edit fill for ${p.instrument}`} title="Edit entry price, quantity and buy date" className="inline-flex min-h-[30px] items-center gap-1 rounded-md border border-zinc-700 px-2.5 py-1 text-xs text-zinc-300 transition-colors hover:border-sky-600 hover:text-sky-300">
        <Pencil size={12} aria-hidden />
        <span>Edit</span>
      </button>
      <button type="button" aria-label={`Calculate investment for ${p.instrument}`} onClick={onToggleCalculator} className={`inline-flex min-h-[30px] items-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors ${calculatorOpen ? "border-sky-500 bg-sky-950 text-sky-200" : "border-zinc-700 text-zinc-300 hover:border-sky-600 hover:bg-sky-950/40 hover:text-sky-300"}`}>
        <Calculator size={12} aria-hidden />
        <span>{calculatorOpen ? "Hide" : "Calculate"}</span>
      </button>
      {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- plain link keeps this standalone client monitor compatible with its jsdom harness */}
      <a href="/opportunity-journal" title="Forward-track this setup in the Opportunity Journal to build statistical validation" className="inline-flex min-h-[30px] items-center gap-1 rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-xs text-zinc-400 transition-colors hover:border-zinc-500 hover:text-zinc-200">
        <Shield size={12} />
        <span>Track</span>
      </a>
      <button type="button" aria-label={`Delete ${p.instrument}`} onClick={onDelete} className="inline-flex min-h-[30px] items-center gap-1 rounded-md border border-zinc-700 px-2.5 py-1 text-xs text-zinc-400 transition-colors hover:border-red-800 hover:bg-red-950/40 hover:text-red-300">
        <Trash2 size={12} aria-hidden />
        <span>Delete</span>
      </button>
    </div>
  );
}

