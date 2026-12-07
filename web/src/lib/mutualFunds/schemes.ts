// Curated Direct-Growth watchlist. Every code was checked against api.mfapi.in (name and NAV history).
// Live search covers every AMFI scheme; this list only seeds the page.

export type MfCategory = "FLEXI_CAP" | "NIFTY_50" | "MID_CAP" | "SMALL_CAP" | "BALANCED_ADVANTAGE";
export type MfPlan = "DIRECT" | "REGULAR" | "UNKNOWN";

export const MF_CATEGORY_LABEL: Record<MfCategory, string> = {
  FLEXI_CAP: "Flexi Cap",
  NIFTY_50: "Nifty 50 Index",
  MID_CAP: "Mid Cap",
  SMALL_CAP: "Small Cap",
  BALANCED_ADVANTAGE: "Balanced Advantage / Multi-Asset",
};

export interface WatchlistFund {
  code: number;
  name: string; // display name; the API's scheme name is authoritative once loaded
  category: MfCategory;
}

export const MF_WATCHLIST: readonly WatchlistFund[] = [
  { code: 122639, name: "Parag Parikh Flexi Cap Fund - Direct Growth", category: "FLEXI_CAP" },
  { code: 148990, name: "ICICI Prudential Flexi Cap Fund - Direct Growth", category: "FLEXI_CAP" },
  { code: 149094, name: "Nippon India Flexi Cap Fund - Direct Growth", category: "FLEXI_CAP" },
  { code: 120716, name: "UTI Nifty 50 Index Fund - Direct Growth", category: "NIFTY_50" },
  { code: 148360, name: "L&T Nifty 50 Index Fund - Direct Growth", category: "NIFTY_50" },
  { code: 153529, name: "Angel One Nifty 50 Index Fund - Direct Growth", category: "NIFTY_50" }, // short history: only 1Y is available
  { code: 119807, name: "L&T Mid Cap Fund - Direct Growth", category: "MID_CAP" },
  { code: 149154, name: "HSBC Mid Cap Fund - Direct Growth", category: "MID_CAP" },
  { code: 118778, name: "Nippon India Small Cap Fund - Direct Growth", category: "SMALL_CAP" },
  { code: 120077, name: "HSBC Small Cap Fund - Direct Growth", category: "SMALL_CAP" },
  { code: 120377, name: "ICICI Prudential Balanced Advantage Fund - Direct Growth", category: "BALANCED_ADVANTAGE" },
  { code: 149134, name: "SBI Balanced Advantage Fund - Direct Growth", category: "BALANCED_ADVANTAGE" },
  { code: 119298, name: "L&T Balanced Advantage Fund - Direct Growth", category: "BALANCED_ADVANTAGE" },
];

// Plan is read from the scheme name the registry publishes. A Regular plan carries a higher expense ratio.
export function classifyPlan(schemeName: string): MfPlan {
  if (/\bdirect\b/i.test(schemeName)) return "DIRECT";
  if (/\bregular\b/i.test(schemeName)) return "REGULAR";
  return "UNKNOWN";
}
