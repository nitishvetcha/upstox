// Lifecycle milestones for an open exec-v1.2 BUY trade. Pure: dispatch and persistence live in execTradeAlerts.ts.
// The money model is the card's own (cardMoney.ts slippage and transactionCosts.ts charges), so the breakeven shown matches the card.
import { LANE_GUIDE } from "../recommendations/exitRule.ts";
import { ENTRY_SLIP, EXIT_SLIP } from "../lab/cardMoney.ts";
import { costsFor, DEFAULT_TRANSACTION_COSTS } from "./transactionCosts.ts";

export const MILESTONE_BE_R = 0.6;
export const MILESTONE_T1_SHARE = 0.85;
export const MILESTONE_BE_KEY = "BE_0.6R";
export const MILESTONE_T1_KEY = "T1_85";

// The T1 approach level: 85% of the distance from entry to T1 (not 85% of T1's price).
export function t1Threshold(entry: number, t1: number): number {
  return entry + MILESTONE_T1_SHARE * (t1 - entry);
}

const paise = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

// Net rupees for one lot of a long bought at `entry` and sold at `sellPrice`, after charges. Same fills as labCardMoney.
export function netPnlAt(entry: number, sellPrice: number, lot: number): number {
  const entryFill = paise(entry * (1 + ENTRY_SLIP));
  const exitFill = paise(sellPrice * (1 - EXIT_SLIP));
  const costs = costsFor(
    [
      { side: "BUY", price: entryFill, quantity: lot, orderId: "milestone-entry" },
      { side: "SELL", price: exitFill, quantity: lot, orderId: "milestone-exit" },
    ],
    DEFAULT_TRANSACTION_COSTS,
  ).totalCosts;
  return paise((exitFill - entryFill) * lot - costs);
}

// The lowest sell price at which the trade is net zero after charges, rounded up to the paisa.
export function postTaxBreakevenPrice(entry: number, lot: number): number {
  let lo = entry;
  let hi = entry * 2;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (netPnlAt(entry, mid, lot) >= 0) hi = mid;
    else lo = mid;
  }
  return Math.ceil(hi * 100) / 100;
}

export interface MilestoneInput {
  entry: number;
  t1: number;
  lot: number;
  riskAmount: number; // planned rupee risk for the trade
  ltp: number; // live sell price for the long
  sent: readonly string[];
}

// Milestones due now and not yet sent. BE needs net profit of at least +0.6R; T1 needs LTP at entry + 85% of (T1 - entry).
// Long-only: a T1 at or below entry never fires.
export function dueMilestones(input: MilestoneInput): string[] {
  const due: string[] = [];
  if (!input.sent.includes(MILESTONE_BE_KEY) && input.riskAmount > 0) {
    const netR = netPnlAt(input.entry, input.ltp, input.lot) / input.riskAmount;
    if (netR >= MILESTONE_BE_R) due.push(MILESTONE_BE_KEY);
  }
  if (!input.sent.includes(MILESTONE_T1_KEY) && input.t1 > input.entry && input.ltp >= t1Threshold(input.entry, input.t1)) {
    due.push(MILESTONE_T1_KEY);
  }
  return due;
}

export function milestoneText(key: string, label: { contract: string; tradeId: string; entry: number; stop: number; t1: number; ltp: number; lot: number }): string {
  const head = key === MILESTONE_BE_KEY
    ? `🛡️ MILESTONE (+0.6R) · MOVE SL TO BREAKEVEN\nPost-tax breakeven: ₹${postTaxBreakevenPrice(label.entry, label.lot).toFixed(2)} (exit above this to net positive)`
    : `🎯 APPROACHING T1 (85%+) · TRAIL STOP OR BOOK PARTIAL\nT1: ₹${label.t1.toFixed(2)}`;
  return [`${LANE_GUIDE.EXEC_V1.tag} · UPDATE`, head, `Contract: ${label.contract}`, `Entry: ₹${label.entry.toFixed(2)} | Current SL: ₹${label.stop.toFixed(2)} | LTP: ₹${label.ltp.toFixed(2)}`, `Trade ID: ${label.tradeId}`].join("\n");
}
