// Pre-warm: ATM±7 keys are subscribed from the chain snapshot before candidates are stamped.
// Step-3 synthetic check: after pre-warm and a book arriving for a near-the-money key, the collector writes a non-NULL
// entry quote age; an out-of-band key stamps NULL on first sight. The book is injected into quoteManager, not sent over a socket.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { preWarmKeys, runLiveOpportunityCollection } from "./liveOpportunityCollector.ts";
import { quoteManager } from "./streamingQuoteManager.ts";
import { upstoxStreamClient } from "./upstoxStreamClient.ts";
import type { ChainSnapshotRow, OptionsOpportunityResult } from "../engine/opportunityEngine.ts";
import type { StockOpportunityResult } from "../engine/stockOpportunityEngine.ts";

const MARKET_OPEN = new Date("2026-10-06T05:00:00.000Z"); // 10:30 IST, market open
const ATM = 24000;

function chainRows(strikes: number[], withKeys = true): ChainSnapshotRow[] {
  return strikes.flatMap((strike) => (["CE", "PE"] as const).map((optionType) => ({
    strike, optionType, bid: 99, ask: 101, ltp: 100, iv: 15, delta: 0.5, theta: null, gamma: null, oi: 50000, volume: 20000,
    ivProvenance: null, greeksProvenance: null, quoteFetchedAt: MARKET_OPEN.toISOString(),
    instrumentKey: withKeys ? `NSE_FO|PREWARM_${strike}_${optionType}` : null,
  })));
}

const strikesAround = (n: number) => Array.from({ length: 2 * n + 1 }, (_, i) => ATM + (i - n) * 50);

describe("preWarmKeys", () => {
  it("takes ATM±7 strikes for both CE and PE, and skips rows without a key", () => {
    const rows = chainRows(strikesAround(7));
    const keys = preWarmKeys(rows, ATM);
    assert.equal(keys.length, 30);
    assert.ok(keys.includes(`NSE_FO|PREWARM_${ATM - 350}_CE`), "7 strikes below ATM is in");
    assert.ok(!keys.includes(`NSE_FO|PREWARM_${ATM + 400}_PE`), "8 strikes above ATM is out");
    assert.deepEqual(preWarmKeys(chainRows(strikesAround(7), false), ATM), []);
  });
});

describe("pre-warm then stamp (synthetic, in-process)", () => {
  it("a near-the-money key stamps non-NULL after pre-warm and its book; an out-of-band key stamps NULL", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prewarm-"));
    process.env.PAPER_OPPORTUNITY_DIR = path.join(dir, "opps");
    process.env.COLLECTION_LOG_DIR = path.join(dir, "logs");
    process.env.SESSION_EVIDENCE_DIR = path.join(dir, "sessions");
    process.env.ACCOUNT_CAPITAL = "10000000";
    try {
      const { listPaperOpportunities } = await import("./paperOpportunityStore.ts");
      const chain = { spot: ATM, atmStrike: ATM, dataQuality: { market: "LIVE" }, chainSnapshot: chainRows(strikesAround(7)), rejectedContracts: [], topOpportunities: [] };
      const noStocks = async () => ({ source: "UPSTOX" as const, topOpportunities: [] } as unknown as StockOpportunityResult);
      const emptyFetch = async () => chain as unknown as OptionsOpportunityResult;

      // Run 1: pre-warm only (no candidate). Subscribes the chain's ATM±7 keys.
      await runLiveOpportunityCollection(emptyFetch, emptyFetch, noStocks, MARKET_OPEN);
      assert.ok(upstoxStreamClient.getSubscribedInstruments().includes(`NSE_FO|PREWARM_${ATM}_CE`), "ATM CE key pre-warmed");

      // The feed delivers the book for that key (as the stream would): feed stamp 1 s before the scan.
      quoteManager.ingestTick({ instrumentKey: `NSE_FO|PREWARM_${ATM}_CE`, ltp: 100, bid: 99.8, ask: 100.2, feedTs: MARKET_OPEN.getTime() - 1_000 });

      // Run 2: candidate on the pre-warmed key, and one on a key outside the pre-warm window.
      const candidate = (instrumentKey: string) => ({
        instrumentKey, optionType: "CE" as const, strike: ATM, expiry: "2026-10-15", strategyType: "MOMENTUM",
        entry: 100, stop: 80, target1: 130, target2: 160, iv: 15, delta: 0.5, oi: 50000, volume: 20000, bid: 99.8, ask: 100.2, spreadPct: 0.4,
        opportunityScore: 88, confidence: 85, grade: "A" as const, signalAgreement: 4, reasons: [],
      });
      const withCandidates = async () => ({ ...chain, topOpportunities: [candidate(`NSE_FO|PREWARM_${ATM}_CE`), candidate("NSE_FO|OUT_OF_BAND_CE")] } as unknown as OptionsOpportunityResult);
      const res = await runLiveOpportunityCollection(withCandidates, emptyFetch, noStocks, MARKET_OPEN);
      assert.equal(res.created, 2, res.errors.join("; "));

      const byKey = (k: string) => listPaperOpportunities().find((o) => o.instrumentKey === k)!;
      const near = byKey(`NSE_FO|PREWARM_${ATM}_CE`);
      assert.equal(near.entryQuoteAgeMs, 1_000, "pre-warmed key: non-NULL age from its book");
      assert.ok((near.entrySpreadPct ?? 0) > 0, "pre-warmed key: non-NULL spread");
      const outside = byKey("NSE_FO|OUT_OF_BAND_CE");
      assert.equal(outside.entryQuoteAgeMs, null, "out-of-band key: NULL on first sight");
    } finally {
      for (const k of ["PAPER_OPPORTUNITY_DIR", "COLLECTION_LOG_DIR", "SESSION_EVIDENCE_DIR", "ACCOUNT_CAPITAL"]) delete process.env[k];
    }
  });
});
