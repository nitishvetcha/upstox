// Fill grade: how cleanly a candidate can be entered (spread and quote freshness at entry). Pure: no DB, no raw_json, no clock.
// Conviction (the existing `grade` column: score, RR, confidence) is a separate field and is never derived here.
// Fixtures and the eventual SQLite columns feed this same function.
import { MAX_ENTRY_QUOTE_AGE_MS } from "../execution/depthQuote.ts";
import { MAX_SPREAD_OF_MID } from "../services/executionFilters.ts";

export type FillGrade = "Prime" | "Standard" | "Rejected";

export interface FillInput {
  entry_spread_pct: number | null | undefined; // percent of mid, e.g. 1.2 means 1.2%
  entry_quote_age_ms: number | null | undefined;
}

export const GRADE_THRESHOLDS = {
  // User-specified stricter ceiling; not derived from exec gate.
  prime: { spreadPct: 1.2, quoteAgeMs: 5_000 },
  // Exec-v1.2 entry gates, read from the engine. Spread: MAX_SPREAD_OF_MID is a fraction (0.025), so convert to percent.
  standard: { spreadPct: Math.round(MAX_SPREAD_OF_MID * 10_000) / 100, quoteAgeMs: MAX_ENTRY_QUOTE_AGE_MS },
} as const;

const usable = (v: number | null | undefined): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

export function gradeCandidate(c: FillInput): FillGrade {
  if (!usable(c.entry_spread_pct) || !usable(c.entry_quote_age_ms)) return "Rejected"; // fail closed
  const { entry_spread_pct: s, entry_quote_age_ms: q } = c;
  if (s <= GRADE_THRESHOLDS.prime.spreadPct && q <= GRADE_THRESHOLDS.prime.quoteAgeMs) return "Prime";
  if (s <= GRADE_THRESHOLDS.standard.spreadPct && q <= GRADE_THRESHOLDS.standard.quoteAgeMs) return "Standard";
  return "Rejected";
}

export function gradeReason(c: FillInput): string {
  if (!usable(c.entry_spread_pct) || !usable(c.entry_quote_age_ms)) return "MISSING_TELEMETRY";
  const { entry_spread_pct: s, entry_quote_age_ms: q } = c;
  const grade = gradeCandidate(c);
  if (grade === "Prime") {
    return `Prime: spread ${s}% within ${GRADE_THRESHOLDS.prime.spreadPct}% and quote age ${q} ms within ${GRADE_THRESHOLDS.prime.quoteAgeMs} ms`;
  }
  if (grade === "Standard") {
    return `Standard: spread ${s}% within the ${GRADE_THRESHOLDS.standard.spreadPct}% entry gate and quote age ${q} ms within ${GRADE_THRESHOLDS.standard.quoteAgeMs} ms`;
  }
  const breaches: string[] = [];
  if (s > GRADE_THRESHOLDS.standard.spreadPct) breaches.push(`spread ${s}% above ${GRADE_THRESHOLDS.standard.spreadPct}%`);
  if (q > GRADE_THRESHOLDS.standard.quoteAgeMs) breaches.push(`quote age ${q} ms above ${GRADE_THRESHOLDS.standard.quoteAgeMs} ms`);
  return `Rejected: ${breaches.join(" and ")}`;
}
