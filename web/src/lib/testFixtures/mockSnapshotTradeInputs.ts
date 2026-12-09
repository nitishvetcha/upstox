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
    // A verified chain derives IV and Greeks from the exchange LTP, so they are not vendor-reported.
    ivProvenance: "INDEPENDENTLY_DERIVED" as const,
    greeksProvenance: "INDEPENDENTLY_DERIVED" as const,
  });
  const chain = s.chain.map((r) => ({ ...r, call: mark(r.call, r.strike, "CE"), put: mark(r.put, r.strike, "PE") }));
  return {
    ...s,
    chain,
    optionPriceVerification: verifiedChainSummary(at, chain.length * 2),
  };
}

// A complete live chain summary: OI and volume analytics verified, so chain analytics pass (same shape as optionPriceVerification).
export function verifiedChainSummary(at: string, keys: number) {
  return {
    state: "CONTRACT_PRICE_LIVE" as const, chainAnalytics: "CHAIN_ANALYTICS_VERIFIED_BOUNDED" as const,
    oiAnalytics: "OI_ANALYTICS_VERIFIED_BOUNDED" as const, volumeAnalytics: "VOLUME_ANALYTICS_VERIFIED_BOUNDED" as const,
    analyticsProvenance: "UPSTOX_FULL_QUOTES_V3_BOUNDED_REST_SNAPSHOT" as const, quoteResponseTime: at,
    requestedKeys: keys, coveredKeys: keys, liveKeys: keys, agingKeys: 0, staleKeys: 0,
    unavailableKeys: 0, mismatchedKeys: 0, eligibleKeys: keys, missingKeys: [] as string[], error: null,
  };
}

// Same as withVerifiedChain, and the hard sources (market, option chain, technical) are LIVE as in a live session.
export function withLiveSources(s: Snapshot, now: Date): Snapshot {
  const at = now.toISOString();
  const live = () => ({ source: "LIVE" as const, provider: "UPSTOX" as const, fetchedAt: at, lastTradeTime: at });
  const v = withVerifiedChain(s, now);
  return { ...v, sources: { ...v.sources, market: live(), optionChain: live(), technical: live() } };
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
