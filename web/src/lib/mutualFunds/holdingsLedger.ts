// Personal mutual fund lots from .data/mf-holdings.csv: parsing, the LTCG/STCG badge per lot, and allocation drift per scheme.
// Pure. Fail closed: a bad row is reported and left out; a bad header means no lots at all.
import { allocationDrift, holdingPeriod } from "./holdingPeriod.ts";

export const HOLDINGS_HEADER = ["schemeCode", "schemeName", "purchaseDate", "units", "investedAmount", "targetWeightPct"] as const;

export interface HoldingLot {
  line: number;
  schemeCode: number;
  schemeName: string;
  purchaseDate: string;        // YYYY-MM-DD
  units: number;
  investedAmount: number;      // ₹, cost of this lot
  targetWeightPct: number | null; // the scheme's target share of the portfolio, 0-100; same value on every row of a scheme
}

const isYmd = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;

export function parseHoldingsCsv(text: string): { lots: HoldingLot[]; errors: string[] } {
  const rows = text.split(/\r?\n/).map((l) => l.trim()).map((l, i) => ({ l, n: i + 1 })).filter((r) => r.l.length > 0);
  if (rows.length === 0) return { lots: [], errors: [] };
  const header = rows[0]!.l.split(",").map((h) => h.trim());
  if (header.join(",") !== HOLDINGS_HEADER.join(",")) return { lots: [], errors: [`line ${rows[0]!.n}: header must be ${HOLDINGS_HEADER.join(",")}`] };

  const lots: HoldingLot[] = [];
  const errors: string[] = [];
  const targetByScheme = new Map<number, number | null>();
  for (const { l, n } of rows.slice(1)) {
    const c = l.split(",").map((v) => v.trim());
    if (c.length !== HOLDINGS_HEADER.length) { errors.push(`line ${n}: expected ${HOLDINGS_HEADER.length} columns, found ${c.length}`); continue; }
    const [code, name, date, unitsS, investedS, targetS] = c as [string, string, string, string, string, string];
    const schemeCode = Number(code);
    const units = Number(unitsS);
    const invested = Number(investedS);
    const target = targetS === "" ? null : Number(targetS);
    if (!Number.isInteger(schemeCode) || schemeCode <= 0) { errors.push(`line ${n}: schemeCode must be a positive whole number`); continue; }
    if (!name) { errors.push(`line ${n}: schemeName is empty`); continue; }
    if (!isYmd(date)) { errors.push(`line ${n}: purchaseDate must be a real date as YYYY-MM-DD`); continue; }
    if (!(units > 0) || !Number.isFinite(units)) { errors.push(`line ${n}: units must be above zero`); continue; }
    if (!(invested >= 0) || !Number.isFinite(invested)) { errors.push(`line ${n}: investedAmount must be zero or more`); continue; }
    if (target !== null && (!Number.isFinite(target) || target < 0 || target > 100)) { errors.push(`line ${n}: targetWeightPct must be 0-100 or blank`); continue; }
    if (targetByScheme.has(schemeCode) && targetByScheme.get(schemeCode) !== target) { errors.push(`line ${n}: targetWeightPct differs from the scheme's other rows`); continue; }
    targetByScheme.set(schemeCode, target);
    lots.push({ line: n, schemeCode, schemeName: name, purchaseDate: date, units, investedAmount: invested, targetWeightPct: target });
  }
  return { lots, errors };
}

// LTCG from the 12-month anniversary of each lot's purchase, as of an IST date. Badge input for the page.
export function lotTerms(lots: readonly HoldingLot[], asOf: string) {
  return lots.map((lot) => ({ lot, ...holdingPeriod(lot.purchaseDate, asOf) }));
}

export interface SchemeDrift {
  schemeCode: number;
  schemeName: string;
  currentValue: number | null;  // units × latest NAV, summed over the scheme's lots; null when the NAV is unavailable
  currentPct: number | null;    // share of the total valued portfolio
  targetPct: number | null;
  driftPts: number | null;
  warning: string | null;
}

// navByCode: latest NAV per scheme code, null when it could not be loaded. The denominator is only the schemes with a NAV,
// so one unavailable fund shows as unavailable rather than skewing every other weight.
export function schemeDrift(lots: readonly HoldingLot[], navByCode: ReadonlyMap<number, number | null>): SchemeDrift[] {
  const bySchemeCode = new Map<number, HoldingLot[]>();
  for (const lot of lots) bySchemeCode.set(lot.schemeCode, [...(bySchemeCode.get(lot.schemeCode) ?? []), lot]);
  const valued = [...bySchemeCode].map(([code, list]) => {
    const nav = navByCode.get(code) ?? null;
    const units = list.reduce((a, l) => a + l.units, 0);
    return { code, name: list[0]!.schemeName, target: list[0]!.targetWeightPct, value: nav === null ? null : units * nav };
  });
  const total = valued.reduce((a, v) => a + (v.value ?? 0), 0);
  return valued.map((v) => {
    if (v.value === null || total <= 0) {
      return { schemeCode: v.code, schemeName: v.name, currentValue: null, currentPct: null, targetPct: v.target, driftPts: null, warning: "NAV unavailable" };
    }
    const currentPct = Math.round((v.value / total) * 10_000) / 100;
    if (v.target === null) return { schemeCode: v.code, schemeName: v.name, currentValue: Math.round(v.value), currentPct, targetPct: null, driftPts: null, warning: null };
    const d = allocationDrift(currentPct, v.target);
    return { schemeCode: v.code, schemeName: v.name, currentValue: Math.round(v.value), currentPct, targetPct: v.target, driftPts: d.driftPts, warning: d.warning };
  });
}
