// One-line, deterministic rationale for an option entry. It only restates facts the card already shows; missing facts read n/a.
// Trend alignment is not in the candidate data yet, so it is n/a until a bar-based trend is passed in.
import { isTradingDay } from "../time.ts";

export interface RationaleInput {
  conviction: string | null; // A+, A, B, C
  fill: string | null; // Prime, Standard, Rejected
  spreadPct: number | null; // bid-ask spread, percent of mid
  quoteAgeMs: number | null;
  netRr: number | null; // post-tax net R:R to target 1
  dte: number | null; // trading days to expiry
  rvol: number | null;
  trendAligned: boolean | null;
}

const fmt = (v: number | null, digits: number, suffix = "") => (v === null || !Number.isFinite(v) ? "n/a" : `${v.toFixed(digits)}${suffix}`);

export function rationaleLine(i: RationaleInput): string {
  const trend = i.trendAligned === null ? "n/a" : i.trendAligned ? "aligned" : "against";
  const age = i.quoteAgeMs === null || !Number.isFinite(i.quoteAgeMs) ? "n/a" : `${(i.quoteAgeMs / 1000).toFixed(1)}s`;
  return [
    `Rationale: ${i.conviction ?? "UNGRADED"} setup`,
    `trend ${trend}`,
    `RVOL ${fmt(i.rvol, 2, "x")}`,
    `DTE ${fmt(i.dte, 0)}`,
    `spread ${fmt(i.spreadPct, 2, "%")}`,
    `quote ${age} (${i.fill ?? "n/a"} fill)`,
    `post-tax R:R ${fmt(i.netRr, 2)}`,
  ].join(" · ");
}

// Trading days after `today` up to and including `expiry` (both IST YYYY-MM-DD). Same-day expiry is 0.
export function tradingDaysUntil(today: string, expiry: string): number {
  const next = (ymd: string) => new Date(Date.parse(`${ymd}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  let n = 0;
  for (let d = next(today); d <= expiry; d = next(d)) if (isTradingDay(d)) n++;
  return n;
}
