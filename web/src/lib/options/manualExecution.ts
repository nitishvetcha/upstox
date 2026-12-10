// Manual-execution numbers for the /opportunities cards. Pure functions, all money per lot in rupees.
// Costs are the engine's post-cost schedule (BASIC_PLAN_COSTS: brokerage, STT, exchange, SEBI, stamp, GST).

export const MIN_NET_RR = 1.5;
export const QUOTE_STALE_SECONDS = 60;

const COMMODITY_UNDERLYINGS = new Set(["CRUDEOIL", "NATURALGAS", "GOLDM", "SILVERM"]);

/** Net rupees at target: reward on the move minus round-trip costs. */
export function netAtTarget(entry: number, target: number, lotSize: number, costs: number): number {
  return (target - entry) * lotSize - costs;
}

/** Net rupees at stop, as a negative number: loss on the move plus round-trip costs. */
export function netAtStop(entry: number, stop: number, lotSize: number, costs: number): number {
  return -((entry - stop) * lotSize + costs);
}

/**
 * The single-leg card's money figures, all from the card's own entry/stop/T1 and one lot size, so they reconcile.
 * (The pricing model's estimatedValues reprice T1/stop separately and must not be mixed into these rows.)
 * Breakeven is the per-unit underlying level at expiry: strike ± (premium + round-trip charges per unit).
 */
export function cardMoney(input: {
  entry: number; stop: number; target1: number; strike: number; optionType: "CE" | "PE"; lotSize: number; costs: number;
}): { capital: number; maxLoss: number; breakeven: number; netAtT1: number; netAtStop: number } {
  const { entry, stop, target1, strike, optionType, lotSize: L, costs: C } = input;
  const perUnit = entry + C / L;
  const r = (v: number) => Math.round(v * 100) / 100;
  return {
    capital: r(entry * L),
    maxLoss: r(entry * L),
    breakeven: r(optionType === "CE" ? strike + perUnit : strike - perUnit),
    netAtT1: r(netAtTarget(entry, target1, L, C)),
    netAtStop: r(netAtStop(entry, stop, L, C)),
  };
}

/**
 * Highest entry premium at which net reward / net risk still meets minNetRr, with costs held at the signal's value.
 * Solves (T - E)·L - C = m·((E - S)·L + C) for E. Returns null when no entry above the stop can meet the ratio.
 */
export function maxEntryForNetRr(input: {
  target1: number;
  stop: number;
  lotSize: number;
  costs: number;
  minNetRr?: number;
}): number | null {
  const m = input.minNetRr ?? MIN_NET_RR;
  const { target1: t, stop: s, lotSize: L, costs: C } = input;
  if (!(L > 0) || !Number.isFinite(t) || !Number.isFinite(s) || !Number.isFinite(C)) return null;
  const e = (t * L + m * s * L - (1 + m) * C) / ((1 + m) * L);
  if (!(e > s)) return null;
  return Math.floor(e * 100) / 100; // round down to paise so the ceiling never sits above the math
}

export type SpreadQuality = "TIGHT" | "MODERATE" | "WIDE";

/** Tight at or under 2% of mid, moderate up to 5%, wide above. Null when the spread is unknown. */
export function spreadQuality(spreadPct: number | null | undefined): SpreadQuality | null {
  if (spreadPct == null || !Number.isFinite(spreadPct)) return null;
  if (spreadPct <= 2) return "TIGHT";
  if (spreadPct <= 5) return "MODERATE";
  return "WIDE";
}

/** Seconds since the exchange last traded this contract, or null when the timestamp is missing or invalid. */
export function quoteAgeSeconds(lastTradeTime: string | null | undefined, now: Date): number | null {
  if (!lastTradeTime) return null;
  const t = Date.parse(lastTradeTime);
  if (!Number.isFinite(t)) return null;
  return Math.max(0, (now.getTime() - t) / 1000);
}

/** Human label for the square-off the card counts down to. */
// The card's quote badge. Quote freshness is when the bid/ask response arrived (the page's live quote, else the scan's
// contract quote), not when the contract last traded: a quiet contract with a live two-sided book is not stale. It still
// fails closed: a response older than QUOTE_STALE_SECONDS, or one without both bid and ask, is STALE. The last print's age
// is shown alongside for information.
export interface QuoteBadge { text: string; stale: boolean; known: boolean }
export function quoteBadge(
  c: { liveLtpAt?: string | null; liveBid?: number | null; liveAsk?: number | null; liveLastTradeTime?: string | null; quoteResponseTime?: string | null; bid?: number | null; ask?: number | null; lastTradeTime?: string | null },
  now: Date,
): QuoteBadge {
  const live = c.liveLtpAt != null;
  const age = quoteAgeSeconds(live ? c.liveLtpAt : c.quoteResponseTime, now);
  const bid = live ? c.liveBid : c.bid;
  const ask = live ? c.liveAsk : c.ask;
  const lastPrint = quoteAgeSeconds(live ? c.liveLastTradeTime ?? c.lastTradeTime : c.lastTradeTime, now);
  const print = lastPrint == null ? "" : ` · last trade ${lastPrint < 120 ? `${Math.round(lastPrint)}s` : `${Math.round(lastPrint / 60)}m`} ago`;
  if (age == null) return { text: "Quote age unknown", stale: true, known: false };
  if (!(bid != null && bid > 0 && ask != null && ask > 0)) return { text: `Quote STALE: no two-sided bid/ask${print}`, stale: true, known: true };
  if (age > QUOTE_STALE_SECONDS) return { text: `Quote: ${Math.round(age)}s ago (STALE)${print}`, stale: true, known: true };
  return { text: `Quote: ${Math.round(age)}s ago${print}`, stale: false, known: true };
}

export function sessionCutoffLabel(underlying: string): string {
  return COMMODITY_UNDERLYINGS.has(underlying.toUpperCase()) ? "23:15 IST" : "15:15 IST";
}

/** Minutes until the session square-off: 15:15 IST for NSE/BSE, 23:15 IST for MCX. Zero once passed. */
export function minutesToSessionCutoff(now: Date, underlying: string): number {
  const istMinutes = (() => {
    const ist = new Date(now.getTime() + 5.5 * 60 * 60 * 1000);
    return ist.getUTCHours() * 60 + ist.getUTCMinutes();
  })();
  const cutoff = COMMODITY_UNDERLYINGS.has(underlying.toUpperCase()) ? 23 * 60 + 15 : 15 * 60 + 15;
  return Math.max(0, cutoff - istMinutes);
}
