// Server-owned inputs for the TradeReadinessBanner. Each one is read the same way the page that shows it reads it.
import { marketStatus } from "./liveSessionController.ts";
import { verifyCurrentCredentialCached } from "./upstoxAuth.ts";
import { listCollectionRuns } from "./liveOpportunityCollector.ts";
import { ACTIVE_FILTER_VERSION, laneEntryWindow } from "./executionFilters.ts";
import { istToday } from "../time.ts";
import { boundedAwait } from "../boundedAwait.ts";
import type { ReadinessInput } from "../tradeReadiness.ts";
import { filterCandidates, toGraded } from "../recommendations/candidates.ts";
import { loadLiveCandidates, withLiveQuote } from "../recommendations/liveCandidates.ts";
import { fetchOptionLtps, type LiveQuote } from "./liveOptionLtp.ts";
import { getAccessToken } from "./upstoxAuth.ts";
import { getPaperTradingEngine } from "./paperStore.ts";
import { dailyRiskWithManual } from "../execution/guardState.ts";

export interface BannerServerInputs {
  marketOpen: boolean;
  tokenVerified: boolean;
  entryBlock: ReadinessInput["entryBlock"];
  lastScanAt: string | null;
}

// Seconds of the worst contract quote among rows the scan would act on (Prime or Standard with a live quote).
export function worstEligibleQuoteAge(rows: { fillGrade?: string; liveLtpAt?: string | null }[], now: Date): number | null {
  const ages = rows
    .filter((r) => (r.fillGrade === "Prime" || r.fillGrade === "Standard") && r.liveLtpAt)
    .map((r) => (now.getTime() - Date.parse(r.liveLtpAt as string)) / 1000)
    .filter(Number.isFinite);
  return ages.length ? Math.max(...ages) : null;
}

// Only a run recorded on the current IST day counts as today's scan.
export function lastScanToday(now: Date): string | null {
  const last = listCollectionRuns()[0];
  return last && istToday(new Date(last.timestamp)) === istToday(now) ? last.timestamp : null;
}

export async function bannerServerInputs(now: Date): Promise<BannerServerInputs> {
  const entry = laneEntryWindow({ lane: "exec-v1", expiry: null, now, filterVersion: ACTIVE_FILTER_VERSION });
  // Verified, not local: tokenStatus() never leaves CONFIGURED_UNVERIFIED, which pinned the banner to TOKEN_UNVERIFIED.
  const status = await boundedAwait(verifyCurrentCredentialCached(now).then((v) => v.status), 4_500, "UNKNOWN");
  return {
    marketOpen: marketStatus(now) === "OPEN",
    tokenVerified: status === "VERIFIED_CONNECTED",
    entryBlock: entry?.reason ?? null,
    lastScanAt: lastScanToday(now),
  };
}

// Same read the /scan page makes, for pages with no candidate table of their own. Bounded, and null when no eligible
// contract has a live quote.
export async function eligibleQuoteAgeNow(now: Date): Promise<number | null> {
  const rows = loadLiveCandidates(now);
  const keys = rows.flatMap((c) => (c.instrumentKey ? [c.instrumentKey] : []));
  if (keys.length === 0) return null;
  const token = await boundedAwait(getAccessToken().catch(() => null), 2_500, null);
  if (!token) return null;
  const live = await boundedAwait(fetchOptionLtps(token, keys), 4_500, { quotes: new Map<string, LiveQuote>(), error: null });
  const at = new Date().toISOString();
  return worstEligibleQuoteAge(filterCandidates(rows.map((c) => toGraded(withLiveQuote(c, live.quotes, at))), {}), now);
}

export function dailyLossCapHitNow(now: Date): boolean {
  return Boolean(dailyRiskWithManual(getPaperTradingEngine().getTrades(), now)?.lockedOut);
}
