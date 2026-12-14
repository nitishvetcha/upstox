// Entry price gate for option contracts: a contract with no print passes only when its own book vouched for it, and a
// stale print is refused with its age. Also covers the one-line error summary the bot logs per scan.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { contractFreshnessRefusal, summarizeCollectErrors } from "./liveOpportunityCollector.ts";

type Candidate = Parameters<typeof contractFreshnessRefusal>[0];
const NOW = new Date("2026-12-14T09:30:00Z");
const cand = (fields: Partial<Candidate>) => fields as Candidate;

describe("contractFreshnessRefusal", () => {
  it("accepts a contract with no print when its own book vouched for it", () => {
    assert.equal(contractFreshnessRefusal(cand({ lastTradeTime: null, depthVouched: true }), NOW, "OPEN"), null);
  });

  it("refuses a contract with no print and no vouching book as NO_PRINT", () => {
    const r = contractFreshnessRefusal(cand({ lastTradeTime: null, depthVouched: false }), NOW, "OPEN");
    assert.equal(r?.code, "STALE_CONTRACT_NO_PRINT");
  });

  it("refuses a print three hours old as OLD_PRINT and says how old it is", () => {
    const old = new Date(NOW.getTime() - 3 * 3_600_000).toISOString();
    const r = contractFreshnessRefusal(cand({ lastTradeTime: old, depthVouched: false }), NOW, "OPEN");
    assert.equal(r?.code, "STALE_CONTRACT_OLD_PRINT");
    assert.equal(r?.detail, "last print 180 min old");
  });

  it("accepts a print from ten seconds ago", () => {
    const fresh = new Date(NOW.getTime() - 10_000).toISOString();
    assert.equal(contractFreshnessRefusal(cand({ lastTradeTime: fresh, depthVouched: false }), NOW, "OPEN"), null);
  });
});

describe("summarizeCollectErrors", () => {
  it("returns null when a scan had no errors", () => {
    assert.equal(summarizeCollectErrors([]), null);
  });

  it("counts total, distinct and the most frequent messages", () => {
    assert.equal(summarizeCollectErrors(["a", "a", "b"]), "3 total, 2 distinct | 2x a | 1x b");
  });
});
