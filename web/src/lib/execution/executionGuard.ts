// Entry guard: a hard daily loss lockout and a concurrent-risk cap. Pure. It decides whether a NEW entry may open; it never
// closes or changes an open position.
export interface GuardConfig {
  maxDailyLossR: number;        // lockout at or below this many R, realised + unrealised, today
  maxDailyLossRs: number;       // lockout at or below minus this many rupees, realised + unrealised, today
  maxConcurrentPositions: number;
  maxOpenRiskPct: number;       // open risk as a percent of capital
}
export const DEFAULT_GUARD: GuardConfig = { maxDailyLossR: -2, maxDailyLossRs: 5_000, maxConcurrentPositions: 3, maxOpenRiskPct: 6 };

export interface GuardState {
  realizedR: number;
  unrealizedR: number;
  realizedRs: number;
  unrealizedRs: number;
  openPositions: number;
  openRiskRs: number;
  capitalRs: number;
}

export interface GuardDecision { allowed: boolean; lockedOut: boolean; reasons: string[] }

export function evaluateEntryGuard(state: GuardState, config: GuardConfig = DEFAULT_GUARD): GuardDecision {
  const reasons: string[] = [];
  const dayR = state.realizedR + state.unrealizedR;
  const dayRs = state.realizedRs + state.unrealizedRs;
  const lockedR = dayR <= config.maxDailyLossR;
  const lockedRs = dayRs <= -config.maxDailyLossRs;
  if (lockedR) reasons.push(`daily loss ${dayR.toFixed(2)}R reached the ${config.maxDailyLossR}R lockout`);
  if (lockedRs) reasons.push(`daily loss ₹${Math.round(-dayRs)} reached the ₹${config.maxDailyLossRs} lockout`);
  if (state.openPositions >= config.maxConcurrentPositions) reasons.push(`${state.openPositions} open positions: cap is ${config.maxConcurrentPositions}`);
  const riskPct = state.capitalRs > 0 ? (state.openRiskRs / state.capitalRs) * 100 : Number.POSITIVE_INFINITY;
  if (riskPct >= config.maxOpenRiskPct) reasons.push(`open risk ${riskPct.toFixed(2)}% of capital: cap is ${config.maxOpenRiskPct}%`);
  return { allowed: reasons.length === 0, lockedOut: lockedR || lockedRs, reasons };
}
