// Simulated smart-limit telemetry for fake-money paper option legs. Pure. No broker call exists in this module.
//
// The paper fill price is still paperEngine's depth walk with the configured slippage. This module prices the same leg the way
// the smart limit chaser would: the 5-level book walked at the order's qty (smartOrderRouter's tail rule), compared with the
// quote mid. It refuses one thing: an option BUY open whose simulated book fill is above the trade's Max Entry. Every leg
// records the expected-mid vs book-fill gap, on open and on close.
import { walkDepth, type DepthLevel } from "../depthFill.ts";
import { labCardMoney } from "../lab/cardMoney.ts";

export const SIM_TAIL_SLIPPAGE_PCT = 1; // depth beyond the visible book priced 1% worse, as in smartOrderRouter.simulateEntry

export interface SmartFillRecord {
  action: "OPEN" | "CLOSE";
  expectedMid: number | null;       // (bid + ask) / 2 of the leg's quote at the time of the fill
  simulatedBookFill: number | null; // 5-level book walk for the order's qty; null without a usable book
  slippageBps: number | null;       // adverse gap vs the mid, basis points (positive = worse than mid)
  maxEntry: number | null;          // the Max Entry the open was checked against; null when none applies
}

export interface SmartFillInput {
  action: "OPEN" | "CLOSE";
  legSide: "BUY" | "SELL";                      // the leg's side in the position, not the order's
  quote: { bid: number | null; ask: number | null } | null | undefined;
  depth: { buy: DepthLevel[]; sell: DepthLevel[] } | null | undefined;
  qty: number;
  maxEntry: number | null;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

export function simulateSmartFill(input: SmartFillInput): { record: SmartFillRecord; refused: string | null } {
  const bid = input.quote?.bid ?? null;
  const ask = input.quote?.ask ?? null;
  const expectedMid = bid !== null && ask !== null && bid > 0 && ask >= bid ? round2((bid + ask) / 2) : null;
  // Opening a BUY leg buys; closing a BUY leg sells. A SELL leg is the reverse.
  const orderSide: "BUY" | "SELL" = input.action === "OPEN" ? input.legSide : input.legSide === "BUY" ? "SELL" : "BUY";
  const levels = input.depth ? (orderSide === "BUY" ? input.depth.sell : input.depth.buy) : null;
  const walk = levels && input.qty > 0 ? walkDepth(levels, input.qty, orderSide, SIM_TAIL_SLIPPAGE_PCT) : null;
  const bookFill = walk ? walk.fillPrice : null;
  const slippageBps = bookFill !== null && expectedMid !== null
    ? Math.round(((orderSide === "BUY" ? bookFill - expectedMid : expectedMid - bookFill) / expectedMid) * 10_000)
    : null;
  const capped = input.action === "OPEN" && input.legSide === "BUY" && input.maxEntry !== null;
  const refused = capped && bookFill !== null && bookFill > (input.maxEntry as number)
    ? `simulated book fill ${bookFill} above Max Entry ${input.maxEntry}`
    : null;
  return {
    record: { action: input.action, expectedMid, simulatedBookFill: bookFill, slippageBps, maxEntry: capped ? input.maxEntry : null },
    refused,
  };
}

// Max Entry for a single-leg option BUY: the highest premium that still clears 1.5x net reward / net risk (the lab card's rule).
// Spreads have no single-premium ceiling, so they return null and are not capped.
export function singleLegMaxEntry(input: { legs: { side: "BUY" | "SELL"; ltp: number }[]; stop: number | null; target1: number | null; lotSize: number | null | undefined }): number | null {
  const [leg] = input.legs;
  if (input.legs.length !== 1 || !leg || leg.side !== "BUY") return null;
  if (input.stop === null || input.target1 === null) return null;
  return labCardMoney({ entry: leg.ltp, stop: input.stop, target1: input.target1, lotSize: input.lotSize }).maxEntry;
}
