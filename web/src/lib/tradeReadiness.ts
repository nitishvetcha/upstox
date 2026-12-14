// One GO / NO-GO answer for the dashboard banner. Fail closed: any missing or failed input is NO-GO, and the first
// failing check in the precedence below is the single reason shown.
export const STALE_QUOTE_MAX_AGE_SECONDS = 30;

export type NoGoReason =
  | "MARKET_CLOSED"
  | "TOKEN_UNVERIFIED"
  | "STREAM_DOWN"
  | "DAILY_LOSS_CAP_HIT"
  | "OUTSIDE_SCAN_WINDOW"
  | "PAST_LAST_ENTRY"
  | "NO_SCAN_YET"
  | "STALE_QUOTES";

export interface ReadinessInput {
  marketOpen: boolean;
  tokenVerified: boolean;
  streamStreaming: boolean;
  dailyLossCapHit: boolean;
  // exec-v1 entry-window reason for right now, or null when new entries are allowed.
  entryBlock: "OUTSIDE_SCAN_WINDOW" | "PAST_LAST_ENTRY" | "EXPIRY_LAST_ENTRY_CUTOFF" | null;
  lastScanAt: string | null;
  // Age of the freshest-eligible contract quote the decision would use; null when no eligible contract has a live quote.
  worstQuoteAgeSeconds: number | null;
}

export interface Readiness {
  go: boolean;
  reason: NoGoReason | null;
  detail: string;
}

export function tradeReadiness(i: ReadinessInput): Readiness {
  const no = (reason: NoGoReason, detail: string): Readiness => ({ go: false, reason, detail });
  if (!i.marketOpen) return no("MARKET_CLOSED", "Market is closed; no new entries.");
  if (!i.tokenVerified) return no("TOKEN_UNVERIFIED", "Upstox token is not verified in this session. Reconnect Upstox.");
  if (!i.streamStreaming) return no("STREAM_DOWN", "Upstox V3 stream is not streaming; quotes are polled or missing.");
  if (i.dailyLossCapHit) return no("DAILY_LOSS_CAP_HIT", "Daily loss cap reached; new entries are locked.");
  if (i.entryBlock === "OUTSIDE_SCAN_WINDOW") return no("OUTSIDE_SCAN_WINDOW", "Outside the exec-v1 scan window (09:45–14:45 IST).");
  if (i.entryBlock === "PAST_LAST_ENTRY") return no("PAST_LAST_ENTRY", "Past the exec-v1 last-entry time (14:15 IST).");
  if (i.entryBlock === "EXPIRY_LAST_ENTRY_CUTOFF") return no("PAST_LAST_ENTRY", "Expiry-day entry cutoff (11:30 IST).");
  if (!i.lastScanAt) return no("NO_SCAN_YET", "No collection run recorded today.");
  if (i.worstQuoteAgeSeconds === null) return no("STALE_QUOTES", "No eligible contract has a live quote.");
  if (i.worstQuoteAgeSeconds > STALE_QUOTE_MAX_AGE_SECONDS) {
    return no("STALE_QUOTES", `Worst eligible quote is ${Math.round(i.worstQuoteAgeSeconds)}s old (limit ${STALE_QUOTE_MAX_AGE_SECONDS}s).`);
  }
  return { go: true, reason: null, detail: "All checks pass." };
}
