import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { candidateDepthStamp } from "./liveOpportunityCollector.ts";
import { quoteManager } from "./streamingQuoteManager.ts";
import { gradeCandidate, gradeReason } from "../recommendations/grade.ts";

const NOW = new Date("2026-12-11T06:00:00Z");
const feed = (ageMs: number) => NOW.getTime() - ageMs;

describe("collector candidate stamp reads the live book", () => {
  it("stamps age and spread from a live book, and that candidate grades Prime", () => {
    const key = "NSE_FO|STAMP_LIVE_CE";
    quoteManager.ingestTick({ instrumentKey: key, ltp: 100, bid: 99.5, ask: 100.5, feedTs: feed(2_000) });
    const stamp = candidateDepthStamp([key], NOW);
    assert.deepEqual(stamp, { entryQuoteAgeMs: 2_000, entrySpreadPct: 1 });
    assert.equal(gradeCandidate({ entry_spread_pct: stamp.entrySpreadPct, entry_quote_age_ms: stamp.entryQuoteAgeMs }), "Prime");
  });

  it("stamps null when a leg has no book, and that candidate grades Rejected with MISSING_TELEMETRY", () => {
    const stamp = candidateDepthStamp(["NSE_FO|STAMP_NOBOOK_CE"], NOW);
    assert.deepEqual(stamp, { entryQuoteAgeMs: null, entrySpreadPct: null });
    const grade = { entry_spread_pct: stamp.entrySpreadPct, entry_quote_age_ms: stamp.entryQuoteAgeMs };
    assert.equal(gradeCandidate(grade), "Rejected");
    assert.equal(gradeReason(grade), "MISSING_TELEMETRY");
  });

  it("stamps null when a leg key is missing, so one unknown leg fails the whole candidate", () => {
    const ok = "NSE_FO|STAMP_TWO_A_CE";
    quoteManager.ingestTick({ instrumentKey: ok, ltp: 100, bid: 99.5, ask: 100.5, feedTs: feed(1_000) });
    assert.deepEqual(candidateDepthStamp([ok, null], NOW), { entryQuoteAgeMs: null, entrySpreadPct: null });
  });

  it("stamps null for a book with a zero feed stamp", () => {
    const key = "NSE_FO|STAMP_ZERO_CE";
    quoteManager.ingestTick({ instrumentKey: key, ltp: 100, bid: 99.5, ask: 100.5, feedTs: 0 });
    assert.deepEqual(candidateDepthStamp([key], NOW), { entryQuoteAgeMs: null, entrySpreadPct: null });
  });
});
