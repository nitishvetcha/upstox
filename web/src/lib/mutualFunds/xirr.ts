// XIRR: the annual rate that makes the dated cash flows net to zero. Negative = money paid in, positive = money received.
import { yearsBetween } from "./nav.ts";

export interface CashFlow {
  date: string; // YYYY-MM-DD
  amount: number;
}

const npv = (flows: readonly CashFlow[], t0: string, rate: number) => {
  let total = 0;
  for (const f of flows) total += f.amount / (1 + rate) ** yearsBetween(t0, f.date);
  return total;
};

// Bisection on a bracket: slower than Newton but never diverges, and the flows are few.
export function xirr(flows: readonly CashFlow[]): number | null {
  if (flows.length < 2) return null;
  if (!flows.some((f) => f.amount < 0) || !flows.some((f) => f.amount > 0)) return null;
  const sorted = [...flows].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const t0 = sorted[0]!.date;
  let lo = -0.99;
  let hi = 10;
  const fLo = npv(sorted, t0, lo);
  const fHi = npv(sorted, t0, hi);
  if (!Number.isFinite(fLo) || !Number.isFinite(fHi) || Math.sign(fLo) === Math.sign(fHi)) return null;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    const fMid = npv(sorted, t0, mid);
    if (Math.sign(fMid) === Math.sign(fLo)) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}
