// My Portfolio Health: one rating per held stock. Pure: the route supplies the numbers (ltp, EMA200 from daily closes,
// P/E and P/B against sector medians, promoter pledge, corporate events). Any missing input is WATCH, never HOLD.
import { ema } from "./technicalAnalysis.ts";
import { isTradingDay } from "../time.ts";

export const PLEDGE_LIMIT_PCT = 15;
export const EVENT_WINDOW_SESSIONS = 3;
export type HealthRating = "HOLD" | "WATCH" | "TRIM";

const shiftDay = (ymd: string, days: number) => new Date(Date.parse(`${ymd}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

// The latest EMA(200) of the daily closes, or null when there are fewer than 200 closes.
export function ema200Of(closes: readonly number[]): number | null {
  const series = ema([...closes], 200);
  return series[series.length - 1] ?? null;
}

// True when an event date falls within `sessions` NSE trading days either side of `today` (both IST YYYY-MM-DD).
export function eventNear(eventDays: readonly string[], today: string, sessions = EVENT_WINDOW_SESSIONS): boolean {
  const window = new Set<string>([today]);
  for (const step of [-1, 1]) {
    let counted = 0;
    for (let d = today; counted < sessions; ) {
      d = shiftDay(d, step);
      if (isTradingDay(d)) {
        window.add(d);
        counted++;
      }
    }
  }
  return eventDays.some((d) => window.has(d));
}

export interface HealthInput {
  ltp: number | null;
  ema200: number | null;
  pe: number | null;
  sectorPe: number | null;
  pb: number | null;
  sectorPb: number | null;
  pledgePct: number | null;
  eventNear: boolean;
}

export interface HealthScore {
  rating: HealthRating;
  reasons: string[];
}

export function scoreHolding(i: HealthInput): HealthScore {
  const reasons: string[] = [];
  const missing = (Object.entries({ ltp: i.ltp, ema200: i.ema200, pe: i.pe, sectorPe: i.sectorPe, pb: i.pb, sectorPb: i.sectorPb, pledge: i.pledgePct })
    .filter(([, v]) => v === null)
    .map(([k]) => k));
  const elevated = (i.pe !== null && i.sectorPe !== null && i.pe > i.sectorPe) || (i.pb !== null && i.sectorPb !== null && i.pb > i.sectorPb);
  const belowTrend = i.ltp !== null && i.ema200 !== null ? i.ltp < i.ema200 : null;
  const pledgeHigh = i.pledgePct !== null && i.pledgePct > PLEDGE_LIMIT_PCT;

  // TRIM: pledge above the limit, or below EMA200 with a stretched valuation.
  if (pledgeHigh) reasons.push(`promoter pledge ${i.pledgePct}% is above ${PLEDGE_LIMIT_PCT}%`);
  if (belowTrend === true && elevated) reasons.push("below EMA200 with valuation above the sector median");
  if (pledgeHigh || (belowTrend === true && elevated)) return { rating: "TRIM", reasons };

  // WATCH: any caution, or any missing input (not green on incomplete data).
  if (elevated) reasons.push("valuation above the sector median");
  if (belowTrend === true) reasons.push("below EMA200");
  if (i.eventNear) reasons.push(`corporate event within ${EVENT_WINDOW_SESSIONS} trading sessions`);
  if (missing.length) reasons.push(`missing: ${missing.join(", ")}`);
  if (reasons.length) return { rating: "WATCH", reasons };

  return { rating: "HOLD", reasons: ["price above EMA200, valuation at or below the sector median, pledge within limit, no event nearby"] };
}
