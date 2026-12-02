// Plain-English next action for a saved pick. Pure display logic: it reads the levels and never changes them.
// Plain-English next action from the live price and the existing levels. Display only: no calculation changes.
// Swing-v1 starts at a -4.5% stop, so the warning waits until a position is within 2.5% of its stop.
export const NEAR_STOP_PCT = 2.5;

export function plainNextAction(p: { stopLoss?: number | null; targets?: number[] }, live: number | null, beTrigger: number | null, distanceToStopPercent: number | null): { tone: "amber" | "red" | "sky"; text: string } {
  const sl = p.stopLoss ?? null;
  const t1 = p.targets?.[0] ?? null;
  const fmt = (n: number) => n.toLocaleString("en-IN", { maximumFractionDigits: 2 });
  const fixed = (n: number) => n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (live != null && beTrigger != null && beTrigger > 0 && Math.abs(live - beTrigger) / beTrigger <= 0.01) {
    return { tone: "amber", text: `Almost at Breakeven Trigger (₹${Math.round(beTrigger).toLocaleString("en-IN")}) — prepare to move GTT SL to Entry` };
  }
  if (live != null && sl != null && distanceToStopPercent != null && distanceToStopPercent <= NEAR_STOP_PCT) {
    return { tone: "red", text: `Near Stop-Loss (₹${fixed(sl)}) — let GTT handle exit, do not average down` };
  }
  return { tone: "sky", text: `On Track — hold for Target ₹${t1 != null ? fmt(t1) : "–"}, keep SL at ₹${sl != null ? fixed(sl) : "–"}` };
}

