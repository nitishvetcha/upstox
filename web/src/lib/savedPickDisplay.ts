import { addWeekdays, SWING_MAX_HOLD_WEEKDAYS } from "./entryDate.ts";
// Pure display & position-level calculations for /saved-picks. No I/O.
import type { SavedPick } from "./savedPicks.ts";
import type { PickLiveAnalysis } from "./savedPickAnalytics.ts";
import { istDay } from "./savedPickFilter.ts";
import { roundTripDeliveryCharges } from "./stockV2/risk.ts";

const r2 = (n: number) => Math.round(n * 100) / 100;
const r1 = (n: number) => Math.round(n * 10) / 10;

export function isCautionWatch(analysis: PickLiveAnalysis): boolean {
  return analysis.verdict === "KEEP" && analysis.verdictTone === "amber";
}

export interface SwingPickDisplayMeta {
  isSwing: boolean;
  setupLabel: string | null;
  qty: number;
  beTrigger: number | null;
  maxExitDate: string | null;
  signalDate: string | null;
  daysHeld: number;
  maxHoldDays: number | null;
  distanceToBePct: number | null;
  distanceToBeRupees: number | null;
  beReached: boolean;
}

function countWeekdaysInclusive(startYmd: string, endYmd: string): number {
  if (endYmd <= startYmd) return 1;
  const start = new Date(`${startYmd}T00:00:00Z`).getTime();
  const end = new Date(`${endYmd}T00:00:00Z`).getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end)) return 1;
  let days = 1; // save/signal day counts as Day 1
  for (let t = start + 86_400_000; t <= end; t += 86_400_000) {
    const dow = new Date(t).getUTCDay();
    if (dow !== 0 && dow !== 6) days++;
  }
  return days;
}

export function extractSwingPickMeta(
  pick: Pick<SavedPick, "instrumentType" | "direction" | "entry" | "stopLoss" | "quantity" | "savedAt" | "note" | "entryDate">,
  livePrice: number | null,
  now = new Date(),
): SwingPickDisplayMeta {
  const note = pick.note ?? "";
  const isSwing = pick.instrumentType === "STOCK" && note.toLowerCase().includes("swing");

  const qtyMatch = note.match(/Qty\s+(\d+)/i);
  const parsedQty = qtyMatch ? Number(qtyMatch[1]) : null;
  const qty =
    pick.quantity != null && Number.isFinite(pick.quantity) && pick.quantity > 0
      ? Math.round(pick.quantity)
      : parsedQty != null && Number.isFinite(parsedQty) && parsedQty > 0
      ? parsedQty
      : isSwing && pick.entry && pick.entry > 0
      ? Math.max(1, Math.floor(10_000 / pick.entry))
      : 1;

  const beMatch = note.match(/BE\s*₹?([0-9]+(?:\.[0-9]+)?)/i);
  const parsedBe = beMatch ? Number(beMatch[1]) : null;
  const beTrigger =
    parsedBe != null && Number.isFinite(parsedBe) && parsedBe > 0
      ? r2(parsedBe)
      : isSwing && pick.entry && pick.stopLoss && pick.entry > 0 && pick.stopLoss > 0
      ? r2(
          pick.direction === "SHORT"
            ? pick.entry - 1.5 * Math.max(0, pick.stopLoss - pick.entry)
            : pick.entry + 1.5 * Math.max(0, pick.entry - pick.stopLoss),
        )
      : null;

  const maxExitMatch = note.match(/Max Exit\s+(\d{4}-\d{2}-\d{2})/i);
  // A recorded buy date is the true start: the 15-day exit follows it, whatever the signal date was.
  const maxExitDate = pick.entryDate && isSwing
    ? addWeekdays(pick.entryDate, SWING_MAX_HOLD_WEEKDAYS)
    : maxExitMatch ? maxExitMatch[1] : null;

  const signalMatch = note.match(/Signal\s+(\d{4}-\d{2}-\d{2})/i);
  const signalDate = signalMatch ? signalMatch[1] : null;

  const setupMatch = note.match(/\b(BREAKOUT|PULLBACK)\b/i);
  const setupLabel = setupMatch ? setupMatch[1].toUpperCase() : null;

  const savedDay = istDay(new Date(pick.savedAt));
  const startDay = pick.entryDate ?? signalDate ?? (savedDay || istDay(now));
  const daysHeld = countWeekdaysInclusive(startDay, istDay(now));
  const maxHoldDays = isSwing || maxExitDate ? 15 : null;

  let distanceToBePct: number | null = null;
  let distanceToBeRupees: number | null = null;
  let beReached = false;
  if (livePrice != null && Number.isFinite(livePrice) && livePrice > 0 && beTrigger != null && beTrigger > 0) {
    if (pick.direction === "SHORT") {
      beReached = livePrice <= beTrigger;
      distanceToBeRupees = r2(Math.max(0, livePrice - beTrigger));
      distanceToBePct = r1((distanceToBeRupees / livePrice) * 100);
    } else {
      beReached = livePrice >= beTrigger;
      distanceToBeRupees = r2(Math.max(0, beTrigger - livePrice));
      distanceToBePct = r1((distanceToBeRupees / livePrice) * 100);
    }
  }

  return {
    isSwing,
    setupLabel,
    qty,
    beTrigger,
    maxExitDate,
    signalDate,
    daysHeld,
    maxHoldDays,
    distanceToBePct,
    distanceToBeRupees,
    beReached,
  };
}

export interface PositionPnlSummary {
  qty: number;
  totalGrossPnl: number | null;
  estimatedNetPnl: number | null;
  estimatedDeliveryCosts: number | null;
}

export function computePositionPnl(
  pick: Pick<SavedPick, "instrumentType" | "direction" | "entry">,
  analysis: PickLiveAnalysis,
  qty: number,
): PositionPnlSummary {
  if (!analysis.hasLivePrice || analysis.pnlPerUnit == null || analysis.livePrice == null) {
    return { qty, totalGrossPnl: null, estimatedNetPnl: null, estimatedDeliveryCosts: null };
  }
  const totalGrossPnl = r2(analysis.pnlPerUnit * qty);
  if (pick.instrumentType === "STOCK" && pick.entry && pick.entry > 0 && qty > 0) {
    const side = pick.direction === "SHORT" ? "SHORT" : "LONG";
    const charges = roundTripDeliveryCharges(side, pick.entry, analysis.livePrice, qty, false);
    const estimatedDeliveryCosts = r2(charges.total);
    const estimatedNetPnl = r2(totalGrossPnl - estimatedDeliveryCosts);
    return { qty, totalGrossPnl, estimatedNetPnl, estimatedDeliveryCosts };
  }
  return { qty, totalGrossPnl, estimatedNetPnl: null, estimatedDeliveryCosts: null };
}
