// Live candidate query, against a temp database with fixture rows. Each excluded row fails exactly one filter.
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { closeSqliteDb, getSqliteDb } from "../services/sqliteLedger.ts";
import { candidateFromRow, loadLiveCandidates } from "./liveCandidates.ts";
import { toGraded } from "./candidates.ts";

const NOW = new Date("2026-12-11T10:00:00+05:30");
const TODAY = "2026-12-11T04:00:00.000Z";     // 09:30 IST
const LATER_TODAY = "2026-12-11T05:00:00.000Z";
const YESTERDAY = "2026-12-10T10:00:00.000Z";

let dir: string;
let db: DatabaseSync;

function insert(row: { id: string; createdAt: string; filterVersion: string | null; provenance: string; spread: number | null; age: number | null }) {
  db.prepare(
    `INSERT INTO paper_opportunities (
       id, created_at, updated_at, source, instrument_type, underlying, strike, option_type, strategy_type, direction,
       entry, stop, target1, target2, score, confidence, grade, status, opened_at, provenance, raw_json,
       filter_version, entry_spread_pct, entry_quote_age_ms
     ) VALUES (?, ?, ?, 'LIVE', 'OPTION', 'NIFTY', 24500, 'CE', 'LONG_CALL', 'BULLISH',
               142.5, 118, 178, 200, 80, 70, 'A+', 'OPEN', ?, ?, '{}', ?, ?, ?)`,
  ).run(row.id, row.createdAt, row.createdAt, row.createdAt, row.provenance, row.filterVersion, row.spread, row.age);
}

before(() => {
  dir = mkdtempSync(join(tmpdir(), "live-candidates-"));
  db = getSqliteDb(join(dir, "ledger.db"));
  insert({ id: "a-null-telemetry", createdAt: TODAY, filterVersion: "exec-v1.2 (2026-12-12)", provenance: "LIVE_COLLECTOR", spread: null, age: null });
  insert({ id: "b-populated", createdAt: LATER_TODAY, filterVersion: "exec-v1.2 (2026-12-12)", provenance: "LIVE_COLLECTOR", spread: 0.8, age: 1200 });
  insert({ id: "c-wrong-version", createdAt: TODAY, filterVersion: "exec-v1.1 (2026-12-10)", provenance: "LIVE_COLLECTOR", spread: 0.8, age: 1200 });
  insert({ id: "d-fixture", createdAt: TODAY, filterVersion: "exec-v1.2 (2026-12-12)", provenance: "FIXTURE", spread: 0.8, age: 1200 });
  insert({ id: "e-yesterday", createdAt: YESTERDAY, filterVersion: "exec-v1.2 (2026-12-12)", provenance: "LIVE_COLLECTOR", spread: 0.8, age: 1200 });
});

after(() => {
  closeSqliteDb();
  rmSync(dir, { recursive: true, force: true });
});

describe("loadLiveCandidates", () => {
  it("returns only today's exec-v1.2 live-collector rows", () => {
    const ids = loadLiveCandidates(NOW, db).map((c) => c.id).sort();
    assert.deepEqual(ids, ["a-null-telemetry", "b-populated"]);
  });

  it("a row with null telemetry grades Rejected with MISSING_TELEMETRY", () => {
    const a = toGraded(loadLiveCandidates(NOW, db).find((c) => c.id === "a-null-telemetry")!);
    assert.equal(a.fillGrade, "Rejected");
    assert.equal(a.fillReason, "MISSING_TELEMETRY");
  });

  it("a row with populated telemetry grades Prime", () => {
    const b = toGraded(loadLiveCandidates(NOW, db).find((c) => c.id === "b-populated")!);
    assert.equal(b.fillGrade, "Prime");
  });
});

describe("candidateFromRow", () => {
  it("keeps null telemetry null and maps the lane to exec-v1.2", () => {
    const c = candidateFromRow({ id: "x", underlying: "NIFTY", strike: null, option_type: null, entry: 1, stop: 1, target1: 2, grade: "B", entry_spread_pct: null, entry_quote_age_ms: undefined as unknown as null });
    assert.equal(c.entry_spread_pct, null);
    assert.equal(c.entry_quote_age_ms, null);
    assert.equal(c.lane, "exec-v1.2");
    assert.equal(c.optionType, "CE");
  });
});
