// Post-entry manager for open Strategy Lab option trades (lab lanes only; exec-v1 exits are untouched under the exit-change
// gate). Each paper cycle the lab collector records the 5m momentum per index (recordMomentum), and the paper engine asks
// managePosition what to do with each open lab trade:
//   1. Net breakeven: once the peak net profit reaches +0.6R, the stop floor is entry + round-trip charges + a small buffer.
//   2. Profit lock: after a +0.9R peak, giving back more than 45% of it while 5m structure turns against the trade exits.
//   3. T1 reachability (lanes with a fixed intraday T1 only): keep the trade while T1 is within 2.5x the expected remaining
//      move OR the 5m structure is intact. Exit only when 40% of the window has passed, T1 needs more than 2.5x, AND the
//      structure has broken against the position.
// Missing data (no VWAP, no EMAs, no delta, stale bars) always resolves to HOLD: the manager never exits on a guess.
import { istMinutes, istToday } from "../time.ts";

export const NET_BREAKEVEN_ARM_R = 0.6;
export const PROFIT_LOCK_ARM_R = 0.9;
export const PROFIT_LOCK_KEEP = 0.55;      // exit below 55% of the peak net R (more than 45% given back)
export const T1_REACH_MULTIPLE = 2.5;
export const FADE_MIN_ELAPSED = 0.4;
export const NET_BREAKEVEN_BUFFER_PCT = 0.005; // 0.5% of entry above entry + charges
export const SESSION_EXIT_MIN = 15 * 60 + 15;
const MOMENTUM_MAX_AGE_MS = 15 * 60_000;

export interface Momentum5m {
  at: string;          // start of the newest completed 5m bar
  close: number;
  vwap: number | null;
  ema9: number | null;
  ema21: number | null;
  atr: number | null;  // 5m ATR14 of the underlying
}

const momentumByIndex = new Map<string, Momentum5m>();
export function recordMomentum(index: string, m: Momentum5m): void {
  momentumByIndex.set(index.toLowerCase(), m);
}
// Null when no bar was recorded or the newest is older than 15 minutes (a stalled feed is not a signal).
export function momentumFor(index: string, now: Date): Momentum5m | null {
  const m = momentumByIndex.get(index.toLowerCase());
  return m && now.getTime() - Date.parse(m.at) <= MOMENTUM_MAX_AGE_MS ? m : null;
}
export function _clearMomentumForTesting(): void {
  momentumByIndex.clear();
}

// True when 5m price sits on the wrong side of VWAP AND EMA9 has crossed EMA21 against the trade; null when unknown.
export function structureAgainst(direction: "LONG" | "SHORT", m: Momentum5m | null): boolean | null {
  if (!m || m.vwap === null || m.ema9 === null || m.ema21 === null) return null;
  return direction === "LONG" ? m.close < m.vwap && m.ema9 < m.ema21 : m.close > m.vwap && m.ema9 > m.ema21;
}

// Stop level at which closing the whole position nets at least zero: (entry + round-trip charges per unit), grossed up for
// the modelled exit slippage (the paper fill is the mark x (1 - slippage)), plus a small buffer for the higher exit charges.
export function netBreakevenStop(entry: number, roundTripCosts: number, quantity: number, exitSlippage = 0, bufferPct = NET_BREAKEVEN_BUFFER_PCT): number {
  const perUnit = quantity > 0 ? roundTripCosts / quantity : 0;
  return Math.ceil(((entry + perUnit) / (1 - exitSlippage) + entry * bufferPct) * 100) / 100;
}

// Expected further underlying move: 5m ATR scaled by the square root of the 5m bars left until 15:15 IST.
export function expectedRemainingMove(atr5m: number, minutesLeft: number): number {
  return minutesLeft > 0 ? atr5m * Math.sqrt(minutesLeft / 5) : 0;
}

// Share of the trade's window (entry to 15:15 IST on the entry day) already used, 0..1.
export function elapsedFraction(entry: Date, now: Date): number {
  if (istToday(entry) !== istToday(now)) return 1;
  const start = istMinutes(entry).minutes;
  const span = SESSION_EXIT_MIN - start;
  if (span <= 0) return 1;
  return Math.min(1, Math.max(0, (istMinutes(now).minutes - start) / span));
}

export interface ManageInput {
  direction: "LONG" | "SHORT";
  netR: number | null;      // current net R (unrealized net of charges / risk)
  peakNetR: number | null;  // highest net R seen before this mark
  netBreakeven: number;     // netBreakevenStop for this trade
  momentum: Momentum5m | null;
  // Only for lanes with a fixed intraday T1; null skips the reachability check.
  t1: { requiredMove: number | null; expectedRemainingMove: number | null; elapsedFraction: number } | null;
}

export type ManageAction = "HOLD" | "PROFIT_LOCK_EXIT" | "MOMENTUM_FADE_EXIT";
export interface ManageDecision {
  action: ManageAction;
  peakNetR: number | null;
  stopFloor: number | null; // raise the stop to at least this; null leaves it
  detail: string;
}

export function managePosition(i: ManageInput): ManageDecision {
  const peak = i.netR === null ? i.peakNetR : Math.max(i.peakNetR ?? i.netR, i.netR);
  const stopFloor = peak !== null && peak >= NET_BREAKEVEN_ARM_R ? i.netBreakeven : null;
  const against = structureAgainst(i.direction, i.momentum);
  const hold = (detail: string): ManageDecision => ({ action: "HOLD", peakNetR: peak, stopFloor, detail });

  if (peak !== null && i.netR !== null && peak >= PROFIT_LOCK_ARM_R && i.netR < peak * PROFIT_LOCK_KEEP && against === true) {
    return { action: "PROFIT_LOCK_EXIT", peakNetR: peak, stopFloor, detail: `peak ${peak.toFixed(2)}R, now ${i.netR.toFixed(2)}R, 5m structure against` };
  }
  if (!i.t1) return hold("no fixed intraday T1");
  const { requiredMove, expectedRemainingMove: expected, elapsedFraction: elapsed } = i.t1;
  if (requiredMove === null || expected === null || against === null) return hold("T1 reachability unknown: hold");
  const reachable = requiredMove <= T1_REACH_MULTIPLE * expected;
  if (reachable || against === false) return hold(reachable ? "T1 within reach" : "5m structure intact");
  if (elapsed < FADE_MIN_ELAPSED) return hold("too early in the window");
  return {
    action: "MOMENTUM_FADE_EXIT", peakNetR: peak, stopFloor,
    detail: `T1 needs ${requiredMove.toFixed(1)} vs ${expected.toFixed(1)} expected (> ${T1_REACH_MULTIPLE}x), structure broken, ${Math.round(elapsed * 100)}% of window used`,
  };
}
