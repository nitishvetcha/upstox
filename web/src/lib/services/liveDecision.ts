// Server side of the BUY / WAIT / NO TRADE answer (recommendations/decision.ts). Overview, Opportunities and the Telegram
// BUY alert all come through here, so they cannot disagree. Reads only: it places no orders.
import type { UnderlyingId } from "../types.ts";
import type { PaperOpportunity } from "./paperOpportunityStore.ts";
import { listPaperOpportunities } from "./paperOpportunityStore.ts";
import { decide, setupFromContract, spreadPctOf, type LiveDecision, type LiveSetup } from "../recommendations/decision.ts";
import { REAL_MONEY_INDEXES } from "../recommendations/actionVerdict.ts";
import { entryTimeBlock, SCAN_MAX_AGE_MS, SIGNAL_MAX_AGE_MS } from "../recommendations/entryGate.ts";
import { labCardMoney } from "../lab/cardMoney.ts";
import { lastLabScan } from "../lab/scanStatus.ts";
import { profileOf } from "../lab/profiles.ts";
import { dailyRiskWithManual } from "../execution/guardState.ts";
import { boundedAwait } from "../boundedAwait.ts";
import { evaluateVerifiedOptions } from "./optionLegGuard.ts";
import { fetchOptionLtps, type LiveQuote } from "./liveOptionLtp.ts";
import { getAccessToken } from "./upstoxAuth.ts";
import { getPaperTradingEngine } from "./paperStore.ts";
import { getSnapshot } from "./market.ts";
import { getRiskConfig } from "./risk/riskConfig.ts";

const FRESH_MS = 20_000;
const COLD_BUDGET_MS = 4_000;
const QUOTE_BUDGET_MS = 4_500;

export function runnerSetup(o: PaperOpportunity, scannedAt: string | null): LiveSetup | null {
  if (profileOf(o) !== "lab-options-runner" || o.status !== "OPEN" || o.strike == null || !o.optionType) return null;
  const lotSize = o.labMeta?.sizing?.lotSize ?? o.lotSize ?? null;
  return {
    lane: "OPTION_RUNNER", underlying: o.underlying, strike: o.strike, optionType: o.optionType, expiry: o.expiry, instrumentKey: o.instrumentKey,
    grade: o.grade, score: o.score, entry: o.entry, stop: o.stop, target1: o.target1, lotSize,
    maxEntry: labCardMoney({ entry: o.entry, stop: o.stop, target1: o.target1, lotSize }).maxEntry,
    ltp: null, spreadPct: null, quoteAt: null, // filled by withQuotes: a stored price is never used for a BUY
    scannedAt, signalAt: o.createdAt, dataLive: o.source === "LIVE",
  };
}

export function withQuotes(setups: LiveSetup[], quotes: Map<string, LiveQuote>, at: string): LiveSetup[] {
  return setups.map((s) => {
    const q = s.instrumentKey ? quotes.get(s.instrumentKey) : undefined;
    return q ? { ...s, ltp: q.ltp, spreadPct: spreadPctOf(q.bid, q.ask), quoteAt: at } : s;
  });
}

async function quoteAll(setups: LiveSetup[]): Promise<LiveSetup[]> {
  const keys = setups.flatMap((s) => (s.instrumentKey ? [s.instrumentKey] : []));
  if (keys.length === 0) return setups;
  const token = await boundedAwait(getAccessToken().catch(() => null), 2_500, null);
  if (!token) return setups;
  const live = await boundedAwait(fetchOptionLtps(token, keys), QUOTE_BUDGET_MS, { quotes: new Map<string, LiveQuote>(), error: null });
  return withQuotes(setups, live.quotes, new Date().toISOString());
}

function runnerSetups(now: Date): LiveSetup[] {
  return listPaperOpportunities()
    .filter((o) => now.getTime() - Date.parse(o.createdAt) <= SIGNAL_MAX_AGE_MS)
    .flatMap((o) => runnerSetup(o, lastLabScan()) ?? []);
}

function lockedOutNow(now: Date): boolean | null {
  try {
    return dailyRiskWithManual(getPaperTradingEngine().getTrades(), now)?.lockedOut ?? null;
  } catch {
    return null;
  }
}

// Scanned and quoted Exec-V1 setups, plus the Option Runner's. `now` is read last: the 5s quote limit counts from here.
async function decideWith(execSetups: LiveSetup[], scannedAt: string | null): Promise<LiveDecision> {
  const runner = await quoteAll(runnerSetups(new Date()));
  const now = new Date();
  const { accountCapital, riskPerTradePercent } = getRiskConfig();
  return { ...decide([...execSetups, ...runner], { now, lockedOut: lockedOutNow(now) }, scannedAt), perTradeLimitRs: (accountCapital * riskPerTradePercent) / 100 };
}

export type Scan = { setups: LiveSetup[]; scannedAt: string };
const scanCache = new Map<UnderlyingId, Scan>();
const inFlight = new Map<UnderlyingId, Promise<Scan>>();

function scanIndex(id: UnderlyingId): Promise<Scan> {
  const hit = scanCache.get(id);
  if (hit && Date.now() - Date.parse(hit.scannedAt) <= FRESH_MS) return Promise.resolve(hit);
  const running = inFlight.get(id);
  if (running) return running;
  const run = (async () => {
    const at = new Date();
    const snap = await getSnapshot(id);
    if (snap.fallbackReason) throw new Error(`${id}: live data unavailable (${snap.fallbackReason})`); // simulated data is not a scan
    const r = evaluateVerifiedOptions(snap, id.toUpperCase(), at);
    const scan = { setups: r.topOpportunities.flatMap((c) => setupFromContract(c, r, at.toISOString()) ?? []), scannedAt: at.toISOString() };
    scanCache.set(id, scan);
    return scan;
  })().finally(() => inFlight.delete(id));
  inFlight.set(id, run);
  return run;
}

// The last finished scan while the entry gate would still accept it. Its option prices are quoted again before any BUY.
export function usableScan(hit: Scan | undefined, nowMs: number): Scan | null {
  return hit && nowMs - Date.parse(hit.scannedAt) <= SCAN_MAX_AGE_MS ? hit : null;
}

// Scans the real-money indexes and answers. When a scan is slow or fails, the last finished one stands in only while it is
// within the entry gate's age limit; after that the index is left out. The slow scan keeps running for the next refresh.
export async function getLiveDecision(indexes: readonly string[] = REAL_MONEY_INDEXES): Promise<LiveDecision> {
  const scans = await Promise.all(indexes.map(async (i) => {
    const id = i.toLowerCase() as UnderlyingId;
    return (await boundedAwait<Scan | null>(scanIndex(id).catch(() => null), COLD_BUDGET_MS, null)) ?? usableScan(scanCache.get(id), Date.now());
  }));
  const done = scans.filter((s): s is Scan => s !== null);
  // The oldest scan speaks for the whole answer; one missing index means the answer is still refreshing.
  const scannedAt = done.length === indexes.length ? done.map((s) => s.scannedAt).sort()[0] : null;
  return decideWith(await quoteAll(done.flatMap((s) => s.setups)), scannedAt);
}

// Real-money indexes with an A or A+ record from the last 30 minutes while an entry window is open. Empty means the minute
// cycle has nothing to check, so it makes no market calls.
export function indexesToCheck(opps: PaperOpportunity[], now: Date): string[] {
  if (entryTimeBlock("EXEC_V1", null, now) && entryTimeBlock("OPTION_RUNNER", null, now)) return [];
  return REAL_MONEY_INDEXES.filter((index) => opps.some((o) => {
    const p = profileOf(o);
    const age = now.getTime() - Date.parse(o.createdAt);
    return o.underlying === index && (p === "exec-v1" || p === "lab-options-runner") && (o.grade === "A" || o.grade === "A+")
      && age >= 0 && age <= SIGNAL_MAX_AGE_MS;
  }));
}
