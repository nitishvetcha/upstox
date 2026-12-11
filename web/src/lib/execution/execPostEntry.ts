// exec-v1.2 post-entry stops. Pure functions only: paperEngine.ts owns the trade state and calls these.
// Layer 1 (underlying invalidation) reads the 5m structure. Layer 2 (hard premium brake) reads the option premium.
// A missing input means the check does not fire; the other layer still protects the trade.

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
