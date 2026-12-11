// One-position-per-index guard. Exec-V1 and the Option Runner can both fire on the same underlying on the same day,
// so this badge says when the operator's manual journal already shows an open real-money position on that index.
//
// It is a warning, not a block: the app cannot see the real Upstox book, only what the operator recorded.
import type { ManualTrade } from "@/lib/services/manualTradeLog";

export const DOUBLE_EXPOSURE_TITLE = "ALREADY EXPOSED ON THIS INDEX";

export function doubleExposureText(open: ManualTrade): string {
  const lots = open.lots === 1 ? "1 lot" : `${open.lots} lots`;
  return `Real-money position already open: ${open.contract} (${lots}, ${open.lane}). Taking this too would double your exposure to ${open.underlying}.`;
}

/** Renders nothing when no manual position is open on this underlying. */
export function DoubleExposureBadge({ open }: { open: ManualTrade | null | undefined }) {
  if (!open) return null;
  return (
    <div
      role="status"
      aria-label={DOUBLE_EXPOSURE_TITLE}
      className="mt-2 rounded border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-200"
    >
      <span className="font-semibold">⚠️ {DOUBLE_EXPOSURE_TITLE}</span>
      <p className="mt-1 text-amber-100/90">{doubleExposureText(open)}</p>
    </div>
  );
}
