// Live candidates for the recommendations page and API: read-only SELECT on paper_opportunities, exec-v1.2 live-collector rows from today (IST).
import { getSqliteDb } from "../services/sqliteLedger.ts";
import type { DatabaseSync } from "node:sqlite";
import { EXEC_V1_2_FILTER_VERSION } from "../services/executionFilters.ts";
import { istDay } from "../paperMath.ts";
import type { RawCandidate } from "./candidates.ts";

// TODO: after Commit 3g lands, live DB rows will populate entry_spread_pct and entry_quote_age_ms.
// Until then, all rows grade Rejected/MISSING_TELEMETRY.

export interface CandidateRow {
  id: string;
  underlying: string;
  strike: number | null;
  option_type: string | null;
  entry: number;
  stop: number;
  target1: number;
  grade: string;
  entry_spread_pct: number | null;
  entry_quote_age_ms: number | null;
}

// Pure: maps a row to the candidate shape. Null telemetry stays null so the grader fails closed.
export function candidateFromRow(row: CandidateRow): RawCandidate {
  return {
    id: row.id,
    symbol: row.underlying,
    strike: row.strike ?? 0,
    optionType: row.option_type === "PE" ? "PE" : "CE",
    lane: "exec-v1.2",
    entry: row.entry,
    stop: row.stop,
    t1: row.target1,
    grade: row.grade,
    entry_spread_pct: row.entry_spread_pct ?? null,
    entry_quote_age_ms: row.entry_quote_age_ms ?? null,
  };
}

// Today's IST midnight as an instant, for the created_at lower bound.
function istMidnightIso(now: Date): string {
  return new Date(`${istDay(now)}T00:00:00+05:30`).toISOString();
}

export function loadLiveCandidates(now: Date = new Date(), db: DatabaseSync = getSqliteDb()): RawCandidate[] {
  const rows = db.prepare(
    `SELECT id, underlying, strike, option_type, entry, stop, target1, grade, entry_spread_pct, entry_quote_age_ms
       FROM paper_opportunities
      WHERE filter_version = ? AND provenance = 'LIVE_COLLECTOR' AND created_at >= ?
      ORDER BY created_at DESC`,
  ).all(EXEC_V1_2_FILTER_VERSION, istMidnightIso(now)) as unknown as CandidateRow[];
  return rows.map(candidateFromRow);
}
