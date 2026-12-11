// Server-side depth health: reads the in-process quote store (read-only) and fails closed if it cannot.
import { quoteManager } from "../services/streamingQuoteManager.ts";
import { logEvent } from "../ops/structuredLog.ts";
import { computeDepthHealth, unknownDepthHealth, type DepthHealth } from "./depthHealthCore.ts";

type QuoteReader = { getAllQuotes(): ReadonlyArray<{ depthFeedTs: number | null }> };

let lastUnknownLogMs = 0;

export function loadDepthHealth(now = Date.now(), reader: QuoteReader = quoteManager): DepthHealth {
  try {
    const quotes = reader.getAllQuotes();
    if (!Array.isArray(quotes)) throw new Error("getAllQuotes did not return an array");
    return computeDepthHealth(quotes, now);
  } catch (err) {
    // The summary is polled every few seconds, so the reason is logged at most once a minute.
    if (now - lastUnknownLogMs >= 60_000) {
      lastUnknownLogMs = now;
      logEvent("warn", "DEPTH_HEALTH_UNKNOWN", { reason: err instanceof Error ? err.message : String(err) });
    }
    return unknownDepthHealth(now);
  }
}
