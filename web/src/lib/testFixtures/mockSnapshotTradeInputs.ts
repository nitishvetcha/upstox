// TEST FIXTURE ONLY. A mock snapshot whose breadth is labelled LIVE, so the engine can build a trade from it.
// Used by tests that need a trade-producing input (for example charge and fill checks). The source label stays MOCK,
// so provenance and guard tests still see MOCK. This is a test input, not market data. Production code never imports it.
import { mockSnapshot } from "../services/mock.ts";
import type { IndexId, Snapshot } from "../types.ts";

// The leg guard fails closed without price verification, so the test input carries the verification the Upstox
// live path produces: every chain quote LIVE, price-consistent and timed. The source labels are not changed.
export function withVerifiedChain(s: Snapshot, now: Date): Snapshot {
  const at = now.toISOString();
  const mark = <T extends { instrumentKey?: string | null }>(q: T, strike: number, type: "CE" | "PE") => ({
    ...q,
    instrumentKey: q.instrumentKey ?? `NSE_FO|TEST${strike}${type}`,
    lastTradeTime: at,
    ltpConsistent: true,
    contractPriceQuality: "CONTRACT_PRICE_LIVE" as const,
  });
  const chain = s.chain.map((r) => ({ ...r, call: mark(r.call, r.strike, "CE"), put: mark(r.put, r.strike, "PE") }));
  return {
    ...s,
    chain,
    optionPriceVerification: {
      state: "CONTRACT_PRICE_LIVE", chainAnalytics: "CHAIN_ANALYTICS_UNVERIFIED", oiAnalytics: "OI_ANALYTICS_UNAVAILABLE",
      volumeAnalytics: "VOLUME_ANALYTICS_UNAVAILABLE", analyticsProvenance: "UNAVAILABLE", quoteResponseTime: at,
      requestedKeys: chain.length * 2, coveredKeys: chain.length * 2, liveKeys: chain.length * 2, agingKeys: 0, staleKeys: 0,
      unavailableKeys: 0, mismatchedKeys: 0, eligibleKeys: chain.length * 2, missingKeys: [], error: null,
    },
  };
}

export function mockSnapshotTradeInputs(index: IndexId, now: Date): Snapshot {
  const s = mockSnapshot(index, now);
  // reason is reset to null: the pre-change LIVE breadth had no reason, and the engine reads it.
  return s.breadth ? { ...s, breadth: { ...s.breadth, status: "LIVE", reason: null } } : s;
}

// Decision tests that need the leg guard's live price verification (the shared input above has none).
export function mockSnapshotVerifiedTradeInputs(index: IndexId, now: Date): Snapshot {
  return withVerifiedChain(mockSnapshotTradeInputs(index, now), now);
}
