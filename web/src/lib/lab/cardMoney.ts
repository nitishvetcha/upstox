// Max entry and net ₹ at stop for a lab card, computed with the same formula as the Exec-V1 option cards
// (optionsPricingEngine single-leg payoff): the same default slippage, the same DEFAULT_TRANSACTION_COSTS schedule
// and the same maxEntryForNetRr ceiling. One function, used by the home card and the /opportunities lab cards.
import { costsFor, DEFAULT_TRANSACTION_COSTS } from "../services/transactionCosts.ts";
import { maxEntryForNetRr } from "../options/manualExecution.ts";

// Exec-V1 default slippage when no override is passed (optionsPricingEngine: 1% entry, 1% exit, 2% stop gap).
export const ENTRY_SLIP = 0.01;
export const EXIT_SLIP = 0.01;
export const STOP_GAP = 0.02;

export interface LabCardMoney {
  maxEntry: number | null; // highest premium that still clears 1.5x net reward / net risk
  netAtStop: number | null; // post-tax rupees for one lot at the stop, negative
  netAtTarget1: number | null; // post-tax rupees for one lot at target 1, positive when the target clears costs
}

export function labCardMoney(input: { entry: number; stop: number; target1: number; lotSize: number | null | undefined }): LabCardMoney {
  const { entry, stop, target1 } = input;
  const lot = input.lotSize;
  if (lot == null || !(lot > 0) || ![entry, stop, target1].every(Number.isFinite) || !(stop > 0) || !(entry > 0)) {
    return { maxEntry: null, netAtStop: null, netAtTarget1: null };
  }
  // Fills are rounded to paise before costing, as the Exec-V1 card does (r2Strict in optionsPricingEngine).
  const paise = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
  const entryFill = paise(entry * (1 + ENTRY_SLIP));
  const stopFill = paise(Math.max(0, stop * (1 - EXIT_SLIP - STOP_GAP)));
  const targetFill = paise(target1 * (1 - EXIT_SLIP));
  const buyAndSell = (sellPrice: number) => [
    { side: "BUY" as const, price: entryFill, quantity: lot, orderId: "single-leg-entry" },
    { side: "SELL" as const, price: sellPrice, quantity: lot, orderId: "single-leg-exit" },
  ];
  const stopCosts = costsFor(buyAndSell(stopFill), DEFAULT_TRANSACTION_COSTS).totalCosts;
  const targetCosts = costsFor(buyAndSell(targetFill), DEFAULT_TRANSACTION_COSTS).totalCosts;
  const netRiskPerLot = Math.round(((entryFill - stopFill) * lot + stopCosts + Number.EPSILON) * 100) / 100;
  const netRewardPerLot = Math.round(((targetFill - entryFill) * lot - targetCosts + Number.EPSILON) * 100) / 100;
  return {
    maxEntry: maxEntryForNetRr({ target1, stop, lotSize: lot, costs: targetCosts }),
    netAtStop: netRiskPerLot > 0 ? -netRiskPerLot : null,
    netAtTarget1: netRewardPerLot,
  };
}
