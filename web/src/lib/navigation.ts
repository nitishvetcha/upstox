// Sidebar navigation. The workflow a user runs every day comes first; every other route sits under Advanced / Diagnostics.
// Nothing here removes a route: each one stays reachable, and this file only decides what is shown up front.
export type NavIcon =
  | "overview" | "opportunities" | "paper" | "journal" | "readiness" | "longTerm" | "saved" | "settings"
  | "market" | "chain" | "strategies" | "recommendations" | "recommendationDebug" | "backtest" | "walkForward"
  | "performance" | "news" | "audit" | "optionsResearch" | "strategyPerformance" | "strategyValidation"
  | "strategyEvidence" | "stockV2" | "optionsEngine" | "marketHistory" | "optionHistory" | "systemHealth" | "mutualFunds";

export interface NavItem {
  href: string;
  title: string;
  icon: NavIcon;
}

export const PRIMARY_NAV: readonly NavItem[] = [
  { href: "/", title: "Overview", icon: "overview" },
  { href: "/opportunities", title: "Opportunities", icon: "opportunities" },
  { href: "/paper-trading", title: "Paper Trading", icon: "paper" },
  { href: "/opportunity-journal", title: "Opportunity Journal", icon: "journal" },
  { href: "/readiness", title: "Strategy Readiness", icon: "readiness" },
  { href: "/long-term", title: "Long-Term Stocks", icon: "longTerm" },
  { href: "/mutual-funds", title: "Mutual Funds", icon: "mutualFunds" },
  { href: "/saved-picks", title: "Saved Picks", icon: "saved" },
  { href: "/settings", title: "Settings", icon: "settings" },
];

export const ADVANCED_NAV: readonly NavItem[] = [
  { href: "/market", title: "Market Overview", icon: "market" },
  { href: "/option-chain", title: "Option Chain", icon: "chain" },
  { href: "/strategies", title: "Strategies", icon: "strategies" },
  { href: "/recommendations", title: "Recommendation", icon: "recommendations" },
  { href: "/scan", title: "Scan", icon: "recommendations" },
  { href: "/overview", title: "Lanes & Readiness", icon: "overview" },
  { href: "/recommendation-debug", title: "Recommendation Debug", icon: "recommendationDebug" },
  { href: "/backtest", title: "Backtest", icon: "backtest" },
  { href: "/walk-forward", title: "Walk-Forward", icon: "walkForward" },
  { href: "/performance", title: "Performance", icon: "performance" },
  { href: "/news", title: "News", icon: "news" },
  { href: "/options-audit", title: "Options Data Audit", icon: "audit" },
  { href: "/options-research", title: "Options Research Lab", icon: "optionsResearch" },
  { href: "/strategy-performance", title: "Strategy Performance", icon: "strategyPerformance" },
  { href: "/strategy-validation", title: "Strategy Validator", icon: "strategyValidation" },
  { href: "/strategy-evidence", title: "Strategy Evidence (11.4)", icon: "strategyEvidence" },
  { href: "/stock-v2", title: "Stock V2 Research", icon: "stockV2" },
  { href: "/options-engine", title: "Options Engine (Successor)", icon: "optionsEngine" },
  { href: "/market-history", title: "Market History", icon: "marketHistory" },
  { href: "/option-history", title: "Option History", icon: "optionHistory" },
  { href: "/system-health", title: "System Health", icon: "systemHealth" },
];

// The Advanced drawer opens by itself when the current page lives in it, so a deep link never looks hidden.
export function isAdvancedRoute(path: string | null | undefined): boolean {
  return ADVANCED_NAV.some((item) => item.href === path);
}
