// Replays both lab profiles over one instrument's 1-minute bars and summarises the result (pure).
// Basis: the underlying price series. No option premium history is stored, so R is measured on price and Net R is
// not computed (see netR below).
import type { Candle } from "../types.ts";
import { dailyContext, resampleSessions, type DailyContext } from "./bars.ts";
import { scanCandle5m } from "./candle5m.ts";
import { scanPullback5m } from "./pullback5m.ts";
import { simulateLabSignal, type LabTradeResult } from "./simulate.ts";
import type { LabProfile, LabSignal } from "./profiles.ts";
import type { LabGrade } from "./scoring.ts";

export const BACKTEST_BASIS = "UNDERLYING_PRICE_PROXY";
export const NET_R_NOTE = "not computed: no option premium history is stored, so costs cannot be applied";

// The intraday simulator covers the two intraday lanes. The options runner is held overnight, which it does not model,
// so it has no plan here and replays to no trades.
// `daily` is the prior-session context (dailyContext in bars.ts); only the candle lane's opening-range gate reads it.
const PLAN: Partial<Record<LabProfile, { barMinutes: number; scan: (session: Candle[], daily: DailyContext | null) => LabSignal[] }>> = {
  "lab-candle-5m": { barMinutes: 5, scan: (session, daily) => scanCandle5m(session, daily) },
  "lab-scalp-2m": { barMinutes: 5, scan: (session) => scanPullback5m(session) },
};

export function replayLabProfile(profile: LabProfile, minuteBars: Candle[], timed: boolean): LabTradeResult[] {
  const plan = PLAN[profile];
  if (!plan) return [];
  const { barMinutes, scan } = plan;
  const results: LabTradeResult[] = [];
  const sessions = resampleSessions(minuteBars, barMinutes);
  for (let s = 0; s < sessions.length; s++) {
    const session = sessions[s]!;
    // At most one open trade per underlying per profile, as the live collector enforces: a signal that fires while the last
    // trade is still open is skipped, so one move cannot stack entries.
    let busyUntil = -Infinity;
    for (const signal of scan(session, dailyContext(sessions, s))) {
      if (Date.parse(signal.signalTime) < busyUntil) continue;
      const result = simulateLabSignal(signal, session, barMinutes, timed);
      if (!result) continue;
      results.push(result);
      busyUntil = Date.parse(result.exitTime);
    }
  }
  return results;
}

export interface LabBacktestSummary {
  profile: LabProfile;
  basis: typeof BACKTEST_BASIS;
  trades: number;
  wins: number;
  losses: number;
  winRate: number | null;
  grossR: number;
  avgGrossR: number | null;
  profitFactor: number | null;
  netR: null;
  netRNote: typeof NET_R_NOTE;
}

const round = (n: number) => Math.round(n * 1000) / 1000;

export const GRADE_ORDER: LabGrade[] = ["A+", "A", "B", "C"];

// One summary per conviction grade, so the report shows whether higher grades earn more R.
export function summarizeByGrade(profile: LabProfile, results: LabTradeResult[]): { grade: LabGrade; summary: LabBacktestSummary }[] {
  return GRADE_ORDER.map((grade) => ({ grade, summary: summarizeReplay(profile, results.filter((r) => r.grade === grade)) }));
}

export function summarizeReplay(profile: LabProfile, results: LabTradeResult[]): LabBacktestSummary {
  const rs = results.map((r) => r.grossR);
  const wins = rs.filter((r) => r > 0);
  const losses = rs.filter((r) => r < 0);
  const grossR = rs.reduce((sum, r) => sum + r, 0);
  const lossSum = Math.abs(losses.reduce((sum, r) => sum + r, 0));
  return {
    profile,
    basis: BACKTEST_BASIS,
    trades: rs.length,
    wins: wins.length,
    losses: losses.length,
    winRate: rs.length ? round(wins.length / rs.length) : null,
    grossR: round(grossR),
    avgGrossR: rs.length ? round(grossR / rs.length) : null,
    profitFactor: lossSum > 0 ? round(wins.reduce((sum, r) => sum + r, 0) / lossSum) : null,
    netR: null,
    netRNote: NET_R_NOTE,
  };
}
