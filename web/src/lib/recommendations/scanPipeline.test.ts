// Scan pipeline on populated fixture rows: real SELECT -> grade -> filter, against a temp database.
// Not live data. Every row here is synthetic; live rows fill in after exec-v1.2 Commit 3h-b.
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { closeSqliteDb, getSqliteDb } from "../services/sqliteLedger.ts";
import { loadLiveCandidates } from "./liveCandidates.ts";
import { filterCandidates, toGraded } from "./candidates.ts";

const NOW = new Date("2026-12-11T10:00:00+05:30");
const TODAY = "2026-12-11T04:00:00.000Z";
const EXEC = "exec-v1.2 (2026-12-12)";

let dir: string;
let db: DatabaseSync;

interface Fixture { id: string; grade: string; spread: number | null; age: number | null; filter?: string; provenance?: string }

function insert(f: Fixture) {
  db.prepare(
    `INSERT INTO paper_opportunities (
       id, created_at, updated_at, source, instrument_type, underlying, strike, option_type, strategy_type, direction,
       entry, stop, target1, target2, score, confidence, grade, status, opened_at, provenance, raw_json,
       filter_version, entry_spread_pct, entry_quote_age_ms
     ) VALUES (?, ?, ?, 'LIVE', 'OPTION', 'NIFTY', 24500, 'CE', 'LONG_CALL', 'BULLISH',
               142.5, 118, 178, 200, 80, 70, ?, 'OPEN', ?, ?, '{}', ?, ?, ?)`,
  ).run(f.id, TODAY, TODAY, f.grade, TODAY, f.provenance ?? "LIVE_COLLECTOR", f.filter ?? EXEC, f.spread, f.age);
}

// Each row isolates one rule.
const FIXTURES: Fixture[] = [
  { id: "perfect", grade: "A+", spread: 0.8, age: 1200 },           // A+ and Prime: the only "Perfect"
  { id: "prime-conviction-a", grade: "A", spread: 1.0, age: 2000 }, // Prime fill, conviction A: not Perfect
  { id: "standard-aplus", grade: "A+", spread: 1.9, age: 9000 },   // A+ conviction, Standard fill: not Perfect
  { id: "standard-b", grade: "B", spread: 2.5, age: 30000 },        // exactly on the exec gates: Standard
  { id: "spread-breach", grade: "A+", spread: 2.6, age: 1000 },     // Rejected: spread above the exec gate
  { id: "quote-breach", grade: "A+", spread: 0.5, age: 30001 },     // Rejected: quote older than the exec gate
  { id: "no-telemetry", grade: "A+", spread: null, age: null },     // Rejected: MISSING_TELEMETRY
  { id: "old-filter", grade: "A+", spread: 0.8, age: 1200, filter: "exec-v1.1 (2026-12-10)" },    // excluded
  { id: "fixture-provenance", grade: "A+", spread: 0.8, age: 1200, provenance: "FIXTURE" },        // excluded
];

before(() => {
  dir = mkdtempSync(join(tmpdir(), "scan-pipeline-"));
  db = getSqliteDb(join(dir, "ledger.db"));
  for (const f of FIXTURES) insert(f);
});

after(() => {
  closeSqliteDb();
  rmSync(dir, { recursive: true, force: true });
});

const graded = () => loadLiveCandidates(NOW, db).map(toGraded);
const byId = (id: string) => graded().find((c) => c.id === id)!;

describe("populated fixture rows through the real query", () => {
  it("excludes the wrong filter version and non-live provenance, keeps the other seven", () => {
    const ids = graded().map((c) => c.id).sort();
    assert.equal(ids.length, 7);
    assert.ok(!ids.includes("old-filter"));
    assert.ok(!ids.includes("fixture-provenance"));
  });

  it("grades each row by its one rule", () => {
    assert.equal(byId("perfect").fillGrade, "Prime");
    assert.equal(byId("prime-conviction-a").fillGrade, "Prime");
    assert.equal(byId("standard-aplus").fillGrade, "Standard");
    assert.equal(byId("standard-b").fillGrade, "Standard");
    assert.equal(byId("spread-breach").fillGrade, "Rejected");
    assert.equal(byId("spread-breach").fillReason, "Rejected: spread 2.6% above 2.5%");
    assert.equal(byId("quote-breach").fillGrade, "Rejected");
    assert.equal(byId("no-telemetry").fillReason, "MISSING_TELEMETRY");
  });

  it("the Perfect filter keeps only A+ conviction AND Prime fill", () => {
    assert.deepEqual(filterCandidates(graded(), { perfect: true }).map((c) => c.id), ["perfect"]);
  });

  it("the Standard filter keeps only Standard fills", () => {
    assert.deepEqual(filterCandidates(graded(), { fillGrade: "Standard" }).map((c) => c.id).sort(), ["standard-aplus", "standard-b"]);
  });

  it("the Rejected filter keeps the three that breach or lack telemetry", () => {
    assert.deepEqual(filterCandidates(graded(), { fillGrade: "Rejected" }).map((c) => c.id).sort(), ["no-telemetry", "quote-breach", "spread-breach"]);
  });

  it("a day with no rows is an empty list, not an error", () => {
    assert.deepEqual(loadLiveCandidates(new Date("2026-12-20T10:00:00+05:30"), db), []);
  });
});
