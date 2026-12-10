// Walks a 5-level order book to fill a lot: what a real order would average, not a flat percentage off the best quote.
// Pure. Upstox quote depth is { buy: bids, sell: asks }, best level first.

export interface DepthLevel { price: number; quantity: number }

export interface DepthFill {
  fillPrice: number;   // volume-weighted average over the visible levels, plus the tail for any unfilled remainder (paise)
  filledQty: number;   // units the visible book could fill
  unfilledQty: number; // units beyond the visible depth, priced at the deepest visible level moved by the tail slippage
  levelsUsed: number;
}

// Keeps only usable levels (positive price, positive quantity), in the order the order would take them.
function usable(levels: DepthLevel[], side: "BUY" | "SELL"): DepthLevel[] {
  const ok = levels.filter((l) => Number.isFinite(l.price) && l.price > 0 && Number.isFinite(l.quantity) && l.quantity > 0);
  // A BUY takes the asks cheapest first; a SELL hits the bids dearest first.
  return ok.sort((a, b) => (side === "BUY" ? a.price - b.price : b.price - a.price));
}

/**
 * BUY lifts the ask book (`levels` = asks); SELL hits the bid book (`levels` = bids).
 * Returns null when the book has no usable level, so the caller can fall back to its flat model.
 * The unfilled remainder is priced conservatively, `tailSlippagePct` worse than the deepest visible level.
 */
export function walkDepth(levels: DepthLevel[], qty: number, side: "BUY" | "SELL", tailSlippagePct: number): DepthFill | null {
  if (!(qty > 0) || !Number.isFinite(qty)) return null;
  const book = usable(levels, side);
  if (book.length === 0) return null;
  let remaining = qty;
  let cost = 0;
  let levelsUsed = 0;
  for (const level of book) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, level.quantity);
    cost += take * level.price;
    remaining -= take;
    levelsUsed++;
  }
  const filledQty = qty - remaining;
  const deepest = book[levelsUsed - 1]!.price;
  const tailPrice = side === "BUY" ? deepest * (1 + tailSlippagePct) : deepest * (1 - tailSlippagePct);
  cost += remaining * tailPrice;
  return {
    fillPrice: Math.round((cost / qty) * 100) / 100,
    filledQty,
    unfilledQty: remaining,
    levelsUsed,
  };
}
