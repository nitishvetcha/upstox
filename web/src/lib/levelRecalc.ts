// Pure level recalculation for entry-price edits. Client-safe: no server imports.
// Swing levels follow the swing-v1 engine: stop at a fixed % below entry, target at +2.5R, breakeven at +1.5R (R = stop distance).
export const SWING_DEFAULT_STOP_PCT = 4.5;
export const SWING_TARGET_R = 2.5;
export const SWING_BREAKEVEN_R = 1.5;

const r2 = (n: number) => Math.round(n * 100) / 100;

export interface SwingLevels { stopLoss: number; stopPct: number; target1: number; breakevenTrigger: number; riskPerShare: number }

export function recalcSwingLevels(entry: number, stopPct: number = SWING_DEFAULT_STOP_PCT): SwingLevels {
  const stopLoss = r2(entry * (1 - stopPct / 100));
  const riskPerShare = r2(entry - stopLoss);
  return {
    stopLoss,
    stopPct,
    target1: r2(entry + SWING_TARGET_R * riskPerShare),
    breakevenTrigger: r2(entry + SWING_BREAKEVEN_R * riskPerShare),
    riskPerShare,
  };
}

// The stop percentage implied by a saved stop (for pre-existing picks that carry only a stop price).
export function impliedStopPct(entry: number, stopLoss: number): number {
  return r2(((entry - stopLoss) / entry) * 100);
}

// Long-term review floor: keep the buffer below the entry price that was configured when the holding was saved.
// buffer = (priceAtEvaluation - reviewLevel) / priceAtEvaluation, so the same relative distance moves with the entry.
export function longTermBufferPct(priceAtEvaluation: number, reviewLevel: number): number {
  return r2(((priceAtEvaluation - reviewLevel) / priceAtEvaluation) * 100) / 100;
}

export function recalcLongTermReview(entry: number, bufferFraction: number): number {
  return r2(entry * (1 - bufferFraction));
}

// Position P&L before costs. Delivery charges are added by the server, which owns the charge model.
export function grossPnl(entry: number, ltp: number, qty: number): number {
  return r2((ltp - entry) * qty);
}
