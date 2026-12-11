// exec-v1.2 post-entry stops. Pure functions only: paperEngine.ts owns the trade state and calls these.
// Layer 1 (underlying invalidation) reads the 5m structure. Layer 2 (hard premium brake) reads the option premium.
// A missing input means the check does not fire; the other layer still protects the trade.

import { expectedRemainingMove, NET_BREAKEVEN_ARM_R, PROFIT_LOCK_ARM_R } from "../lab/postEntryManager.ts";

export const HARD_PREMIUM_STOP_NON_EXPIRY = 0.18;
export const HARD_PREMIUM_STOP_EXPIRY = 0.15;
export const PREMIUM_STOP_SLIPPAGE_BUFFER = 0.02;
export const UNDERLYING_STOP_ATR_FLOOR = 0.3; // the structural stop sits at least this many ATRs from the entry spot

const finitePositive = (x: number | null | undefined): x is number => typeof x === "number" && Number.isFinite(x) && x > 0;

export type UnderlyingDirection = "LONG" | "SHORT";
export const directionOf = (optionType: "CE" | "PE"): UnderlyingDirection => (optionType === "CE" ? "LONG" : "SHORT");

// The entry breakout level: the 5m opening-range high for a CE, the low for a PE. Spot stands in when the range is missing;
// the caller logs that fallback. Null when neither is usable.
export function entryTrigger(
  optionType: "CE" | "PE",
  technical: { openingRangeHigh?: number | null; openingRangeLow?: number | null } | null | undefined,
  spot: number | null | undefined,
): { price: number; fallback: boolean } | null {
  const range = optionType === "CE" ? technical?.openingRangeHigh : technical?.openingRangeLow;
  if (finitePositive(range)) return { price: range, fallback: false };
  if (finitePositive(spot)) return { price: spot, fallback: true };
  return null;
}

// Layer 1 level on the underlying: the tighter of the trigger and VWAP, but no closer to the entry spot than 0.3 ATR.
// Null when any input is missing.
export function underlyingInvalidLevel(i: {
  direction: UnderlyingDirection; trigger: number | null; vwap: number | null; entrySpot: number | null; atr: number | null;
}): number | null {
  if (!finitePositive(i.trigger) || !finitePositive(i.vwap) || !finitePositive(i.entrySpot) || !finitePositive(i.atr)) return null;
  const floor = UNDERLYING_STOP_ATR_FLOOR * i.atr;
  if (i.direction === "LONG") return Math.min(Math.max(i.trigger, i.vwap), i.entrySpot - floor);
  return Math.max(Math.min(i.trigger, i.vwap), i.entrySpot + floor);
}

// A 5m close through the level. Strictly beyond it: a close on the level holds.
export function underlyingInvalidHit(direction: UnderlyingDirection, level: number, close: number): boolean {
  return direction === "LONG" ? close < level : close > level;
}

// Display only: the option premium at which the underlying reaches the level, plus the slippage buffer.
// Null when the premium, delta or spot is missing.
export function premiumStopPrice(i: { premiumNow: number | null; delta: number | null; spotNow: number | null; level: number }): number | null {
  if (!finitePositive(i.premiumNow) || !finitePositive(i.spotNow) || i.delta === null || !Number.isFinite(i.delta)) return null;
  const premiumAtLevel = Math.max(0, i.premiumNow - Math.abs(i.delta) * Math.abs(i.spotNow - i.level));
  return premiumAtLevel * (1 + PREMIUM_STOP_SLIPPAGE_BUFFER);
}

// Layer 2: the premium is down 18% from entry (15% on expiry day). Only a long debit entry can trigger it.
export function hardPremiumStopHit(i: { entryPrice: number; currentPrice: number | null; expiryToday: boolean }): boolean {
  if (!finitePositive(i.entryPrice) || i.currentPrice === null || !Number.isFinite(i.currentPrice)) return false;
  const pct = i.expiryToday ? HARD_PREMIUM_STOP_EXPIRY : HARD_PREMIUM_STOP_NON_EXPIRY;
  return i.currentPrice <= i.entryPrice * (1 - pct);
}

// Layer 3 and TIME_STOP. Reuses the lab's breakeven, arm and reachability helpers (lab/postEntryManager.ts); it does not change them.
export const TIME_STOP_MIN_ELAPSED_MS = 45 * 60_000;
export const TIME_STOP_MAX_NET_R = 0.3;
export const TIME_STOP_MAX_REACHABILITY = 0.4;
export const BE_SLIPPAGE_MIN_SAMPLES = 20;
export const BE_SLIPPAGE_WINDOW = 100;
export const PROFIT_LOCK_CUTOFF_MIN = 14 * 60; // IST minute of day: the giveback threshold changes here

// Breakeven slippage: the 75th percentile of recent exit slippage (bps, nearest rank), or the static fraction when there are
// fewer than BE_SLIPPAGE_MIN_SAMPLES samples. The caller logs which mode was used.
export function breakevenSlippage(samplesBps: number[], staticFraction: number): { fraction: number; mode: "p75" | "static" } {
  if (samplesBps.length < BE_SLIPPAGE_MIN_SAMPLES) return { fraction: staticFraction, mode: "static" };
  const sorted = [...samplesBps].sort((a, b) => a - b);
  return { fraction: sorted[Math.ceil(0.75 * sorted.length) - 1]! / 10_000, mode: "p75" };
}

// Peak-profit giveback that triggers PROFIT_LOCK_EXIT: 45% before 14:00 IST, 35% from 14:00.
export function profitLockGiveback(istMinute: number): number {
  return istMinute < PROFIT_LOCK_CUTOFF_MIN ? 0.45 : 0.35;
}

// Armed at +0.9R peak net R. Exits when the trade has given back the threshold share of its peak.
export function profitLockHit(i: { peakNetR: number | null; netR: number | null; istMinute: number }): boolean {
  if (i.peakNetR === null || i.netR === null || !(i.peakNetR >= PROFIT_LOCK_ARM_R)) return false;
  return (i.peakNetR - i.netR) / i.peakNetR >= profitLockGiveback(i.istMinute);
}

// T1 reachability: the expected further underlying move (5m ATR scaled to minutes left) over the underlying move T1 still needs.
// Null when an input is missing or T1 is already reached (the time stop then does not apply).
export function t1Reachability(i: {
  atr: number | null; minutesLeft: number; target1: number; currentPrice: number | null; delta: number | null;
}): number | null {
  if (!finitePositive(i.atr) || i.currentPrice === null || i.delta === null || Math.abs(i.delta) < 0.05) return null;
  const requiredMove = Math.max(0, i.target1 - i.currentPrice) / Math.abs(i.delta);
  if (requiredMove <= 0) return null;
  return expectedRemainingMove(i.atr, i.minutesLeft) / requiredMove;
}

// TIME_STOP: held 45 minutes, still below +0.3R, T1 not reachable, and the breakeven floor not yet armed.
export function timeStopHit(i: { elapsedMs: number; netR: number | null; reachability: number | null; beFloorActive: boolean }): boolean {
  if (i.netR === null || i.reachability === null || i.beFloorActive) return false;
  return i.elapsedMs >= TIME_STOP_MIN_ELAPSED_MS && i.netR < TIME_STOP_MAX_NET_R && i.reachability < TIME_STOP_MAX_REACHABILITY;
}

// The breakeven floor arms at +0.6R peak net R. Once armed, TIME_STOP is off.
export const beFloorArmed = (peakNetR: number | null | undefined): boolean => typeof peakNetR === "number" && peakNetR >= NET_BREAKEVEN_ARM_R;

// Fail-safe for TIME_STOP: without a usable ATR the reachability cannot be measured, so the pre-D1 45-minute exit applies
// unconditionally. A feed gap must not hold a trade to the 15:10 square-off.
export const atrAvailable = (atr: number | null | undefined): atr is number => finitePositive(atr);
export function atrNullTimeExitHit(i: { elapsedMs: number; atr: number | null | undefined }): boolean {
  return !atrAvailable(i.atr) && i.elapsedMs >= TIME_STOP_MIN_ELAPSED_MS;
}
