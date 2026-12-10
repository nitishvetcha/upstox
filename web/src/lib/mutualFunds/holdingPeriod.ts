// Holding-period and allocation-drift rules for a mutual fund lot. Pure. Assumes an equity-oriented fund: a lot held more
// than 12 months is long-term (LTCG), otherwise short-term (STCG). Dates are IST YYYY-MM-DD.
export const LTCG_MONTHS = 12;
export const DRIFT_WARN_PCT = 5;

const shiftMonths = (ymd: string, months: number) => {
  const d = new Date(`${ymd}T00:00:00Z`);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + months;
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(d.getUTCDate(), last))).toISOString().slice(0, 10);
};

// LTCG from the day the 12-month anniversary of the purchase is reached. Bad dates fail closed to STCG.
export function holdingPeriod(purchaseDate: string, asOf: string): { term: "LTCG" | "STCG"; ltcgFrom: string | null; daysToLtcg: number | null } {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(purchaseDate) || !/^\d{4}-\d{2}-\d{2}$/.test(asOf)) return { term: "STCG", ltcgFrom: null, daysToLtcg: null };
  const ltcgFrom = shiftMonths(purchaseDate, LTCG_MONTHS);
  const daysToLtcg = Math.round((Date.parse(`${ltcgFrom}T00:00:00Z`) - Date.parse(`${asOf}T00:00:00Z`)) / 86_400_000);
  return { term: asOf >= ltcgFrom ? "LTCG" : "STCG", ltcgFrom, daysToLtcg: Math.max(0, daysToLtcg) };
}

// Drift in percentage points from the target weight. A warning when it is more than 5 points either way.
export function allocationDrift(currentPct: number, targetPct: number): { driftPts: number; warning: string | null } {
  const driftPts = Math.round((currentPct - targetPct) * 100) / 100;
  const warning = Math.abs(driftPts) > DRIFT_WARN_PCT ? `drift ${driftPts > 0 ? "+" : ""}${driftPts} pts from ${targetPct}% target` : null;
  return { driftPts, warning };
}
