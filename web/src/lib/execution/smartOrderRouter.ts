// Smart limit chaser for an option entry: start at mid-book, take at most one bounded step toward the ask, and cancel rather
// than chase past Max Entry or into a wide spread. Pure. No broker call exists anywhere in this module.
import { walkDepth, type DepthLevel } from "../depthFill.ts";

export const TICK = 0.05;              // NSE option tick
export const MAX_SPREAD_PCT = 2.5;     // the same ceiling the collector applies to actionable quotes
export const STEP_UP_AFTER_MS = 4_000; // one bounded step-up after this long unfilled
const TAIL_SLIPPAGE = 0.01;            // depth beyond the visible book priced 1% worse, as paper fills do

export interface ChaseQuote { bid: number | null; ask: number | null }

const round2 = (n: number) => Math.round(n * 100) / 100;
const tickDown = (p: number) => round2(Math.floor(p / TICK + 1e-9) * TICK);
const tickNearest = (p: number) => round2(Math.round(p / TICK) * TICK);

export function spreadPctOf(q: ChaseQuote): number | null {
  if (!(q.bid !== null && q.bid > 0 && q.ask !== null && q.ask > 0 && q.ask >= q.bid)) return null;
  return ((q.ask - q.bid) / ((q.ask + q.bid) / 2)) * 100;
}

export interface InitialPlan {
  status: "PLACE" | "REJECT";
  signalMid: number | null;
  limitPrice: number | null;
  spreadPct: number | null;
  reason: string;
}

// Initial limit: mid-book, rounded to the tick, never above Max Entry.
export function planInitialLimit(q: ChaseQuote, maxEntry: number | null): InitialPlan {
  const sp = spreadPctOf(q);
  if (sp === null) return { status: "REJECT", signalMid: null, limitPrice: null, spreadPct: null, reason: "no two-sided quote" };
  const mid = ((q.bid as number) + (q.ask as number)) / 2;
  if (sp > MAX_SPREAD_PCT) return { status: "REJECT", signalMid: round2(mid), limitPrice: null, spreadPct: sp, reason: `spread ${sp.toFixed(2)}% above ${MAX_SPREAD_PCT}%` };
  if (maxEntry === null || !(maxEntry > 0)) return { status: "REJECT", signalMid: round2(mid), limitPrice: null, spreadPct: sp, reason: "no Max Entry: the chaser cannot cap a limit" };
  if (mid > maxEntry) return { status: "REJECT", signalMid: round2(mid), limitPrice: null, spreadPct: sp, reason: `mid ${round2(mid)} above Max Entry ${maxEntry}` };
  return { status: "PLACE", signalMid: round2(mid), limitPrice: Math.min(tickNearest(mid), tickDown(maxEntry)), spreadPct: sp, reason: "mid-book limit" };
}

export type ChaseAction =
  | { action: "HOLD" }
  | { action: "STEP_UP"; limitPrice: number; reason: string }
  | { action: "CANCEL"; reason: string };

// Called on each tick while the order is unfilled. CANCEL is final; STEP_UP happens at most once (stepsTaken guards it).
export function chaseDecision(input: { quote: ChaseQuote; maxEntry: number; limitPrice: number; elapsedMs: number; stepsTaken: number }): ChaseAction {
  const { quote: q, maxEntry, limitPrice, elapsedMs, stepsTaken } = input;
  const sp = spreadPctOf(q);
  if (sp === null) return { action: "CANCEL", reason: "quote lost: no two-sided bid/ask" };
  if ((q.ask as number) > maxEntry) return { action: "CANCEL", reason: `ask ${q.ask} above Max Entry ${maxEntry}` };
  if (sp > MAX_SPREAD_PCT) return { action: "CANCEL", reason: `spread ${sp.toFixed(2)}% above ${MAX_SPREAD_PCT}%` };
  if (elapsedMs >= STEP_UP_AFTER_MS && stepsTaken === 0) {
    const target = Math.min(tickDown(maxEntry), tickNearest(((q.ask as number) + limitPrice) / 2));
    if (target > limitPrice) return { action: "STEP_UP", limitPrice: target, reason: `unfilled ${Math.round(elapsedMs / 1000)}s: one step toward the ask, capped at Max Entry` };
  }
  return { action: "HOLD" };
}

export interface SimulatedEntry {
  plan: InitialPlan;
  bookFillPrice: number | null;          // volume-weighted fill walking the 5-level ask book for the lot, null without depth
  unfilledQty: number | null;
  expectedVsBookSlippageBps: number | null; // (book fill − expected limit) / expected limit, in basis points
}

// Dry run: what the limit would have done against the recorded book. Nothing is sent anywhere.
export function simulateEntry(input: { quote: ChaseQuote; depthAsk: DepthLevel[] | null; lot: number; maxEntry: number | null }): SimulatedEntry {
  const plan = planInitialLimit(input.quote, input.maxEntry);
  const walk = input.depthAsk && input.lot > 0 ? walkDepth(input.depthAsk, input.lot, "BUY", TAIL_SLIPPAGE) : null;
  const bookFillPrice = walk ? walk.fillPrice : null;
  const expected = plan.limitPrice;
  const bps = bookFillPrice !== null && expected !== null && expected > 0 ? Math.round(((bookFillPrice - expected) / expected) * 10_000) : null;
  return { plan, bookFillPrice, unfilledQty: walk ? walk.unfilledQty : null, expectedVsBookSlippageBps: bps };
}
