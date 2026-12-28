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
  gateBlock?: string | null; // why no entry may be taken now: outside the entry time, or an old scan (entryGate.ts)
}

export type VerdictState = "BUY" | "ABOVE_MAX_ENTRY" | "NO_LIVE_PRICE" | "SPREAD_WAIT" | "LOW_CONVICTION" | "BLOCKED" | "PAPER_ONLY";
export type VerdictTone = "green" | "blue" | "yellow" | "red" | "grey";

export interface ActionVerdict {
  state: VerdictState;
  tone: VerdictTone;
  headline: string; // the exact verdict line: shown full-width on cards and as the first line of a Telegram alert
  reason: string; // one sentence: why
  buy: boolean; // true only for the BUY state
  // Green and blue only (grade A or A+ with a usable fill). Telegram entry alerts send only when this is true.
  sendTelegram: boolean;
}

// Lanes that may ever carry real money. Anything else is paper or research only.
export function realMoneyEligibility(lane: VerdictLane, underlying: string): { eligible: boolean; reason: string } {
  // Owner decision 2026-12-28: Exec-V1 paper results are clearly negative (24 wins, 99 losses), so it is paper only
  // unless EXEC_V1_REAL_MONEY=on is set on the server. Not set in the browser either, so the card agrees with the server.
  if (lane === "EXEC_V1" && process.env.EXEC_V1_REAL_MONEY !== "on") return { eligible: false, reason: "Exec-V1 is losing in paper tests: paper only" };
  if (lane === "CANDLE_5M") return { eligible: false, reason: "5m Candle Lab is experimental: paper only" };
  if (lane === "RESEARCH_STOCK") return { eligible: false, reason: "Research / Shadow stock lane: paper only" };
  if (lane === "MCX") return { eligible: false, reason: "MCX commodity: not a real-money lane" };
  if (lane === "MULTI_LEG") return { eligible: false, reason: "Multi-leg spread: not a real-money lane" };
  if (!REAL_MONEY_INDEXES.includes(underlying.toUpperCase())) return { eligible: false, reason: `${underlying} is not an eligible real-money index` };
  return { eligible: true, reason: "" };
}

// The exact paper line. Used as the default first line of any alert that has no verdict, so it never reads as BUY.
export const PAPER_LINE = "⚪ PAPER / RESEARCH ONLY · DO NOT BUY REAL MONEY";
export const PAPER_ONLY_NOTICE = "PAPER / RESEARCH ONLY — DO NOT DEPLOY REAL CAPITAL";

const LINE = {
  BUY: "🟢 ACTIONABLE · BUY (1 LOT)",
  ABOVE: "🔵 NOT ACTIONABLE · WAIT (ABOVE MAX ENTRY)",
  SPREAD: "🔵 NOT ACTIONABLE · WAIT (SPREAD / QUOTE)",
  NO_PRICE: "🔵 NOT ACTIONABLE · WAIT (NO LIVE PRICE)",
  SKIP: "🟡 NOT ACTIONABLE · SKIP (LOW CONVICTION)",
  BLOCKED: "🔴 DO NOT BUY · BLOCKED",
} as const;

export function actionVerdict(input: VerdictInput): ActionVerdict {
  const lane = realMoneyEligibility(input.lane, input.underlying);
  if (!lane.eligible) {
    return { state: "PAPER_ONLY", tone: "grey", headline: PAPER_LINE, reason: lane.reason, buy: false, sendTelegram: false };
  }
  if (input.lockedOut === true) return blocked("Daily loss lockout reached: no new entries today");
  if (input.lockedOut == null) return blocked("Daily breaker status unknown: fail closed");
  if (input.gateBlock) return blocked(input.gateBlock);
  if (input.fill === "Rejected") return blocked("Rejected fill: spread or quote freshness is outside the entry gate");
  if (input.fill == null) return blocked("Fill grade unavailable: fail closed");
  const conviction = input.conviction ?? null;
  if (conviction !== "A+" && conviction !== "A") {
    const why = conviction ? `Conviction ${conviction}: only A+ or A is actionable` : "Conviction unavailable";
    return { state: "LOW_CONVICTION", tone: "yellow", headline: LINE.SKIP, reason: why, buy: false, sendTelegram: false };
  }
  if (input.fill === "Standard") {
    return { state: "SPREAD_WAIT", tone: "blue", headline: LINE.SPREAD, reason: "Standard fill: wait for spread and quote freshness to reach Prime", buy: false, sendTelegram: true };
  }
  // Prime fill from here on.
  if (!isPrice(input.ltp) || !isPrice(input.maxEntry)) {
    return { state: "NO_LIVE_PRICE", tone: "blue", headline: LINE.NO_PRICE, reason: "Live LTP or Max Entry is not available here, so the price cannot be checked", buy: false, sendTelegram: true };
  }
  if (input.ltp > input.maxEntry) {
    return { state: "ABOVE_MAX_ENTRY", tone: "blue", headline: LINE.ABOVE, reason: "LTP is above Max Entry: do not chase", buy: false, sendTelegram: true };
  }
  return {
    state: "BUY",
    tone: "green",
    headline: LINE.BUY,
    reason: "Conviction A+ or A, Prime fill, LTP at or below Max Entry, eligible lane, breaker normal",
    buy: true,
    sendTelegram: true,
  };
}

function blocked(reason: string): ActionVerdict {
  return { state: "BLOCKED", tone: "red", headline: LINE.BLOCKED, reason, buy: false, sendTelegram: false };
}

const isPrice = (x: number | null | undefined): x is number => typeof x === "number" && Number.isFinite(x) && x > 0;
