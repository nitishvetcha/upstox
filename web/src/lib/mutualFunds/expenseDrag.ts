// Direct vs Regular expense drag, in ₹ and %. Pure.
// Both expense ratios (TER) are charged daily against NAV, so the same fund run at the Regular TER ends with the Direct value
// times ((1 - regular) / (1 - direct)) raised to the number of years. The Direct value is the fund's own NAV-based figure.

export interface ExpenseRatio {
  direct: number | null; // percent a year, e.g. 0.6 for 0.6%
  regular: number | null;
  asOf: string; // YYYY-MM of the disclosure the ratios come from
}

export interface TerDrag {
  years: number;
  directValue: number; // ₹, what the Direct plan grew to
  regularValue: number; // ₹, what the same money would have grown to at the Regular plan's TER
  dragRs: number; // directValue - regularValue
  dragPct: number; // dragRs / directValue
}

// Null unless both ratios are served, the Direct value is positive and the horizon is positive.
export function terDrag(directValue: number, years: number, ter: ExpenseRatio | null | undefined): TerDrag | null {
  if (!ter || ter.direct === null || ter.regular === null) return null;
  if (!(directValue > 0) || !(years > 0)) return null;
  const ratio = Math.pow((1 - ter.regular / 100) / (1 - ter.direct / 100), years);
  const regularValue = directValue * ratio;
  return { years, directValue, regularValue, dragRs: directValue - regularValue, dragPct: 1 - ratio };
}

// The gross horizons a fund carries, reduced to what the drag needs. Structural, so it accepts FundAnalytics.gross as is.
export interface DragHorizon {
  years: number;
  lumpsum: { value: number } | null;
}

// Drag rows for every horizon that has a Direct lumpsum value. Empty for a Regular-plan NAV: the NAV already carries the
// Regular TER, so a Direct-vs-Regular comparison does not apply.
export function expenseDragRows(f: { plan: string; expenseRatio: ExpenseRatio | null; gross: readonly DragHorizon[] }): TerDrag[] {
  if (f.plan !== "DIRECT") return [];
  return f.gross.flatMap((g) => {
    const d = g.lumpsum ? terDrag(g.lumpsum.value, g.years, f.expenseRatio) : null;
    return d ? [d] : [];
  });
}
