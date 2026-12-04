// lab-candle-5m premium rules and the adapter that turns a lab contract into the Analysis shape that
// processRecommendation consumes (pure). Lab trades carry no factor score: the opening-range breakout is the setup.
import type { Analysis, Leg, OptionRow, Quote, Snapshot, TradePlan } from "../types.ts";
import { chainMetrics } from "../services/optionChainAnalytics.ts";
import { executionBlockFor } from "../services/executionFilters.ts";
import { r2 } from "../paperMath.ts";

// Decision 4: -25% premium stop, Target 1 at +1.5R, stop moved to entry at +1R (the breakeven trail).
export const CANDLE_STOP_PCT = 0.25;
export const CANDLE_TARGET_R = 1.5;
export const CANDLE_BREAKEVEN_R = 1;

export interface CandlePremiumLevels {
  risk: number;
  stop: number;
  target1: number;
  breakeven: number;
}

export function candlePremiumLevels(entry: number): CandlePremiumLevels {
  const risk = r2(entry * CANDLE_STOP_PCT);
  return {
    risk,
    stop: r2(entry - risk),
    target1: r2(entry + CANDLE_TARGET_R * risk),
    breakeven: r2(entry + CANDLE_BREAKEVEN_R * risk),
  };
}

// Lab trades only: once the mark is +1R above entry the stop moves to entry. Returns the new stop, or null for no move.
export function labBreakevenStop(trade: { entryPrice: number; stopLoss: number; currentPrice: number | null }): number | null {
  const risk = trade.entryPrice - trade.stopLoss;
  if (!(risk > 0) || trade.currentPrice === null) return null;
  return trade.currentPrice >= trade.entryPrice + risk ? trade.entryPrice : null;
}

// The chain row closest to spot. Ties go to the lower strike, so the choice is deterministic.
export function atmRow(chain: OptionRow[], spot: number): OptionRow | null {
  let best: OptionRow | null = null;
  for (const row of chain) {
    const distance = Math.abs(row.strike - spot);
    const bestDistance = best ? Math.abs(best.strike - spot) : Infinity;
    if (distance < bestDistance || (distance === bestDistance && best && row.strike < best.strike)) best = row;
  }
  return best;
}

export interface LabContract {
  direction: "LONG" | "SHORT";
  strike: number;
  optionType: "CE" | "PE";
}

// Builds the Analysis for one lab contract from a fresh snapshot. Never throws: a contract without an executable
// quote yields status NO TRADE with the reason in blockers, which processRecommendation refuses.
export function buildLabAnalysis(snapshot: Snapshot, contract: LabContract, now: Date): Analysis {
  const row = snapshot.chain.find((r) => r.strike === contract.strike) ?? null;
  const quote: Quote | null = row ? (contract.optionType === "CE" ? row.call : row.put) : null;
  let blocker: string | null = null;
  if (!quote) blocker = `contract ${contract.strike} ${contract.optionType} is not in the live chain`;
  else if (!(quote.bid && quote.bid > 0) || !(quote.ask && quote.ask > 0)) blocker = "no executable two-sided quote";
  else {
    const block = executionBlockFor({
      label: `${contract.strike} ${contract.optionType}`,
      isCommodity: false,
      bid: quote.bid,
      ask: quote.ask,
      oi: quote.oi,
      volume: quote.volume,
      expiry: snapshot.expiry,
      now,
    });
    if (block) blocker = block.message;
  }

  let plan: TradePlan | null = null;
  if (quote && !blocker) {
    const ask = quote.ask!;
    const levels = candlePremiumLevels(ask);
    const leg: Leg = { side: "BUY", type: contract.optionType, strike: contract.strike, ltp: quote.ltp };
    plan = {
      strategy: "Lab Candle 5m ORB",
      legs: [leg],
      credit: false,
      entry: ask,
      entryZone: [quote.bid!, ask],
      stop: levels.stop,
      target1: levels.target1,
      target2: levels.target1, // one target only: lab exits at Target 1 or on the time stop
      rr: CANDLE_TARGET_R,
      maxLoss: null, // premium paid
      maxProfit: null, // open-ended
      breakevens: [contract.optionType === "CE" ? contract.strike + ask : contract.strike - ask],
      score: 0,
      rejected: null,
    };
  }

  // Lab signals carry no factor score (total 0, no factors, confidence 0). The regime is the signal direction.
  const regime = contract.direction === "LONG" ? ("BULLISH" as const) : ("BEARISH" as const);
  return {
    snapshot,
    chain: chainMetrics(snapshot, now),
    factors: [],
    total: 0,
    bias: regime,
    regime,
    volatilityRegime: snapshot.technical?.volatilityRegime ?? null,
    setup: "VALID SETUP",
    candidates: plan ? [plan] : [],
    plan,
    status: plan ? "TRADE" : "NO TRADE",
    blockers: blocker ? [blocker] : [],
    stale: [],
    risks: [],
  };
}
