// Standard redemption rules, read from the scheme's category and name. The scheme document governs; these are the usual terms.
import { shiftYears } from "./nav.ts";

export const EXIT_LOAD = { rate: 0.01, withinDays: 365 } as const; // equity schemes: 1% if redeemed inside 365 days of purchase
export const ELSS_LOCK_IN_YEARS = 3; // each SIP instalment is locked for 3 years from its own purchase date

export function isElss(category: string | null, name: string): boolean {
  return /\bELSS\b|\btax saver\b/i.test(`${category ?? ""} ${name}`);
}

// Equity schemes carry the exit load; ELSS is exempt because its 3-year lock-in replaces it.
export function exitLoadApplies(category: string | null, name: string): boolean {
  return category?.startsWith("Equity Scheme") === true && !isElss(category, name);
}

// Redeeming before this date (purchase date plus 365 days) pays the exit load.
export function exitLoadEnds(purchaseDate: string): string {
  return new Date(Date.parse(`${purchaseDate}T00:00:00Z`) + EXIT_LOAD.withinDays * 86_400_000).toISOString().slice(0, 10);
}

// The date an ELSS purchase made on `purchaseDate` unlocks.
export const elssUnlockDate = (purchaseDate: string) => shiftYears(purchaseDate, ELSS_LOCK_IN_YEARS);
