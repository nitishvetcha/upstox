// Curated Direct-Growth watchlist. Codes were checked against api.mfapi.in (name and NAV history); the three
// merged-fund successors (151036, 150212, 151129) were also checked against AMFI NAVAll.txt as Direct Growth.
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
  { code: 119063, name: "HDFC Nifty 50 Index Fund - Direct Growth", category: "NIFTY_50" },
  { code: 120620, name: "ICICI Prudential Nifty 50 Index Fund - Direct Growth", category: "NIFTY_50" },
  { code: 151036, name: "HSBC Midcap Fund - Direct Growth", category: "MID_CAP" }, // successor of L&T Mid Cap (119807)
  { code: 150212, name: "Baroda BNP Paribas Mid Cap Fund - Direct Growth", category: "MID_CAP" }, // successor of BNP Paribas Mid Cap (120002)
  { code: 118778, name: "Nippon India Small Cap Fund - Direct Growth", category: "SMALL_CAP" },
  { code: 120164, name: "Kotak Small Cap Fund - Direct Growth", category: "SMALL_CAP" },
  { code: 120377, name: "ICICI Prudential Balanced Advantage Fund - Direct Growth", category: "BALANCED_ADVANTAGE" },
  { code: 149134, name: "SBI Balanced Advantage Fund - Direct Growth", category: "BALANCED_ADVANTAGE" },
  { code: 151129, name: "HSBC Balanced Advantage Fund - Direct Growth", category: "BALANCED_ADVANTAGE" }, // successor of L&T Balanced Advantage (119298)
];

// When to use each monthly pick. Shared by the Telegram text and the /mutual-funds spotlight.
export const WHY_EQUITY_PICK = "Best for a 5-year-plus SIP: equity compounds faster, and this fund leads the equity funds on return, rolling consistency and drawdown.";
export const WHY_CONSERVATIVE_PICK = "Use for a one-time lumpsum you want to park for a shorter time: lower equity exposure cushions falls, but it lags equity over 5+ years.";

// Plan is read from the scheme name the registry publishes. A Regular plan carries a higher expense ratio.
export function classifyPlan(schemeName: string): MfPlan {
  if (/\bdirect\b/i.test(schemeName)) return "DIRECT";
  if (/\bregular\b/i.test(schemeName)) return "REGULAR";
  return "UNKNOWN";
}
