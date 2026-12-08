import { addWeekdays, SWING_MAX_HOLD_WEEKDAYS } from "./entryDate.ts";
// Pure display & position-level calculations for /saved-picks. No I/O.
import type { SavedPick } from "./savedPicks.ts";
import type { PickLiveAnalysis } from "./savedPickAnalytics.ts";
import { isIntradayPick, isPickCompleted, istDay, MCX_INSTRUMENT } from "./savedPickFilter.ts";
import { roundTripDeliveryCharges } from "./stockV2/risk.ts";
import { stockCharges } from "./lab/stocks.ts";
import { istMinutes } from "./time.ts";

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

// Net P&L for stock picks. Intraday picks use the intraday schedule (0.025% STT on sell, no DP charge); swing and
// positional holds use the delivery schedule. Option picks carry no modelled costs here.
export function computePositionPnl(
  pick: Pick<SavedPick, "instrumentType" | "direction" | "entry" | "note">,
  analysis: PickLiveAnalysis,
  qty: number,
): PositionPnlSummary {
  if (!analysis.hasLivePrice || analysis.pnlPerUnit == null || analysis.livePrice == null) {
    return { qty, totalGrossPnl: null, estimatedNetPnl: null, estimatedDeliveryCosts: null };
  }
  const totalGrossPnl = r2(analysis.pnlPerUnit * qty);
  if (pick.instrumentType === "STOCK" && pick.entry && pick.entry > 0 && qty > 0) {
    const side = pick.direction === "SHORT" ? "SHORT" : "LONG";
    const estimatedDeliveryCosts = isIntradayPick(pick)
      ? r2(stockCharges(side, pick.entry, analysis.livePrice, qty))
      : r2(roundTripDeliveryCharges(side, pick.entry, analysis.livePrice, qty, false).total);
    const estimatedNetPnl = r2(totalGrossPnl - estimatedDeliveryCosts);
    return { qty, totalGrossPnl, estimatedNetPnl, estimatedDeliveryCosts };
  }
  return { qty, totalGrossPnl, estimatedNetPnl: null, estimatedDeliveryCosts: null };
}

// ── Hold type and session countdown ───────────────────────────────────────────

export type HoldType = "INTRADAY" | "MCX" | "RUNNER" | "SWING" | "POSITIONAL" | "OPTION_EXPIRY";
export interface HoldBadge { type: HoldType; text: string; closed: boolean }

const RUNNER_MAX_TRADING_DAYS = 3; // lab-options-runner maxTradingDays (profiles.ts)
const INTRADAY_CLOSE_MIN = 15 * 60 + 15; // 15:15 IST square-off
const MCX_CLOSE_MIN = 23 * 60 + 30; // 23:30 IST

// Remaining time as "1h 20m" or "45m".
function remainingText(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h > 0 ? `${h}h ${String(m).padStart(2, "0")}m` : `${m}m`;
}

// Hold type from the instrument and note. Runner and swing picks are recognised by their notes (see savedPickFilter).
export function holdTypeOf(p: Pick<SavedPick, "instrument" | "instrumentType" | "note">): HoldType {
  if (MCX_INSTRUMENT.test(p.instrument)) return "MCX";
  const note = (p.note ?? "").toLowerCase();
  if (note.includes("runner")) return "RUNNER";
  if (note.includes("swing")) return "SWING";
  if (isIntradayPick(p)) return "INTRADAY";
  if (p.instrumentType === "INDEX_OPTION" || p.instrumentType === "STOCK_OPTION") return "OPTION_EXPIRY";
  return "POSITIONAL";
}

// The badge text: hold type, the close it runs to, and the time left in the window.
export function holdBadge(
  p: Pick<SavedPick, "instrument" | "instrumentType" | "note" | "savedAt" | "entryDate">,
  now: Date,
  meta: { daysHeld: number; maxHoldDays: number | null },
): HoldBadge {
  const type = holdTypeOf(p);
  const closed = isPickCompleted(p as SavedPick, now);
  const minutesNow = istMinutes(now).minutes;
  const sameDay = istDay(new Date(p.savedAt)) === istDay(now);

  if (type === "INTRADAY") {
    if (closed) return { type, closed, text: "INTRADAY · squared off 15:15 IST" };
    const left = INTRADAY_CLOSE_MIN - minutesNow;
    const tail = sameDay && left > 0 ? ` (${remainingText(left)})` : "";
    return { type, closed, text: `INTRADAY · closes 15:15 IST${tail}` };
  }
  if (type === "MCX") {
    if (closed) return { type, closed, text: "MCX · closed 23:30 IST" };
    const left = MCX_CLOSE_MIN - minutesNow;
    const tail = sameDay && left > 0 ? ` (${remainingText(left)})` : "";
    return { type, closed, text: `MCX · closes 23:30 IST${tail}` };
  }
  if (type === "RUNNER") {
    const start = p.entryDate ?? istDay(new Date(p.savedAt));
    const day = countWeekdaysInclusive(start, istDay(now));
    return { type, closed, text: `RUNNER · day ${day} of up to ${RUNNER_MAX_TRADING_DAYS}d` };
  }
  if (type === "SWING") {
    return { type, closed, text: `SWING · day ${meta.daysHeld} of ${meta.maxHoldDays ?? 15}` };
  }
  if (type === "OPTION_EXPIRY") {
    const expiry = p.instrument.match(/\b(\d{4}-\d{2}-\d{2})\b/)?.[1];
    if (closed) return { type, closed, text: "OPTION · expired" };
    return { type, closed, text: expiry ? `OPTION · expires ${expiry} 15:30 IST` : "OPTION · expiry unknown" };
  }
  return { type, closed, text: `POSITIONAL · held ${meta.daysHeld}d` };
}

// ── Header totals ─────────────────────────────────────────────────────────────

export interface PickTotalsRow {
  entry: number | null;
  stopLoss: number | null;
  qty: number;
  pnl: PositionPnlSummary;
}

export interface PickTotals {
  gross: number | null; // ₹, every pick with a live price
  net: number | null; // ₹, only picks with modelled costs (stocks)
  netPriced: number;
  totalR: number | null; // sum of R over picks with a stop; each uses net ₹ when priced, else gross
  rPriced: number;
}

// R = P&L / ((entry − SL) × qty). The absolute distance makes SHORT picks come out the same way.
export function pickTotals(rows: PickTotalsRow[]): PickTotals {
  let gross: number | null = null;
  let net: number | null = null;
  let netPriced = 0;
  let totalR: number | null = null;
  let rPriced = 0;
  for (const r of rows) {
    const g = r.pnl.totalGrossPnl;
    if (g !== null) gross = r2((gross ?? 0) + g);
    const n = r.pnl.estimatedNetPnl;
    if (n !== null) {
      net = r2((net ?? 0) + n);
      netPriced++;
    }
    const pnl = n ?? g;
    if (pnl !== null && r.entry != null && r.stopLoss != null && r.qty > 0) {
      const risk = Math.abs(r.entry - r.stopLoss) * r.qty;
      if (risk > 0) {
        totalR = r2((totalR ?? 0) + pnl / risk);
        rPriced++;
      }
    }
  }
  return { gross, net, netPriced, totalR, rPriced };
}
