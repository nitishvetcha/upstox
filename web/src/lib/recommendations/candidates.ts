// Candidate payload for the recommendations page and API. Grades are computed at read time from the raw fields.
import type { LaneId } from "../config/lanes.ts";
import { gradeCandidate, gradeReason, type FillGrade } from "./grade.ts";

export interface RawCandidate {
  id: string;
  symbol: string;
  strike: number;
  optionType: "CE" | "PE";
  lane: LaneId;
  entry: number;
  stop: number;
  t1: number;
  grade: string;                         // conviction, from the existing `grade` column (A+ / A / B / C / REJECT / UNGRADED)
  entry_spread_pct: number | null;       // Commit 4 column
  entry_quote_age_ms: number | null;     // Commit 4 column
  instrumentKey?: string | null;         // option contract key, from the stored opportunity: the quote lookup needs it
  expiry?: string | null;                // YYYY-MM-DD, for DTE on the rationale line
  lotSize?: number | null;               // one lot's units, for Max Entry; null when unknown (no BUY)
  liveLtp?: number | null;               // fresh option LTP from this page load; null when no quote came back
  createdAt?: string | null;             // when the scan recorded it (ISO): an old row must not read BUY
  liveLtpAt?: string | null;             // when that quote arrived (ISO)
}

export interface GradedCandidate extends RawCandidate {
  fillGrade: FillGrade;
  fillReason: string;
}

export const PROVISIONAL_PRIME_NOTE = "Prime is provisional: 2 of 5 criteria active. RVOL and T1 deferred.";

export function toGraded(c: RawCandidate): GradedCandidate {
  const input = { entry_spread_pct: c.entry_spread_pct, entry_quote_age_ms: c.entry_quote_age_ms };
  return { ...c, fillGrade: gradeCandidate(input), fillReason: gradeReason(input) };
}

// "Perfect" = conviction A+ AND fill Prime. Neither alone qualifies.
export function filterCandidates(list: GradedCandidate[], opts: { fillGrade?: FillGrade; perfect?: boolean }): GradedCandidate[] {
  return list.filter((c) => {
    if (opts.perfect && !(c.grade === "A+" && c.fillGrade === "Prime")) return false;
    if (opts.fillGrade && c.fillGrade !== opts.fillGrade) return false;
    return true;
  });
}
