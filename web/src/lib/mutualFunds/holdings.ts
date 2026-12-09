// Stock overlap between two funds. Pure. mfapi publishes no portfolio, so callers pass null until a holdings source exists.
export interface Holding {
  name: string;
  weightPct: number; // share of the fund's assets, 0-100
}

export const OVERLAP_FLAG_PCT = 35; // above this, two funds mostly own the same stocks

const key = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, "");

// Overlap is the sum, over stocks both funds hold, of the smaller of the two weights. Null when either holdings list is
// missing or empty: unavailable is not the same as zero overlap.
export function holdingsOverlapPct(a: readonly Holding[] | null | undefined, b: readonly Holding[] | null | undefined): number | null {
  if (!a?.length || !b?.length) return null;
  const weights = (list: readonly Holding[]) => {
    const m = new Map<string, number>();
    for (const h of list) m.set(key(h.name), (m.get(key(h.name)) ?? 0) + h.weightPct);
    return m;
  };
  const wb = weights(b);
  let total = 0;
  for (const [k, wa] of weights(a)) total += Math.min(wa, wb.get(k) ?? 0);
  return total;
}
