// Live candidates for the recommendations page and API: read-only SELECT on paper_opportunities, exec-v1.2 live-collector rows from today (IST).
import { getSqliteDb } from "../services/sqliteLedger.ts";
import type { DatabaseSync } from "node:sqlite";
import { EXEC_V1_2_FILTER_VERSION } from "../services/executionFilters.ts";
import type { LiveQuote } from "../services/liveOptionLtp.ts";
import { istDay } from "../paperMath.ts";
import type { RawCandidate } from "./candidates.ts";

// TODO: after Commit 3g lands, live DB rows will populate entry_spread_pct and entry_quote_age_ms.
// Until then, all rows grade Rejected/MISSING_TELEMETRY.

// Fallback lot sizes for records stored before the provider's lot was kept. NSE circular NSE/FAOP/70616 (2026 contracts):
// NIFTY 65, BANKNIFTY 30, FINNIFTY 60. The provider's lot on the stored opportunity wins whenever it is present.
// Real-money indexes only: any other underlying has no lot, so no Max Entry and no BUY.
export const CALIBRATION_LOT_SIZE: Readonly<Record<string, number>> = { NIFTY: 65, BANKNIFTY: 30, FINNIFTY: 60 };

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
  raw_json?: string | null;
}

// The stored opportunity is JSON (sqliteLedger writes JSON.stringify(opp)): the instrument key and the provider's lot live there.
function storedOf(raw: string | null | undefined): { instrumentKey: string | null; lotSize: number | null; expiry: string | null } {
  const none = { instrumentKey: null, lotSize: null, expiry: null };
  if (!raw) return none;
  try {
    const o = JSON.parse(raw) as { instrumentKey?: unknown; lotSize?: unknown; expiry?: unknown };
    return {
      instrumentKey: typeof o.instrumentKey === "string" && o.instrumentKey.length > 0 ? o.instrumentKey : null,
      lotSize: typeof o.lotSize === "number" && Number.isFinite(o.lotSize) && o.lotSize > 0 ? o.lotSize : null,
      expiry: typeof o.expiry === "string" && /^\d{4}-\d{2}-\d{2}$/.test(o.expiry) ? o.expiry : null,
    };
  } catch {
    return none;
  }
}

// Pure: maps a row to the candidate shape. Null telemetry stays null so the grader fails closed.
export function candidateFromRow(row: CandidateRow): RawCandidate {
  const stored = storedOf(row.raw_json);
  const lotSize = stored.lotSize ?? CALIBRATION_LOT_SIZE[row.underlying.toUpperCase()] ?? null;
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
    instrumentKey: stored.instrumentKey,
    expiry: stored.expiry,
    lotSize,
    liveLtp: null,
    liveLtpAt: null,
  };
}

// Pure: sets the fresh option LTP from the quote map. A candidate with no quote keeps liveLtp null, so its verdict fails safe.
export function withLiveQuote(c: RawCandidate, quotes: Map<string, LiveQuote>, at: string): RawCandidate {
  const q = c.instrumentKey ? quotes.get(c.instrumentKey) : undefined;
  return q === undefined ? c : { ...c, liveLtp: q.ltp, liveLtpAt: at };
}

// Today's IST midnight as an instant, for the created_at lower bound.
function istMidnightIso(now: Date): string {
  return new Date(`${istDay(now)}T00:00:00+05:30`).toISOString();
}

export function loadLiveCandidates(now: Date = new Date(), db: DatabaseSync = getSqliteDb()): RawCandidate[] {
  const rows = db.prepare(
    `SELECT id, underlying, strike, option_type, entry, stop, target1, grade, entry_spread_pct, entry_quote_age_ms, raw_json
       FROM paper_opportunities
      WHERE filter_version = ? AND provenance = 'LIVE_COLLECTOR' AND created_at >= ?
      ORDER BY created_at DESC`,
  ).all(EXEC_V1_2_FILTER_VERSION, istMidnightIso(now)) as unknown as CandidateRow[];
  return rows.map(candidateFromRow);
}
