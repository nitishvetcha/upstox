// Entry telemetry, end to end: the collector's depth stamp is written to paper_opportunities and read back by the /scan
// loader. A candidate without a book stays fail-closed (MISSING_TELEMETRY), and exec-v1.1 rows stay off /scan.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import type { PaperOpportunity } from "./paperOpportunityStore.ts";
import { initSchema, saveOpportunityToSqlite } from "./sqliteLedger.ts";
import { candidateDepthStamp } from "./liveOpportunityCollector.ts";
import { quoteManager } from "./streamingQuoteManager.ts";
import { loadLiveCandidates } from "../recommendations/liveCandidates.ts";
import { EXEC_V1_2_FILTER_VERSION } from "./executionFilters.ts";
import { gradeCandidate, gradeReason } from "../recommendations/grade.ts";

const NOW = new Date("2026-12-14T08:00:00Z");
const feed = (ageMs: number) => NOW.getTime() - ageMs;

function opportunity(id: string, key: string, stamp: { entryQuoteAgeMs: number | null; entrySpreadPct: number | null }, filterVersion = EXEC_V1_2_FILTER_VERSION): PaperOpportunity {
  const iso = NOW.toISOString();
  return {
    id, createdAt: iso, updatedAt: iso, source: "LIVE", instrumentType: "OPTION", underlying: "NIFTY", symbol: "NIFTY",
    strike: 24500, optionType: "CE", strategyType: "LONG_CALL", direction: "BULLISH",
    entry: 142.5, stop: 118, target1: 178, target2: 200, score: 80, confidence: 70, grade: "A+",
    status: "OPEN", openedAt: iso, provenance: "LIVE_COLLECTOR", filterVersion, instrumentKey: key, ...stamp,
  } as unknown as PaperOpportunity;
}

function storedTelemetry(db: DatabaseSync, id: string): { spread: number | null; age: number | null } {
  const row = db.prepare("SELECT entry_spread_pct AS s, entry_quote_age_ms AS a FROM paper_opportunities WHERE id = ?").get(id) as { s: number | null; a: number | null };
  return { spread: row.s, age: row.a };
}

describe("entry telemetry persistence (Commit 3g)", () => {
  it("a candidate with a live book is written with its spread and age, and /scan grades it Prime", () => {
    const key = "NSE_FO|PERSIST_PRIME_CE";
    quoteManager.ingestTick({ instrumentKey: key, ltp: 100, bid: 99.5, ask: 100.5, feedTs: feed(2_000) });
    const stamp = candidateDepthStamp([key], NOW);
    const db = new DatabaseSync(":memory:");
    initSchema(db);

    saveOpportunityToSqlite(opportunity("PERSIST-PRIME", key, stamp), db);

    assert.deepEqual(storedTelemetry(db, "PERSIST-PRIME"), { spread: 1, age: 2_000 });
    const [cand] = loadLiveCandidates(NOW, db);
    assert.ok(cand, "the exec-v1.2 live row should be on /scan");
    assert.equal(gradeCandidate(cand), "Prime");
  });

  it("a candidate without a book is written with NULL telemetry and /scan shows MISSING_TELEMETRY (fail closed)", () => {
    const key = "NSE_FO|PERSIST_NOBOOK_CE";
    const stamp = candidateDepthStamp([key], NOW);
    const db = new DatabaseSync(":memory:");
    initSchema(db);

    saveOpportunityToSqlite(opportunity("PERSIST-NOBOOK", key, stamp), db);

    assert.deepEqual(storedTelemetry(db, "PERSIST-NOBOOK"), { spread: null, age: null });
    const [cand] = loadLiveCandidates(NOW, db);
    assert.ok(cand);
    assert.equal(gradeCandidate(cand), "Rejected");
    assert.equal(gradeReason(cand), "MISSING_TELEMETRY");
  });

  it("exec-v1.1 rows are not on /scan, so switching the filter version hides them rather than filling telemetry", () => {
    const key = "NSE_FO|PERSIST_V11_CE";
    quoteManager.ingestTick({ instrumentKey: key, ltp: 100, bid: 99.5, ask: 100.5, feedTs: feed(2_000) });
    const stamp = candidateDepthStamp([key], NOW);
    const db = new DatabaseSync(":memory:");
    initSchema(db);

    saveOpportunityToSqlite(opportunity("PERSIST-V11", key, stamp, "exec-v1.1 (2026-12-10)"), db);

    assert.equal(loadLiveCandidates(NOW, db).length, 0);
  });
});
