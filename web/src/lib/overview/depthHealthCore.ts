// Depth-health math. Pure: no store or logger imports, so the client card can import this file.
// A quote's depthFeedTs is stamped only from a WebSocket frame that carried a book (bid and ask).
// Simulation and REST-fallback ticks never set it, so a non-null stamp means real depth arrived.

export const DEPTH_GREEN_MS = 5_000;
export const DEPTH_AMBER_MS = 30_000;
export const DEPTH_STALE_MS = 30_000;

export type DepthSource = "websocket" | "none" | "unknown";

export interface DepthHealth {
  quoteCount: number | null;
  latestFeedTs: number | null; // epoch ms: newest WebSocket book frame across tracked quotes
  serverClockMs: number | null;
  deltaMs: number | null; // serverClockMs - latestFeedTs
  staleCount: number | null; // quotes whose book stamp is older than DEPTH_STALE_MS
  source: DepthSource;
}

export function computeDepthHealth(quotes: ReadonlyArray<{ depthFeedTs: number | null }>, now: number): DepthHealth {
  const stamps = quotes
    .map((q) => q.depthFeedTs)
    .filter((t): t is number => typeof t === "number" && Number.isFinite(t));
  const latestFeedTs = stamps.length > 0 ? Math.max(...stamps) : null;
  return {
    quoteCount: quotes.length,
    latestFeedTs,
    serverClockMs: now,
    deltaMs: latestFeedTs === null ? null : now - latestFeedTs,
    staleCount: stamps.filter((t) => now - t > DEPTH_STALE_MS).length,
    source: latestFeedTs === null ? "none" : "websocket",
  };
}

// Fail-closed reading: the store could not be read, so nothing is claimed about the feed.
export function unknownDepthHealth(now: number): DepthHealth {
  return { quoteCount: null, latestFeedTs: null, serverClockMs: now, deltaMs: null, staleCount: null, source: "unknown" };
}

export type DiagnosticsTone = "green" | "amber" | "red";

// Green = depth flowing. Red = depth silent or unknown. Amber = depth lagging.
export function diagnosticsTone(h: DepthHealth): DiagnosticsTone {
  if (h.source !== "websocket" || h.deltaMs === null) return "red";
  if (h.deltaMs < DEPTH_GREEN_MS) return "green";
  return h.deltaMs < DEPTH_AMBER_MS ? "amber" : "red";
}
