// Focused NIFTY ORB + VWAP lane (pure, no I/O). Spot 5m bars pick the breakout; the ATM option sets the stop, the 1:2
// target and 1-lot affordability. Live use is gated by FOCUSED_NIFTY_ORB=on (default off). Hard gates block a plan;
// news, event-risk and 0-DTE flags only add warning tags.
import type { Candle } from "../types.ts";
import { istMinute, runningVwap, SESSION_OPEN_MIN } from "./bars.ts";
import { oneLotBlock } from "../services/oneLotAffordability.ts";

export const FOCUSED_ORB_OR_END_MIN = 9 * 60 + 30; // opening range: the three 5m bars opening 09:15, 09:20, 09:25
export const FOCUSED_ORB_SIGNAL_END_MIN = 11 * 60 + 15; // signal bars must open before 11:15
export const FOCUSED_ORB_MAX_SIGNALS = 2;
export const FOCUSED_ORB_STOP_CAP = 0.2; // premium stop is at most 20% of the entry premium
export const FOCUSED_ORB_RR = 2;
export const FOCUSED_ORB_STRATEGY_VERSION = "focused-nifty-orb/v1 (2026-12-15)";

export function focusedNiftyOrbEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.FOCUSED_NIFTY_ORB === "on";
}

export interface FocusedOrbSignal {
  ordinal: 1 | 2;
  direction: "CE" | "PE";
  signalTime: string; // open time of the breakout 5m bar
  spotEntry: number; // bar close
  spotStop: number; // breakout bar low for CE, high for PE
  spotRisk: number; // |spotEntry - spotStop|
  orHigh: number;
  orLow: number;
  vwap: number;
}

// `session` is one IST day, oldest first, completed bars only, starting at 09:15. Bars need volume (futures volume for
// NIFTY spot). A bar with no VWAP cannot trigger. Returns at most FOCUSED_ORB_MAX_SIGNALS signals.
export function focusedOrbSignals(session: Candle[]): FocusedOrbSignal[] {
  const orBars = session.filter((c) => {
    const m = istMinute(c.timestamp);
    return m >= SESSION_OPEN_MIN && m < FOCUSED_ORB_OR_END_MIN;
  });
  if (orBars.length !== 3) return []; // fail closed on a missing or partial opening range
  const orHigh = Math.max(...orBars.map((c) => c.high));
  const orLow = Math.min(...orBars.map((c) => c.low));

  const signals: FocusedOrbSignal[] = [];
  for (let i = 0; i < session.length && signals.length < FOCUSED_ORB_MAX_SIGNALS; i++) {
    const c = session[i]!;
    const m = istMinute(c.timestamp);
    if (m < FOCUSED_ORB_OR_END_MIN || m >= FOCUSED_ORB_SIGNAL_END_MIN) continue;
    const vwap = runningVwap(session, i);
    if (vwap === null) continue;
    let direction: "CE" | "PE" | null = null;
    let spotStop = 0;
    if (c.close > orHigh && c.close > vwap) {
      direction = "CE";
      spotStop = c.low;
    } else if (c.close < orLow && c.close < vwap) {
      direction = "PE";
      spotStop = c.high;
    }
    if (!direction) continue;
    signals.push({
      ordinal: (signals.length + 1) as 1 | 2,
      direction,
      signalTime: c.timestamp,
      spotEntry: c.close,
      spotStop,
      spotRisk: Math.abs(c.close - spotStop),
      orHigh,
      orLow,
      vwap,
    });
  }
  return signals;
}

// The open path re-prices the entry from a fresh quote. The planned premium risk and the 2R target carry over to that entry.
export function rebaseFocusedOrb(plannedEntry: number, plannedStop: number, freshEntry: number): { stop: number; target: number } {
  const risk = plannedEntry - plannedStop;
  return { stop: freshEntry - risk, target: freshEntry + FOCUSED_ORB_RR * risk };
}

export interface FocusedOrbPlanInput {
  signal: FocusedOrbSignal;
  premium: number | null; // ATM option ask at the signal bar
  delta: number | null; // ATM option delta; maps the spot stop distance onto the premium
  lotSize: number | null;
  accountCapital: number;
  riskPerTradePercent: number;
  upstoxConnected: boolean; // hard gate: valid Upstox connection
  dailyLossCapHit: boolean; // hard gate: circuit breaker
  eventRisk?: string | null; // warning tag only
  zeroDte?: boolean; // warning tag only
  sentiment?: string | null; // warning tag only
}

export type FocusedOrbPlan =
  | { ok: false; code: string; detail: string }
  | {
      ok: true;
      entry: number; // ATM premium
      stop: number;
      target: number; // 1:2 on premium
      stopCapped: boolean; // true when the 20% premium cap, not the breakout candle, set the stop
      warnings: string[];
    };

// Premium stop = the spot breakout distance mapped by delta, capped at 20% of premium. With no usable delta the cap
// is used, which is the wider stop, so the warning says so. Outlay (1 lot) is a hard gate; the rupee stop check is a
// warning only, per the lane spec.
export function planFocusedOrb(i: FocusedOrbPlanInput): FocusedOrbPlan {
  const blocked = (code: string, detail: string): FocusedOrbPlan => ({ ok: false, code, detail });
  if (!i.upstoxConnected) return blocked("NO_UPSTOX_CONNECTION", "Upstox connection not verified");
  if (i.dailyLossCapHit) return blocked("DAILY_LOSS_CAP_HIT", "daily loss cap reached");
  if (!(i.premium !== null && i.premium > 0)) return blocked("ONE_LOT_UNPRICED", "no usable ATM premium");

  const cap = i.premium * FOCUSED_ORB_STOP_CAP;
  const absDelta = i.delta === null ? NaN : Math.abs(i.delta); // put deltas are negative on the chain
  const deltaOk = absDelta > 0 && absDelta <= 1;
  const warnings: string[] = [];
  if (!deltaOk) warnings.push("DELTA_UNKNOWN: stop set at the 20% premium cap");
  const structural = deltaOk ? absDelta * i.signal.spotRisk : Infinity;
  const stopDistance = Math.min(cap, structural);
  if (!(stopDistance > 0)) return blocked("NO_STOP_DISTANCE", "breakout candle has no range to size a stop from");
  const stopCapped = structural >= cap;

  const entry = i.premium;
  const stop = entry - stopDistance;
  const sizing = oneLotBlock({
    entry,
    stop,
    lotSize: i.lotSize ?? 0,
    accountCapital: i.accountCapital,
    riskPerTradePercent: i.riskPerTradePercent,
  });
  if (sizing && sizing.code !== "ONE_LOT_SL_OVER_TRADE_CAP") return blocked(sizing.code, sizing.detail);
  if (sizing) warnings.push(`${sizing.code}: ${sizing.detail}`);

  if (i.eventRisk) warnings.push(`EVENT_RISK: ${i.eventRisk}`);
  if (i.zeroDte) warnings.push("0DTE");
  if (i.sentiment) warnings.push(`NEWS_SENTIMENT: ${i.sentiment}`);
  return { ok: true, entry, stop, target: entry + FOCUSED_ORB_RR * stopDistance, stopCapped, warnings };
}
