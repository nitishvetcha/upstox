// One verdict for "is this setup actionable for real money, and should I buy 1 lot?". Pure: the caller supplies conviction,
// fill grade, prices and the daily breaker state. Used by /scan, /opportunities and the Telegram entry alerts.
// The operator places every real order by hand on Upstox; this module never sends an order.
import type { FillGrade } from "./grade.ts";

export const REAL_MONEY_INDEXES: readonly string[] = ["NIFTY", "BANKNIFTY", "FINNIFTY"];

export type VerdictLane = "EXEC_V1" | "OPTION_RUNNER" | "CANDLE_5M" | "RESEARCH_STOCK" | "MCX" | "MULTI_LEG";

export interface VerdictInput {
  lane: VerdictLane;
  underlying: string;
  conviction: string | null | undefined; // A+ | A | B | C
  fill: FillGrade | null | undefined;
  ltp: number | null | undefined; // live LTP, or the price the caller can vouch for
  maxEntry: number | null | undefined;
  lockedOut: boolean | null | undefined; // daily loss lockout; null or undefined means unknown
}

export type VerdictState = "BUY" | "ABOVE_MAX_ENTRY" | "NO_LIVE_PRICE" | "SPREAD_WAIT" | "LOW_CONVICTION" | "BLOCKED" | "PAPER_ONLY";
export type VerdictTone = "green" | "blue" | "yellow" | "red" | "grey";

export interface ActionVerdict {
  state: VerdictState;
  tone: VerdictTone;
  headline: string; // full-width line on cards
  telegram: string; // first line of a Telegram entry alert
  reason: string; // one sentence: why
  buy: boolean; // true only for the BUY state
}

// Lanes that may ever carry real money. Anything else is paper or research only.
export function realMoneyEligibility(lane: VerdictLane, underlying: string): { eligible: boolean; reason: string } {
  if (lane === "CANDLE_5M") return { eligible: false, reason: "5m Candle Lab is experimental: paper only" };
  if (lane === "RESEARCH_STOCK") return { eligible: false, reason: "Research / Shadow stock lane: paper only" };
  if (lane === "MCX") return { eligible: false, reason: "MCX commodity: not a real-money lane" };
  if (lane === "MULTI_LEG") return { eligible: false, reason: "Multi-leg spread: not a real-money lane" };
  if (!REAL_MONEY_INDEXES.includes(underlying.toUpperCase())) return { eligible: false, reason: `${underlying} is not an eligible real-money index` };
  return { eligible: true, reason: "" };
}

const PAPER_HEADLINE = "⚪ PAPER / RESEARCH ONLY · DO NOT BUY REAL MONEY";
export const PAPER_ONLY_NOTICE = "PAPER / RESEARCH ONLY — DO NOT DEPLOY REAL CAPITAL";

export function actionVerdict(input: VerdictInput): ActionVerdict {
  const lane = realMoneyEligibility(input.lane, input.underlying);
  if (!lane.eligible) {
    return { state: "PAPER_ONLY", tone: "grey", headline: PAPER_HEADLINE, telegram: "⚪ PAPER / RESEARCH ONLY · DO NOT BUY", reason: lane.reason, buy: false };
  }
  if (input.lockedOut === true) {
    return blocked("Daily loss lockout reached: no new entries today");
  }
  if (input.lockedOut == null) {
    return blocked("Daily breaker status unknown: fail closed");
  }
  if (input.fill === "Rejected") return blocked("Rejected fill: spread or quote freshness is outside the entry gate");
  if (input.fill == null) return blocked("Fill grade unavailable: fail closed");
  const conviction = input.conviction ?? null;
  if (conviction !== "A+" && conviction !== "A") {
    const why = conviction ? `Conviction ${conviction}: only A+ or A is actionable` : "Conviction unavailable";
    return { state: "LOW_CONVICTION", tone: "yellow", headline: "🟡 NOT ACTIONABLE · SKIP (LOW CONVICTION)", telegram: "🟡 SKIP · LOW CONVICTION", reason: why, buy: false };
  }
  if (input.fill === "Standard") {
    return { state: "SPREAD_WAIT", tone: "blue", headline: "🔵 NOT ACTIONABLE · WAIT (SPREAD / QUOTE)", telegram: "🔵 WAIT · SPREAD / QUOTE", reason: "Standard fill: wait for spread and quote freshness to reach Prime", buy: false };
  }
  // Prime fill from here on.
  if (!isPrice(input.ltp) || !isPrice(input.maxEntry)) {
    return { state: "NO_LIVE_PRICE", tone: "blue", headline: "🔵 NOT ACTIONABLE · WAIT (NO LIVE PRICE)", telegram: "🔵 WAIT · NO LIVE PRICE", reason: "Live LTP or Max Entry is not available here, so the price cannot be checked", buy: false };
  }
  if (input.ltp > input.maxEntry) {
    return { state: "ABOVE_MAX_ENTRY", tone: "blue", headline: "🔵 NOT ACTIONABLE · WAIT (ABOVE MAX ENTRY)", telegram: "🔵 WAIT · ABOVE MAX ENTRY", reason: "LTP is above Max Entry: do not chase", buy: false };
  }
  return {
    state: "BUY",
    tone: "green",
    headline: "🟢 ACTIONABLE · BUY (1 LOT)",
    telegram: "🟢 BUY · ACTIONABLE (1 LOT)",
    reason: "Conviction A+ or A, Prime fill, LTP at or below Max Entry, eligible lane, breaker normal",
    buy: true,
  };
}

function blocked(reason: string): ActionVerdict {
  return { state: "BLOCKED", tone: "red", headline: "🔴 DO NOT BUY · BLOCKED", telegram: "🔴 DO NOT BUY · BLOCKED", reason, buy: false };
}

const isPrice = (x: number | null | undefined): x is number => typeof x === "number" && Number.isFinite(x) && x > 0;
