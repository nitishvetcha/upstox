// 1-lot affordability for a candidate, checked against the configured account. Fail closed: a candidate with no usable
// entry price or lot size is blocked, never sized.
export interface OneLotInput {
  entry: number;
  stop: number;
  lotSize: number;
  accountCapital: number;
  riskPerTradePercent: number;
}

export type OneLotBlockCode = "ONE_LOT_UNPRICED" | "ONE_LOT_OVER_CAPITAL" | "ONE_LOT_SL_OVER_TRADE_CAP";
export interface OneLotBlock { code: OneLotBlockCode; detail: string }

const rupees = (n: number) => `₹${Math.round(n).toLocaleString("en-IN")}`;

// Outlay = entry × lot must fit in capital. Rupee stop-loss = (entry − stop) × lot must fit the per-trade cap
// (capital × riskPerTradePercent). Returns null when the candidate can be sized.
export function oneLotBlock(i: OneLotInput): OneLotBlock | null {
  if (!(i.entry > 0) || !(i.lotSize > 0) || !(i.accountCapital > 0)) {
    return { code: "ONE_LOT_UNPRICED", detail: "1-lot sizing needs a positive entry, lot size and capital" };
  }
  const outlay = i.entry * i.lotSize;
  if (outlay > i.accountCapital) {
    return { code: "ONE_LOT_OVER_CAPITAL", detail: `1 lot costs ${rupees(outlay)}, above capital ${rupees(i.accountCapital)}` };
  }
  const slRupees = (i.entry - i.stop) * i.lotSize;
  const perTradeCap = (i.accountCapital * i.riskPerTradePercent) / 100;
  if (slRupees > perTradeCap) {
    return { code: "ONE_LOT_SL_OVER_TRADE_CAP", detail: `1-lot stop-loss ${rupees(slRupees)}, above per-trade cap ${rupees(perTradeCap)}` };
  }
  return null;
}
