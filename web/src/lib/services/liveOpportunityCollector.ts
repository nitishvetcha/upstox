// Phase 24 — Live opportunity collector.
// Connects Phase 22 opportunity engines to Phase 23 paper store.
// Only creates paper trades from LIVE sources during an open market session.
// Idempotent: duplicate identities are skipped, not re-created.
import * as fs from "node:fs";
import * as path from "node:path";
import { ACTIVE_FILTER_VERSION, COLLECTOR_FILTER_VERSION, LANE_V12_WINDOWS, executionBlockFor, laneEntryWindow } from "./executionFilters.ts";
import { logEvent } from "../ops/structuredLog.ts";
import { worstLegDepth, type EntryDepthStamp } from "../execution/depthQuote.ts";
import type { ChainSnapshotRow } from "../engine/opportunityEngine.ts";
import { quoteManager } from "./streamingQuoteManager.ts";
import { upstoxStreamClient } from "./upstoxStreamClient.ts";
import { marketStatus } from "./liveSessionController.ts";
import { notifyOpportunitySignal } from "./notificationService.ts";
import {
  listPaperOpportunities,
  savePaperOpportunity,
  type PaperOpportunity,
} from "./paperOpportunityStore.ts";
import {
  createPaperOpportunity,
} from "./paperOpportunityMonitor.ts";
import {
  validateSpreadIntegrity,
  OPPORTUNITY_ENGINE_VERSION,
  type ContractOpportunity,
  type OptionsOpportunityResult,
} from "../engine/opportunityEngine.ts";
import { COMMODITIES, isCommodityId } from "./instrumentRegistry.ts";
import { resolveIndexLot } from "./indexLotSizes.ts";
import { getRiskConfig } from "./risk/riskConfig.ts";
import { oneLotBlock } from "./oneLotAffordability.ts";
import type { StockOpportunityResult } from "../engine/stockOpportunityEngine.ts";
import { commodityMarketStatus, tradeFreshnessOf } from "../time.ts";
import { pruneRunFiles } from "./runLogRetention.ts";
import { execV1RejectionCode, recordExecV1Scan } from "../lab/scanStatus.ts";
import { maxEntryForNetRr } from "../options/manualExecution.ts";
import { appendSimulatedOrder, executionTelemetryFile, simulateOrder } from "../execution/paperExecutionAdapter.ts";
import type { GuardState } from "../execution/executionGuard.ts";
import { istDay } from "../paperMath.ts";
import { appendIvCycle, atmIvOf, ivHistoryDir } from "../options/ivHistory.ts";

// ── Audit log ─────────────────────────────────────────────────────────────────

export interface LiveCollectionRun {
  id: string;
  timestamp: string;
  marketStatus: string;
  filterVersion?: string;
  executionBlocked?: Record<string, number>;
  sourceStatus: string;
  generatedCount: number;
  acceptedCount: number;
  createdCount: number;
  duplicateCount: number;
  rejectedCount: number;
  niftyCount: number;
  bankNiftyCount: number;
  finniftyCount?: number;
  sensexCount?: number;
  crudeOilCount?: number;
  naturalGasCount?: number;
  goldmCount?: number;
  silvermCount?: number;
  stockCount: number;
  durationMs: number;
  errors: string[];
}

// Resolved on every call (not at import), so tests that set COLLECTION_LOG_DIR never write into the real logs.
const collectionLogDir = () => process.env.COLLECTION_LOG_DIR ?? path.join(process.cwd(), ".data", "collection-logs");

export function saveCollectionRun(run: LiveCollectionRun): void {
  fs.mkdirSync(collectionLogDir(), { recursive: true });
  fs.writeFileSync(
    path.join(/* turbopackIgnore: true */ collectionLogDir(), `run_${run.id}.json`),
    JSON.stringify(run, null, 2),
  );
  // The newest genuinely LIVE run is kept even when it is older than the newest 200 (ops status reads it).
  pruneRunFiles(collectionLogDir(), "run_", 200, (file) => {
    try { return (JSON.parse(fs.readFileSync(file, "utf8")) as LiveCollectionRun).sourceStatus === "LIVE"; }
    catch { return false; }
  });
}

export function listCollectionRuns(): LiveCollectionRun[] {
  try {
    // turbopackIgnore: the collection log directory is a runtime data path (COLLECTION_LOG_DIR or .data), not bundled.
    if (!fs.existsSync(/* turbopackIgnore: true */ collectionLogDir())) return [];
    return fs.readdirSync(/* turbopackIgnore: true */ collectionLogDir())
      .filter((f) => f.endsWith(".json"))
      .map((f) => {
        try { return JSON.parse(fs.readFileSync(path.join(/* turbopackIgnore: true */ collectionLogDir(), f), "utf8")) as LiveCollectionRun; }
        catch { return null; }
      })
      .filter((r): r is LiveCollectionRun => r !== null)
      .sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  } catch { return []; }
}

// ── Deduplication identity ────────────────────────────────────────────────────
// A paper opportunity is a duplicate if an OPEN opportunity exists with the
// same identity. Once terminal, a new paper trade with the same identity may
// be created only if the entry/stop/targets genuinely changed (new setup).
//
// Identity key: underlying + instrumentKey + direction + strategyType + entry + stop + target1 + strategyVersion

function identityKey(
  underlying: string,
  instrumentKey: string | null,
  direction: string,
  strategyType: string,
  entry: number,
  stop: number,
  target1: number,
  strategyVersion: string,
  legs?: PaperOpportunity["legs"],
): string {
  const legSig = legs && legs.length > 1
    ? legs.map((l) => `${l.side}:${l.strike}${l.type}:${l.instrumentKey ?? ""}`).join(",")
    : "";
  return [underlying, instrumentKey ?? "stock", direction, strategyType, entry, stop, target1, strategyVersion, legSig].join("|");
}

function buildIdentityKey(opp: PaperOpportunity): string {
  return identityKey(
    opp.underlying, opp.instrumentKey, opp.direction,
    opp.strategyType, opp.entry, opp.stop, opp.target1, opp.strategyVersion,
    opp.legs,
  );
}

// ── Source validation ─────────────────────────────────────────────────────────

const COMMODITY_LABELS = new Set(["CRUDEOIL", "NATURALGAS", "GOLDM", "SILVERM"]);
const INDEX_LABELS = new Set(["NIFTY", "BANKNIFTY", "FINNIFTY", "SENSEX", "MIDCPNIFTY", "BANKEX"]);
const OPENABLE_LABELS = new Set(["NIFTY", "BANKNIFTY", "FINNIFTY", "SENSEX", "CRUDEOIL", "NATURALGAS", "GOLDM", "SILVERM"]);

// Hard feeds (market, optionChain, technical) must be strictly LIVE for every underlying. News and breadth are soft:
// UNAVAILABLE is tolerated (no relevant article, or no constituent breadth), matching opportunityEngine's dq policy.
export function hasRequiredLiveQuality(dq: Record<string, string>): boolean {
  const entries = Object.entries(dq ?? {});
  if (entries.length === 0) return false;
  for (const [k, v] of entries) {
    if ((k === "breadth" || k === "news") && v === "UNAVAILABLE") continue;
    if (v !== "LIVE") return false;
  }
  return true;
}

// Provider lot first, then commodity table, then the shared index table. Unknown non-index labels keep the legacy 65.
export function lotSizeForLabel(label: string, rLotSize?: number | null): number {
  const id = label.trim().toLowerCase();
  if (!(typeof rLotSize === "number" && Number.isFinite(rLotSize) && rLotSize > 0) && isCommodityId(id)) return COMMODITIES[id].lotSize;
  return resolveIndexLot(rLotSize, label) ?? 65;
}

function isMultiLegCandidate(c: ContractOpportunity): boolean {
  return (
    c.strategyType === "BEAR_PUT_SPREAD" ||
    c.strategyType === "BULL_CALL_SPREAD" ||
    Boolean(c.isMultiLeg) ||
    ((c.legs?.length ?? 0) > 1)
  );
}

// Why a contract's price is not verified for entry, or null when it is. A contract with no print is accepted only when its
// own book vouched for it; a print outside the freshness window is refused, and its age goes in the message.
export function contractFreshnessRefusal(c: ContractOpportunity, now: Date, mktStat: string): { code: string; detail: string } | null {
  if (!c.lastTradeTime) {
    return c.depthVouched === true ? null : { code: "STALE_CONTRACT_NO_PRINT", detail: "no exchange print and no vouching book" };
  }
  if (tradeFreshnessOf(c.lastTradeTime, now, 1, mktStat as never).freshness === "LIVE") return null;
  const ageMin = Math.round((now.getTime() - Date.parse(c.lastTradeTime)) / 60_000);
  return { code: "STALE_CONTRACT_OLD_PRINT", detail: `last print ${ageMin} min old` };
}

// True once the exec-v1 scan window has ended for the day (IST at or after its scanEnd). From then on no candidate can
// open, so the candidate loop skips them instead of recording one OUTSIDE_SCAN_WINDOW error per candidate per cycle.
export function entryWindowShutForDay(now: Date, filterVersion: string = ACTIVE_FILTER_VERSION): boolean {
  const w = laneEntryWindow({ lane: "exec-v1", expiry: null, now, filterVersion });
  if (w?.reason !== "OUTSIDE_SCAN_WINDOW") return false;
  const [h, m] = w.istTime.split(":").map(Number);
  return h * 60 + m >= LANE_V12_WINDOWS["exec-v1"].scanEnd;
}

// One line for the bot log per scan: total refusals/errors, distinct messages, and the five most frequent.
export function summarizeCollectErrors(errors: string[]): string | null {
  if (!errors.length) return null;
  const counts = new Map<string, number>();
  for (const e of errors) counts.set(e, (counts.get(e) ?? 0) + 1);
  const top = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([m, n]) => `${n}x ${m.slice(0, 120)}`);
  return `${errors.length} total, ${counts.size} distinct | ${top.join(" | ")}`;
}

// Candidate-time depth stamp from the live book the paper engine's gate reads (the same quoteManager). Subscribes the
// legs first, so a key first seen this scan has no book yet and stamps null until a later scan sees it.
export function candidateDepthStamp(keys: Array<string | null | undefined>, now: Date): EntryDepthStamp {
  if (!keys.length || keys.some((k) => !k)) return { entryQuoteAgeMs: null, entrySpreadPct: null };
  const ids = keys as string[];
  upstoxStreamClient.subscribeInstruments(ids, now);
  return worstLegDepth(ids.map((k) => quoteManager.getQuote(k)), now.getTime());
}

// Pre-warm: every scan subscribes ATM±7 (CE and PE, nearest expiry) for each underlying, so the books for near-the-money
// candidates are already streaming when they are stamped. Stamping never waits for a book: present means stamp, absent
// means NULL. A strike that moves into range mid-window is out-of-band: NULL on first sight, stamped on the next cycle
// (about 60 s), which is the fail-closed rule working as designed. If the first-sight NULL rate stays above 20% after
// pre-warm, widen this to ±10 (DEPTH_STAMP_NULL_RATE logs the rate every scan).
export const PREWARM_STRIKES_EACH_SIDE = 7;
export function preWarmKeys(rows: ChainSnapshotRow[], atm: number): string[] {
  const strikes = [...new Set(rows.map((r) => r.strike))].sort((a, b) => Math.abs(a - atm) - Math.abs(b - atm));
  const near = new Set(strikes.slice(0, 2 * PREWARM_STRIKES_EACH_SIDE + 1));
  return rows.filter((r) => near.has(r.strike) && r.instrumentKey).map((r) => r.instrumentKey as string);
}

// ── Option opportunity → PaperOpportunity ────────────────────────────────────

function optionToPaper(
  c: ContractOpportunity,
  underlying: string,
  spot: number,
  regime: string,
  lotSize: number | null,
): PaperOpportunity {
  const multiLeg = isMultiLegCandidate(c);
  if (multiLeg) {
    if (COMMODITY_LABELS.has(underlying.toUpperCase())) {
      throw new Error(`Multi-leg strategy ${c.strategyType ?? "spread"} is not supported for commodity paper trading`);
    }
    const check = validateSpreadIntegrity(c);
    if (!check.isValid || !c.legs || c.legs.length < 2 || typeof c.netDebit !== "number" || !(c.netDebit > 0)) {
      throw new Error(`Invalid multi-leg strategy ${c.strategyType ?? "spread"}: ${check.error ?? "incomplete legs or net debit"}`);
    }
  }
  const direction = c.optionType === "CE" ? "BULLISH" : "BEARISH";
  const mappedLegs = multiLeg && c.legs
    ? c.legs.map((l) => ({
        side: l.side,
        type: l.type,
        strike: l.strike,
        expiry: l.expiry ?? c.expiry ?? null,
        instrumentKey: l.instrumentKey ?? null,
        entryLtp: l.ltp,
        executablePrice: l.executablePrice,
      }))
    : undefined;

  return createPaperOpportunity({
    instrumentType: "OPTION",
    underlying,
    symbol: null,
    instrumentKey: c.instrumentKey,
    optionType: c.optionType,
    strike: c.strike,
    expiry: c.expiry,
    strategyType: c.strategyType,
    direction,
    entry: multiLeg ? c.netDebit! : c.entry,
    stop: c.stop,
    target1: c.target1,
    target2: c.target2,
    spotAtEntry: spot,
    iv: c.iv,
    delta: c.delta,
    oi: c.oi,
    volume: c.volume,
    spread: c.spreadPct,
    filterVersion: ACTIVE_FILTER_VERSION,
    lotSize,
    score: c.opportunityScore,
    confidence: c.confidence,
    grade: c.grade,
    signalAgreement: c.signalAgreement,
    regime,
    eventRisk: null,
    reasons: c.reasons,
    reasonCodes: [],
    strategyVersion: OPPORTUNITY_ENGINE_VERSION,
    source: "LIVE",
    provenance: "LIVE_COLLECTOR",
    ...(multiLeg ? { isMultiLeg: true, netDebit: c.netDebit, legs: mappedLegs } : {}),
  });
}


// ── Collection result ─────────────────────────────────────────────────────────

export interface CollectionResult {
  market: string;
  source: string;
  generated: number;
  accepted: number;
  created: number;
  duplicates: number;
  rejected: number;
  niftyCount: number;
  bankNiftyCount: number;
  finniftyCount?: number;
  sensexCount?: number;
  crudeOilCount?: number;
  naturalGasCount?: number;
  goldmCount?: number;
  silvermCount?: number;
  stockCount: number;
  errors: string[];
  reason?: string;
  // 1 when the cycle short-circuited because the Upstox credential does not verify, so no chain or quote call
  // was made. Counted in the session audit log instead of 100+ repeated API errors.
  skippedUnverified?: number;
  // Contracts Upstox returned with NO lastTradeTime that were accepted anyway because their own two-sided book
  // vouched for the quote (see depthVouchedFresh). Before 2026-12-14 these were rejected and silently silenced
  // valid setups; they are still counted so the substitution stays visible in the session audit log.
  depthVouchedQuotes?: number;
  createdOpenableOpportunityIds?: string[];
  filterVersion?: string;
  executionBlocked?: Record<string, number>;
}

export const ENTRY_CUTOFF_IST_MIN = 14 * 60 + 30;

export type OptionSourceLabel =
  | "NIFTY"
  | "BANKNIFTY"
  | "FINNIFTY"
  | "SENSEX"
  | "CRUDEOIL"
  | "NATURALGAS"
  | "GOLDM"
  | "SILVERM";

function collectOptionCandidates(r: OptionsOpportunityResult): ContractOpportunity[] {
  const seen = new Set<string>();
  const out: ContractOpportunity[] = [];
  const push = (c: ContractOpportunity | null | undefined) => {
    if (!c) return;
    const key = `${c.strategyType}|${c.strike}|${c.optionType}|${c.expiry ?? ""}|${c.instrumentKey ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(c);
  };
  for (const c of r.topOpportunities ?? []) push(c);
  // Ensure single-leg eligible contracts from the triad are never displaced if top3 ranked a spread first.
  if (r.contractTriad) {
    push(r.contractTriad.atm);
    push(r.contractTriad.itm1);
    push(r.contractTriad.otm1);
  }
  return out;
}

// ── Main collector ────────────────────────────────────────────────────────────

export async function runLiveOpportunityCollection(
  fetchNifty: () => Promise<OptionsOpportunityResult>,
  fetchBankNifty: () => Promise<OptionsOpportunityResult>,
  _fetchStocks: () => Promise<StockOpportunityResult>, // kept for callers: Exec-V1 no longer records stocks (see Stocks below)
  now = new Date(),
  options?: {
    forceMarketOpen?: boolean;
    extraIndexFetchers?: Array<{ label: "FINNIFTY" | "SENSEX"; fetch: () => Promise<OptionsOpportunityResult> }>;
    commodityFetchers?: Array<{ label: "CRUDEOIL" | "NATURALGAS" | "GOLDM" | "SILVERM"; fetch: () => Promise<OptionsOpportunityResult> }>;
  },
): Promise<CollectionResult> {
  const isForced = options?.forceMarketOpen || process.env.FORCE_MARKET_OPEN === "true";
  const equityStatus = isForced ? "OPEN" : marketStatus(now);
  const commodityStatus = isForced ? "OPEN" : commodityMarketStatus(now);
  const equityOpen = equityStatus === "OPEN";
  const commodityOpen = commodityStatus === "OPEN";
  const mStatus = equityOpen || commodityOpen ? "OPEN" : equityStatus;
  if (!equityOpen && !commodityOpen) {
    return {
      market: mStatus,
      source: "NONE",
      generated: 0,
      accepted: 0,
      created: 0,
      duplicates: 0,
      rejected: 0,
      niftyCount: 0,
      bankNiftyCount: 0,
      finniftyCount: 0,
      sensexCount: 0,
      crudeOilCount: 0,
      naturalGasCount: 0,
      goldmCount: 0,
      silvermCount: 0,
      stockCount: 0,
      errors: [],
      reason: "MARKET_CLOSED",
    };
  }
  // Phase 2 evaluation rule (docs/intraday-evaluation-rules.md): no new equity entries at or after 14:30 IST.
  const istMin = Math.floor(((now.getTime() + 5.5 * 3600e3) % 86_400_000) / 60_000);
  if (!isForced && equityOpen && !commodityOpen && istMin >= ENTRY_CUTOFF_IST_MIN) {
    return {
      market: mStatus,
      source: "NONE",
      generated: 0,
      accepted: 0,
      created: 0,
      duplicates: 0,
      rejected: 0,
      niftyCount: 0,
      bankNiftyCount: 0,
      finniftyCount: 0,
      sensexCount: 0,
      crudeOilCount: 0,
      naturalGasCount: 0,
      goldmCount: 0,
      silvermCount: 0,
      stockCount: 0,
      errors: [],
      reason: "ENTRY_CUTOFF",
    };
  }
  const equityEntryOpen = equityOpen && (isForced || istMin < ENTRY_CUTOFF_IST_MIN);

  // Auth gate, checked ONCE per cycle before any Upstox call. A credential that does not verify makes every
  // option-chain and quote call fail, so the cycle short-circuits and the audit log records one skip instead of
  // a hundred identical API errors. verifyCurrentCredentialCached reuses a good result for 10 minutes and a
  // failure for 1 minute, so this adds at most one read-only quote per cycle.
  try {
    const { verifyCurrentCredentialCached, shouldSkipUnverified, evidenceAuthStatus } = await import("./upstoxAuth.ts");
    const verified = await verifyCurrentCredentialCached(now);
    if (shouldSkipUnverified(verified.status)) {
      const skipped: CollectionResult = {
        market: mStatus, source: "AUTH_UNAVAILABLE", generated: 0, accepted: 0, created: 0, duplicates: 0,
        rejected: 0, niftyCount: 0, bankNiftyCount: 0, finniftyCount: 0, sensexCount: 0, crudeOilCount: 0,
        naturalGasCount: 0, goldmCount: 0, silvermCount: 0, stockCount: 0, errors: [],
        reason: "AUTH_UNVERIFIED", skippedUnverified: 1, filterVersion: COLLECTOR_FILTER_VERSION,
      };
      logEvent("warn", "COLLECTOR_SKIPPED_UNVERIFIED", { authStatus: verified.status, filterVersion: ACTIVE_FILTER_VERSION });
      const { recordCollectionCycle } = await import("./sessionEvidenceStore.ts");
      recordCollectionCycle(skipped, evidenceAuthStatus(verified.status), now);
      return skipped;
    }
  } catch (e) {
    // The gate is an optimisation, not a safety control: a failure here lets the cycle proceed and the existing
    // per-source AUTH_EXPIRED / AUTH_UNAVAILABLE handling decide, exactly as before this gate existed.
    logEvent("warn", "COLLECTOR_AUTH_GATE_FAILED", { message: (e as Error).message });
  }

  const existing = listPaperOpportunities();
  // Entry guard state for the simulated execution log, read once per cycle. If the paper book cannot be read, capital is 0,
  // which the guard treats as "no capital known" and blocks: fail closed.
  const executionGuard = await loadExecutionGuard(now);
  const openOpps = existing.filter((o) => o.status === "OPEN");
  const openKeys = new Set(openOpps.map(buildIdentityKey));
  const existingKeys = new Set(existing.map(buildIdentityKey));

  const result: CollectionResult = {
    filterVersion: COLLECTOR_FILTER_VERSION,
    executionBlocked: {},
    market: mStatus,
    source: "UNAVAILABLE", // Never initialize as LIVE before verifying actual data source
    generated: 0,
    accepted: 0,
    created: 0,
    duplicates: 0,
    rejected: 0,
    niftyCount: 0,
    bankNiftyCount: 0,
    finniftyCount: 0,
    sensexCount: 0,
    crudeOilCount: 0,
    naturalGasCount: 0,
    goldmCount: 0,
    silvermCount: 0,
    stockCount: 0,
    errors: [],
    createdOpenableOpportunityIds: [],
  };

  let hasLive = false;
  let hasMock = false;
  let hasAuthExpired = false;
  let hasAuthUnavailable = false;
  // Exec-V1 scan diagnostics (scanStatus.ts): each candidate ends as passed or in exactly one rejection code.
  const scan = { evaluated: 0, passed: 0, reasons: {} as Record<string, number> };
  let windowLogged = false;
  // 1-lot affordability uses the configured account. Opt-in: ONE_LOT_CAPITAL_GATE=on blocks candidates whose 1 lot
  // costs more than the account or whose 1-lot stop-loss is above the per-trade cap. Off by default.
  const risk = getRiskConfig();
  const oneLotGateOn = process.env.ONE_LOT_CAPITAL_GATE === "on"; // the window log is written once per scan; per-candidate counts stay in the rejection tally
  let stampTotal = 0; // candidates that reached the depth stamp this scan
  let stampNull = 0; // ...and stamped NULL (no usable book on first sight, or a missing leg)
  const rejectCandidate = (code: string, message: string) => {
    result.rejected++;
    scan.reasons[code] = (scan.reasons[code] ?? 0) + 1;
    result.errors.push(message);
  };

  // ── Options (sequential to keep RSS < 300 MB on Render 512 MB / 0.1 vCPU) ─
  const optionSources: Array<{ label: OptionSourceLabel; fetch: () => Promise<OptionsOpportunityResult> }> = [];
  if (equityEntryOpen) {
    optionSources.push({ label: "NIFTY", fetch: fetchNifty }, { label: "BANKNIFTY", fetch: fetchBankNifty });
    optionSources.push(...(options?.extraIndexFetchers ?? []));
  }
  if (commodityOpen) {
    optionSources.push(...(options?.commodityFetchers ?? []));
  }

  for (const { fetch: fetchFn, label } of optionSources) {
    const isCommodity = COMMODITY_LABELS.has(label);
    try {
      const r = await fetchFn();
      if (r.chainSnapshot?.length) upstoxStreamClient.subscribeInstruments(preWarmKeys(r.chainSnapshot, r.atmStrike), now);
      const candidates = collectOptionCandidates(r);
      result.generated += (r.topOpportunities?.length ?? 0) + (r.rejectedContracts?.length ?? 0);
      result.rejected += r.rejectedContracts?.length ?? 0;
      for (const rc of r.rejectedContracts ?? []) {
        scan.evaluated++;
        const code = execV1RejectionCode(rc.reason);
        scan.reasons[code] = (scan.reasons[code] ?? 0) + 1;
      }

      const dqValues = Object.values(r.dataQuality ?? {});
      if (dqValues.some((v) => v === "MOCK")) hasMock = true;
      if (dqValues.some((v) => v === "AUTH_EXPIRED")) hasAuthExpired = true;
      if (dqValues.some((v) => v === "AUTH_UNAVAILABLE")) hasAuthUnavailable = true;

      // Source quality check
      if (!hasRequiredLiveQuality(r.dataQuality ?? {})) {
        result.rejected += r.topOpportunities?.length ?? 0;
        result.errors.push(`${label}: non-LIVE data quality`);
        scan.evaluated += candidates.length;
        scan.reasons.NON_LIVE_DATA = (scan.reasons.NON_LIVE_DATA ?? 0) + candidates.length;
        continue;
      }
      hasLive = true;
      persistIvCycle(label, r, now);

      if (entryWindowShutForDay(now)) {
        // Counted in the scan diagnostics, never written to errors: the window closing is expected, not a failure.
        scan.evaluated += candidates.length;
        scan.reasons.OUTSIDE_SCAN_WINDOW = (scan.reasons.OUTSIDE_SCAN_WINDOW ?? 0) + candidates.length;
        result.rejected += candidates.length;
        continue;
      }
      for (const c of candidates) {
        const multiLeg = isMultiLegCandidate(c);
        if (multiLeg && isCommodity) {
          // Commodity path only models single-leg options; skip spreads quietly without stalling collection.
          continue;
        }
        scan.evaluated++;
        if (multiLeg && !INDEX_LABELS.has(label)) {
          rejectCandidate("MULTI_LEG_NOT_ALLOWED", `${label} ${c.strike}${c.optionType}: Multi-leg strategy ${c.strategyType ?? "spread"} rejected`);
          continue;
        }
        if (multiLeg) {
          const check = validateSpreadIntegrity(c);
          if (!check.isValid) {
            rejectCandidate("SPREAD_INVALID", `${label} ${c.strike}${c.optionType}: Multi-leg strategy ${c.strategyType ?? "spread"} invalid (${check.error})`);
            continue;
          }
          // Check short-leg wide spread too when present
          const wideLeg = c.legs?.find((l) => l.spreadPct != null && l.spreadPct > 5.0);
          if (wideLeg) {
            rejectCandidate("SPREAD_WIDE", `${label} ${c.strike}${c.optionType}: spread leg ${wideLeg.strike}${wideLeg.type} spread ${wideLeg.spreadPct!.toFixed(1)}% exceeds 5.0% actionable limit`);
            continue;
          }
        }
        if (c.grade === "REJECT" || c.grade === "C") {
          rejectCandidate(`GRADE_${c.grade}`, `${label} ${c.strike}${c.optionType}: ${c.grade} grade (${c.grade === "C" ? "watch-only" : "unverified or poor quality"})`);
          continue;
        }
        if (c.spreadPct !== null && c.spreadPct > 5.0) {
          rejectCandidate("SPREAD_WIDE", `${label} ${c.strike}${c.optionType}: spread ${c.spreadPct.toFixed(1)}% exceeds 5.0% actionable limit`);
          continue;
        }
        if (c.spreadPct === null) {
          rejectCandidate("NO_QUOTE", `${label} ${c.strike}${c.optionType}: missing bid/ask quote`);
          continue;
        }
        const entryWindow = laneEntryWindow({ lane: "exec-v1", expiry: c.expiry, now, filterVersion: ACTIVE_FILTER_VERSION });
        if (entryWindow) {
          if (!windowLogged) {
            windowLogged = true;
            logEvent("warn", "ENTRY_WINDOW_REJECTED", { lane: "exec-v1", istTime: entryWindow.istTime, rejectReason: entryWindow.reason, filterVersion: ACTIVE_FILTER_VERSION });
          }
          rejectCandidate(entryWindow.reason, `${label} ${c.strike}${c.optionType}: ${entryWindow.message}`);
          continue;
        }
        const exec = executionBlockFor({
          label, isCommodity, bid: c.bid, ask: c.ask, oi: c.oi, volume: c.volume, expiry: c.expiry, now,
        });
        if (exec) {
          result.executionBlocked![exec.code] = (result.executionBlocked![exec.code] ?? 0) + 1;
          rejectCandidate(exec.code, `${label} ${c.strike}${c.optionType}: ${exec.message}`);
          continue;
        }
        if (oneLotGateOn) {
          const afford = oneLotBlock({ entry: c.entry, stop: c.stop, lotSize: lotSizeForLabel(label, r.lotSize), accountCapital: risk.accountCapital, riskPerTradePercent: risk.riskPerTradePercent });
          if (afford) {
            rejectCandidate(afford.code, `${label} ${c.strike}${c.optionType}: ${afford.detail}`);
            continue;
          }
        }
        if (c.delta === null || !Number.isFinite(c.delta) || Math.abs(c.delta) < 0.10 || Math.abs(c.delta) > 0.80) {
          rejectCandidate("DELTA_OUT_OF_RANGE", `${label} ${c.strike}${c.optionType}: delta ${c.delta} invalid or outside [0.10, 0.80]`);
          continue;
        }
        if (c.lastTradeTime !== undefined) {
          const mktStat = isCommodity ? commodityMarketStatus(now) : marketStatus(now);
          // No print, but the contract's own two-sided book vouched for the quote (positive LTP, spread within
          // 2.5% of mid, fetch under 30s): accepted and counted, instead of failing closed and silencing a valid
          // setup. Counting it keeps the substitution visible in the session audit log.
          const refusal = contractFreshnessRefusal(c, now, mktStat);
          if (refusal) {
            rejectCandidate(refusal.code, `${label} ${c.strike}${c.optionType}: unverified contract quote freshness (${refusal.detail})`);
            continue;
          }
          if (!c.lastTradeTime) result.depthVouchedQuotes = (result.depthVouchedQuotes ?? 0) + 1;
        }
        result.accepted++;
        let paper: PaperOpportunity;
        try { paper = optionToPaper(c, label, r.spot, r.marketRegime, r.lotSize ?? null); }
        catch (e) { rejectCandidate("BUILD_FAILED", `${label} ${c.strike}${c.optionType}: ${(e as Error).message}`); continue; }
        scan.passed++;
        const stamp = candidateDepthStamp(paper.legs ? paper.legs.map((l) => l.instrumentKey) : [paper.instrumentKey], now);
        Object.assign(paper, stamp);
        stampTotal++;
        if (stamp.entryQuoteAgeMs === null) stampNull++;
        const key = buildIdentityKey(paper);

        if (openKeys.has(key)) {
          result.duplicates++;
          continue;
        }
        // Also skip if this exact setup was already created (even if terminal) — prevent same-session re-entry
        if (existingKeys.has(key)) {
          result.duplicates++;
          continue;
        }

        recordSimulatedSignal(label, c, lotSizeForLabel(label, r.lotSize), executionGuard, now);
        savePaperOpportunity(paper);
        openKeys.add(key);
        existingKeys.add(key);
        result.created++;
        if (OPENABLE_LABELS.has(label)) result.createdOpenableOpportunityIds!.push(paper.id);
        if (label === "NIFTY") result.niftyCount++;
        else if (label === "BANKNIFTY") result.bankNiftyCount++;
        else if (label === "FINNIFTY") result.finniftyCount = (result.finniftyCount ?? 0) + 1;
        else if (label === "SENSEX") result.sensexCount = (result.sensexCount ?? 0) + 1;
        else if (label === "CRUDEOIL") result.crudeOilCount = (result.crudeOilCount ?? 0) + 1;
        else if (label === "NATURALGAS") result.naturalGasCount = (result.naturalGasCount ?? 0) + 1;
        else if (label === "GOLDM") result.goldmCount = (result.goldmCount ?? 0) + 1;
        else if (label === "SILVERM") result.silvermCount = (result.silvermCount ?? 0) + 1;

        // Broadcast real-time signal to Telegram / Discord (non-blocking)
        void notifyOpportunitySignal(paper, {
          underlying: label,
          lotSize: lotSizeForLabel(label, r.lotSize),
          signalAt: c.lastTradeTime ?? null,
          liveLtp: c.ltp ?? null,
          execV1Block: c.execV1Block,
          verifiedChain: true, // this chain came through evaluateVerifiedOptions (see the collector's inputs)
        });
      }
    } catch (e) {
      result.errors.push(`${label}: ${(e as Error).message}`);
    }
    // Yield to event loop between instruments so 0.1 vCPU stays responsive and GC reclaims chains.
    await new Promise((res) => setImmediate(res));
  }

  // ── Stocks ───────────────────────────────────────────────────────────────
  // Exec-V1 is verified options only (2026-12-10): the stock scanner no longer records cash-equity opportunities here.
  // Equities are paper-traded only by their own lanes (Lab Stocks Intraday, Swing-V1 research), each with its own profile.

  // Provenance resolution: never default to LIVE unless verified
  if (hasAuthExpired) {
    result.source = "AUTH_EXPIRED";
  } else if (hasAuthUnavailable) {
    result.source = "AUTH_UNAVAILABLE";
  } else if (hasMock) {
    result.source = "MOCK";
  } else if (hasLive) {
    result.source = "LIVE";
  } else {
    result.source = "UNAVAILABLE";
  }

  recordExecV1Scan(istDay(now), now, scan);

  // Record session evidence
  try {
    const { tokenStatus, evidenceAuthStatus } = await import("./upstoxAuth.ts");
    const { recordCollectionCycle } = await import("./sessionEvidenceStore.ts");
    const st = await tokenStatus();
    const authStatus = evidenceAuthStatus(st.status);
    recordCollectionCycle(result, authStatus, now);
  } catch {
    try {
      const { recordCollectionCycle } = await import("./sessionEvidenceStore.ts");
      recordCollectionCycle(result, "UNKNOWN", now);
    } catch (fallbackErr: unknown) {
      const msg = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
      result.errors.push(`Session evidence persistence failed: ${msg}`);
    }
  }

  if (stampTotal) {
    const rate = stampNull / stampTotal;
    logEvent(rate > 0.2 ? "warn" : "info", "DEPTH_STAMP_NULL_RATE", { stamped: stampTotal, nullStamps: stampNull, rate: Math.round(rate * 1000) / 1000, widenPrewarmCandidate: rate > 0.2 });
  }
  return result;
}

// IV history for the rolling IVP. Only a verified LIVE chain reaches here (the caller checks data quality first). Best-effort:
// a write fault is swallowed so it can never block a scan.
function persistIvCycle(label: string, r: OptionsOpportunityResult, now: Date): void {
  try {
    if (!r.chainSnapshot?.length) return;
    appendIvCycle(ivHistoryDir(), {
      at: r.timestamp, index: label, day: istDay(now), spot: r.spot, atmStrike: r.atmStrike,
      atmIv: atmIvOf(r.chainSnapshot, r.atmStrike), rows: r.chainSnapshot,
    });
  } catch {
    // best-effort
  }
}

// Entry guard state from the paper book. Fail closed: an unreadable book reports capital 0, so the guard blocks.
async function loadExecutionGuard(now: Date): Promise<GuardState> {
  const empty: GuardState = { realizedR: 0, unrealizedR: 0, realizedRs: 0, unrealizedRs: 0, openPositions: 0, openRiskRs: 0, capitalRs: 0 };
  try {
    const { getPaperTradingEngine } = await import("./paperStore.ts");
    const { guardStateFrom } = await import("../execution/guardState.ts");
    return guardStateFrom(getPaperTradingEngine().getTrades(), now);
  } catch {
    return empty;
  }
}

// One simulated order per new actionable signal, logged to .data/execution-telemetry.jsonl. Simulation only: the paper
// ledger and its evidence are unchanged. The guard's open-position and risk counts grow with each simulated fill this cycle.
function recordSimulatedSignal(label: string, c: ContractOpportunity, lot: number, guard: GuardState, now: Date): void {
  try {
    const maxEntry = maxEntryForNetRr({
      target1: c.target1, stop: c.stop, lotSize: lot, costs: c.estimatedValues?.transactionCosts.totalCosts ?? Number.NaN,
    });
    const order = simulateOrder({
      at: now, underlying: label, instrumentKey: c.instrumentKey ?? null, lot,
      quote: { bid: c.bid ?? null, ask: c.ask ?? null }, depthAsk: c.depth?.sell ?? null,
      maxEntry, guard, modeRaw: process.env.EXECUTION_MODE,
    });
    appendSimulatedOrder(executionTelemetryFile(), order);
    if (order.decision === "SIMULATED") {
      guard.openPositions++;
      guard.openRiskRs += c.estimatedValues?.netRiskPerLot ?? 0;
    }
  } catch {
    // best-effort: a telemetry fault never blocks a signal
  }
}
