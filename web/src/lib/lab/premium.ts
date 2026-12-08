// Lab premium rules and the adapter that turns a lab contract into the Analysis shape processRecommendation consumes
// (pure). Lab trades carry no factor score: the signal pattern is the setup. Every number comes from LAB_RULES.
import type { Analysis, Leg, OptionRow, Quote, Snapshot, TradePlan } from "../types.ts";
import { chainMetrics } from "../services/optionChainAnalytics.ts";
import { executionBlockFor } from "../services/executionFilters.ts";
import { r2 } from "../paperMath.ts";
import { LAB_RULES, targetRFor, type LabProfile } from "./profiles.ts";

export interface PremiumLevels {
  risk: number;
  stop: number;
  target1: number;
  breakeven: number | null;
}

// Entry is the option ask. The stop sits stopPct below it; Target 1 and the breakeven trail are R multiples of that risk.
export function premiumLevels(profile: LabProfile, entry: number): PremiumLevels {
  const rules = LAB_RULES[profile];
  const risk = r2(entry * rules.stopPct);
  return {
    risk,
    stop: r2(entry - risk),
    target1: r2(entry + targetRFor(profile) * risk),
    breakeven: rules.breakevenR === null ? null : r2(entry + rules.breakevenR * risk),
  };
}

// Lab trades only. Once the peak mark is breakevenR x risk above entry, the stop is entry, and then it trails trailPct
// below the peak mark (never below entry). Null: not armed yet, or the profile has no trail. The caller keeps the higher stop.
export function labTrailStop(
  entryPrice: number,
  peakPrice: number,
  rules: { stopPct: number; breakevenR: number | null; trailPct: number },
): number | null {
  if (rules.breakevenR === null) return null;
  const risk = entryPrice * rules.stopPct; // the original premium risk: the stop itself moves, so it cannot define the R
  if (!(peakPrice >= entryPrice + rules.breakevenR * risk)) return null;
  return Math.max(entryPrice, r2(peakPrice * (1 - rules.trailPct)));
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
  profile: LabProfile;
  direction: "LONG" | "SHORT";
  strike: number;
  optionType: "CE" | "PE";
}

// Scalp entries need a tight market: the bid-ask gap, as a share of LTP, must stay within the profile's limit.
function spreadBlocker(profile: LabProfile, quote: Quote): string | null {
  const limit = LAB_RULES[profile].maxSpreadOfLtp;
  if (limit === null || !(quote.ltp > 0)) return null;
  const gap = (quote.ask! - quote.bid!) / quote.ltp;
  if (gap <= limit) return null;
  return `bid-ask gap ${(gap * 100).toFixed(2)}% of LTP is above the ${(limit * 100).toFixed(1)}% limit`;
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
    blocker = block ? block.message : spreadBlocker(contract.profile, quote);
  }

  let plan: TradePlan | null = null;
  if (quote && !blocker) {
    const ask = quote.ask!;
    const rules = LAB_RULES[contract.profile];
    const levels = premiumLevels(contract.profile, ask);
    const leg: Leg = { side: "BUY", type: contract.optionType, strike: contract.strike, ltp: quote.ltp };
    plan = {
      strategy: rules.strategyName,
      legs: [leg],
      credit: false,
      entry: ask,
      entryZone: [quote.bid!, ask],
      stop: levels.stop,
      target1: levels.target1,
      target2: levels.target1, // one target only: lab exits at Target 1 or on the time stop
      rr: targetRFor(contract.profile),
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
