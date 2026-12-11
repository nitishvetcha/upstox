// Entry gate on the live WebSocket book of one option contract. Pure: the clock is passed in.
// The quote age is measured from the feed frame's currentTs of the tick that carried the book. There is no REST fallback:
// a book without a feed timestamp is rejected, never aged from the exchange last-trade time.
import { midSpreadPct } from "../services/executionFilters.ts";

export interface DepthSnapshot {
  bid: number | null;
  ask: number | null;
  depthFeedTs: number | null; // epoch ms, from the frame that carried this book
}

export type DepthGate =
  | { ok: true; quoteAgeMs: number; spreadPct: number; freshnessFlag: "LOW_FRESHNESS" | null }
  | { ok: false; reason: "NO_DEPTH_QUOTE" | "MISSING_QUOTE_TS" | "FUTURE_QUOTE_TS" | "STALE_QUOTE" };

// A feed stamp this far ahead of our clock is a clock problem, not a fresh quote.
export const MAX_FUTURE_SKEW_MS = 2_000;
// Entry is refused on a book older than this. Between LOW_FRESHNESS_AGE_MS and this, the entry is accepted and flagged.
export const MAX_ENTRY_QUOTE_AGE_MS = 30_000;
export const LOW_FRESHNESS_AGE_MS = 5_000;

export function depthQuoteGate(q: DepthSnapshot | null | undefined, now: number): DepthGate {
  const spread = q ? midSpreadPct(q.bid, q.ask) : null;
  if (!q || spread === null) return { ok: false, reason: "NO_DEPTH_QUOTE" };
  if (q.depthFeedTs === null || !Number.isFinite(q.depthFeedTs)) return { ok: false, reason: "MISSING_QUOTE_TS" };
  const age = now - q.depthFeedTs;
  if (age < -MAX_FUTURE_SKEW_MS) return { ok: false, reason: "FUTURE_QUOTE_TS" };
  if (age > MAX_ENTRY_QUOTE_AGE_MS) return { ok: false, reason: "STALE_QUOTE" };
  const quoteAgeMs = Math.max(0, Math.round(age));
  return {
    ok: true,
    quoteAgeMs,
    spreadPct: Math.round(spread * 10_000) / 100,
    freshnessFlag: quoteAgeMs > LOW_FRESHNESS_AGE_MS ? "LOW_FRESHNESS" : null,
  };
}

export interface EntryDepthStamp { entryQuoteAgeMs: number | null; entrySpreadPct: number | null }

// Candidate-time stamp over every leg of a candidate, worst leg wins: oldest book age, widest spread (percent of mid).
// Any leg without a usable book (missing, no feed stamp, or stamped in the future) gives null for both fields.
export function worstLegDepth(books: Array<DepthSnapshot | null | undefined>, now: number): EntryDepthStamp {
  const none: EntryDepthStamp = { entryQuoteAgeMs: null, entrySpreadPct: null };
  if (!books.length) return none;
  let age = 0;
  let spread = 0;
  for (const b of books) {
    const s = b ? midSpreadPct(b.bid, b.ask) : null;
    if (!b || s === null || b.depthFeedTs === null || !(b.depthFeedTs > 0)) return none;
    const legAge = now - b.depthFeedTs;
    if (legAge < -MAX_FUTURE_SKEW_MS) return none;
    age = Math.max(age, legAge);
    spread = Math.max(spread, s);
  }
  return { entryQuoteAgeMs: Math.max(0, Math.round(age)), entrySpreadPct: Math.round(spread * 10_000) / 100 };
}
