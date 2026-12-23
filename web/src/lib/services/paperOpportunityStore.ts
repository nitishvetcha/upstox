// Phase 23 — Paper opportunity lifecycle store.
// Separate from Phase 22 opportunityTrackingStore (that remains for backward compat).
// Stores at .data/paper-opportunities/popp_<id>.json
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import type { OpportunityGrade } from "../engine/opportunityEngine.ts";
import {
  saveOpportunityToSqlite,
  getOpportunityFromSqlite,
  listOpportunitiesFromSqlite,
  syncFlatFilesToSqlite,
} from "./sqliteLedger.ts";
import { TERMINAL_STATES } from "./paperStatus.ts";
import { classifyPopulation, inWindow, istDayWindow } from "./readinessPopulation.ts";
import { EXEC_V1_EFFECTIVE_FROM } from "./executionFilters.ts";
import type { PaperTrade } from "../paperTypes.ts";
import { profileOf, type LabOpportunityMeta, type StrategyProfile } from "../lab/profiles.ts";
import { istToday } from "../time.ts";

export { TERMINAL_STATES };

function getDir() {
  return (
    process.env.PAPER_OPPORTUNITY_DIR ??
    path.join(process.cwd(), ".data", "paper-opportunities")
  );
}

// ── Source data quality ───────────────────────────────────────────────────────

export type DataSourceState = "LIVE" | "MOCK" | "STALE" | "EOD" | "UNAVAILABLE";

// ── State machine ─────────────────────────────────────────────────────────────

export type PaperStatus =
  | "OPEN"
  | "TARGET1_HIT"
  | "TARGET2_HIT"
  | "STOP_HIT"
  | "EXPIRED"
  | "INVALIDATED"
  // Intraday stock closed after the session at the last exchange-verified LIVE price (simulated, not a fill).
  | "EOD_EXIT"
  // Options theta exit: closed 45 minutes after entry at the monitored price. Priced, but not an end-of-day exit.
  | "TIME_EXIT_45M"
  // Lab profiles: closed at 25 minutes (lab-candle-5m) or 45 minutes (lab-scalp-2m) after entry, at the monitored price.
  // TIME_EXIT_8M stays for records written before the 5m pullback change.
  | "TIME_EXIT_25M"
  | "TIME_EXIT_8M"
  | "TIME_EXIT_EXPIRY"
  | "TIME_EXIT_3D"
  // Options runner, Day 2+: the underlying opened adversely past 1 ATR, exited at that open (runner.ts runnerGapExit).
  | "OVERNIGHT_GAP_EXIT"
  // Closed by the operator from the paper-trading screen, at the monitored price.
  | "MANUAL_CLOSE"
  // Session ended but no verified LIVE price was captured that session: closed WITHOUT a price.
  // Never priced from END_OF_DAY quotes; excluded from win/loss and R statistics.
  | "EOD_UNPRICED";

// ── Provenance ────────────────────────────────────────────────────────────────
// All records created before live collection began on 2026-10-15 IST are seed/test fixtures
// (documented in the Phase 30/31 audits). They are preserved untouched but never monitored
// or counted as live evidence. New records carry an explicit `provenance` field.
// Priced exits (simulated fill at the last verified LIVE price): counted by realized R as wins or losses.
export const PRICED_EXIT_STATUSES: readonly PaperStatus[] = ["EOD_EXIT", "TIME_EXIT_45M", "TIME_EXIT_25M", "TIME_EXIT_8M", "TIME_EXIT_EXPIRY", "TIME_EXIT_3D", "OVERNIGHT_GAP_EXIT", "MANUAL_CLOSE"];
export function isPricedExit(status: PaperStatus): boolean {
  return PRICED_EXIT_STATUSES.includes(status);
}

export const LEGACY_FIXTURE_CUTOFF = "2026-10-14T18:30:00.000Z"; // 2026-10-15 00:00 IST

export type Provenance = "LIVE_COLLECTOR" | "FIXTURE" | "MANUAL_UI";

export function isFixture(opp: Pick<PaperOpportunity, "provenance" | "createdAt" | "source">): boolean {
  if (opp.provenance === "FIXTURE" || opp.provenance === "MANUAL_UI") return true;
  if (opp.provenance === "LIVE_COLLECTOR") return false;
  // Legacy records without provenance count as genuine only if live-sourced (e.g. "test_eod_debug" had no source).
  return opp.createdAt < LEGACY_FIXTURE_CUTOFF || opp.source !== "LIVE";
}

// ── Audit event ───────────────────────────────────────────────────────────────

export interface PaperOpportunityEvent {
  id: string;
  opportunityId: string;
  timestamp: string;
  fromStatus: PaperStatus;
  toStatus: PaperStatus;
  price: number | null;          // option/stock price at transition
  underlyingPrice: number | null;
  reason: string;
  source: DataSourceState;
  metadata: Record<string, unknown>;
}

// ── Main model ────────────────────────────────────────────────────────────────

export type InstrumentType = "OPTION" | "STOCK";

export interface PaperOpportunityLeg {
  side: "BUY" | "SELL";
  type: "CE" | "PE";
  strike: number;
  expiry: string | null;
  instrumentKey: string | null;
  entryLtp: number;
  executablePrice: number;
}

export interface PaperOpportunity {
  id: string;
  createdAt: string;
  updatedAt: string;
  source: DataSourceState;        // data quality at creation time

  // Instrument
  instrumentType: InstrumentType;
  underlying: string;
  symbol: string | null;          // stock ticker
  instrumentKey: string | null;
  optionType: "CE" | "PE" | null;
  strike: number | null;
  expiry: string | null;
  strategyType: string;
  direction: "BULLISH" | "BEARISH" | "NEUTRAL";
  isMultiLeg?: boolean;
  netDebit?: number | null;
  legs?: PaperOpportunityLeg[];

  // Trade plan (immutable after creation)
  entry: number;
  stop: number;
  target1: number;
  target2: number;
  riskPerUnit: number;            // entry - stop (long premium / long stock)
  rewardToTarget1: number;        // target1 - entry
  rewardToTarget2: number;        // target2 - entry
  rrTarget1: number;
  rrTarget2: number;

  // Snapshot at entry
  spotAtEntry: number | null;
  iv: number | null;
  delta: number | null;
  oi: number | null;
  volume: number | null;
  spread: number | null;          // bid-ask spread %
  lotSize?: number | null;        // one lot's units as the provider supplied them; null on records made before this field
  // Candidate-time values, written at creation. Mirrored to paper_opportunities columns for recommendation grading only;
  // trade-level readiness reads trades.json (entryQuoteAgeMs / entrySpreadPct / filterVersion on the trade).
  filterVersion?: string | null;  // exec-v1.2 entry windows apply only to exec-v1.2 candidates
  entryQuoteAgeMs?: number | null; // worst leg: now − depth book feed stamp, ms; null when any leg has no usable book
  entrySpreadPct?: number | null;  // worst leg: (ask − bid) / mid, percent; null when any leg has no usable book
  atr: number | null;

  // Scoring (immutable snapshot)
  score: number;
  confidence: number;
  grade: OpportunityGrade;
  signalAgreement: number;
  regime: string;
  eventRisk: string | null;
  reasons: string[];
  reasonCodes: string[];

  strategyVersion: string;
  // Absent means exec-v1 (see lab/profiles.ts).
  strategyProfile?: StrategyProfile;
  // Lab signals only: the timeframe, pattern and recent bars the journal chart draws (see lab/profiles.ts).
  labMeta?: LabOpportunityMeta;

  // Lifecycle
  status: PaperStatus;
  openedAt: string;
  // Set only when an opening attempt produced a paper trade through the full server-side gates.
  openedPaperTradeId?: string | null;
  // Audit of the most recent opening attempt (accepted or rejected). Never an execution price.
  lastOpenAttempt?: { at: string; code: string; reasons: string[] } | null;
  // Set while an open attempt runs; cleared when it ends. Stale claims expire (see claimOpportunityOpening).
  openingClaimedAt?: string | null;
  openingClaimId?: string | null; // unique per claim: only the holder can release it
  closedAt: string | null;

  // Outcome (mutable)
  exitPrice: number | null;
  exitReason: string | null;
  realizedPnl: number | null;
  realizedR: number | null;

  mfe: number | null;             // max favorable excursion (premium / price units)
  mae: number | null;             // max adverse excursion (positive = against us)
  mfeR: number | null;            // mfe / riskPerUnit
  maeR: number | null;            // mae / riskPerUnit

  // Underlying thesis
  underlyingEntry: number | null;
  underlyingExit: number | null;
  underlyingMfe: number | null;
  underlyingMae: number | null;

  durationSeconds: number | null;

  // Real-world risk tracking: Theta decay warning when an option trade is held >45m without reaching 0.5R
  thetaWarning?: string | null;

  // Last exchange-verified LIVE monitoring price (basis for EOD_EXIT). Absent on legacy records.
  lastLivePrice?: number | null;
  lastLivePriceAt?: string | null;

  // Where the record came from. Absent on legacy records (see isFixture).
  provenance?: Provenance;

  // Audit trail
  events: PaperOpportunityEvent[];
}

// ── File helpers ──────────────────────────────────────────────────────────────

function filePath(id: string) {
  return path.join(getDir(), `popp_${id.replace(/[^\w-]/g, "")}.json`);
}

// ── CRUD ──────────────────────────────────────────────────────────────────────

let initialSyncDone = false;

function ensureSqliteSynced(dir: string): void {
  if (initialSyncDone) return;
  initialSyncDone = true;
  try {
    syncFlatFilesToSqlite(dir);
  } catch {
    // ignore
  }
}

export function savePaperOpportunity(opp: PaperOpportunity): void {
  // 1. Save to SQLite ACID ledger (production only; test envs using custom directory stay isolated)
  if (!process.env.PAPER_OPPORTUNITY_DIR) {
    try {
      saveOpportunityToSqlite(opp);
    } catch {
      // non-fatal fallback
    }
  }

  // 2. Dual-write to flat file backup
  const dir = getDir();
  fs.mkdirSync(dir, { recursive: true });
  // Atomic replace: readers (and a crash) see either the old complete record or the new complete record.
  const target = filePath(opp.id);
  const tmp = `${target}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(opp, null, 2));
  fs.renameSync(tmp, target);
}

// Record files that exist but cannot be parsed. listPaperOpportunities() skips them, so without this they
// would silently drop out of every statistic. Surfaced for integrity checks; never deleted or modified.
export function listUnreadablePaperOpportunityFiles(): string[] {
  try {
    // turbopackIgnore: the paper-opportunity directory is a runtime data path (environment override or .data), not bundled.
    const dir = getDir();
    if (!fs.existsSync(/* turbopackIgnore: true */ dir)) return [];
    return fs
      .readdirSync(/* turbopackIgnore: true */ dir)
      .filter((f) => f.startsWith("popp_") && f.endsWith(".json"))
      .filter((f) => {
        try {
          JSON.parse(fs.readFileSync(path.join(/* turbopackIgnore: true */ dir, f), "utf8"));
          return false;
        } catch {
          return true;
        }
      });
  } catch {
    return [];
  }
}

export function getPaperOpportunity(id: string): PaperOpportunity | null {
  // 1. Fast sub-millisecond SQLite indexed lookup (production only)
  if (!process.env.PAPER_OPPORTUNITY_DIR) {
    try {
      const opp = getOpportunityFromSqlite(id);
      if (opp) return opp;
    } catch {
      // fallback
    }
  }

  // 2. Flat file fallback
  try {
    return JSON.parse(fs.readFileSync(filePath(id), "utf8"));
  } catch {
    return null;
  }
}

// The first signal per contract, lane and IST day. The collector records a new row whenever the premium moves, so one idea can
// fill dozens of rows; statistics and the journal count it once. Read-side only: no record is changed or deleted.
export function firstPerContractDay(opps: PaperOpportunity[]): PaperOpportunity[] {
  const first = new Map<string, PaperOpportunity>();
  for (const o of opps) {
    const legs = (o.legs ?? []).map((l) => `${l.side}${l.strike}${l.type}`).join("+");
    const key = [istToday(new Date(o.createdAt)), profileOf(o), o.underlying, o.symbol, o.strike, o.optionType, o.expiry, legs].join("|");
    const seen = first.get(key);
    if (!seen || o.createdAt < seen.createdAt) first.set(key, o);
  }
  return [...first.values()];
}

export function listPaperOpportunities(): PaperOpportunity[] {
  const dir = getDir();

  // 1. Fast SQLite indexed query (production only)
  if (!process.env.PAPER_OPPORTUNITY_DIR) {
    ensureSqliteSynced(dir);
    try {
      const sqliteOpps = listOpportunitiesFromSqlite();
      if (sqliteOpps.length > 0) {
        return sqliteOpps;
      }
    } catch {
      // fallback
    }
  }

  // 2. Flat file fallback
  try {
    if (!fs.existsSync(/* turbopackIgnore: true */ dir)) return [];
    return fs
      .readdirSync(/* turbopackIgnore: true */ dir)
      .filter((f) => f.startsWith("popp_") && f.endsWith(".json"))
      .map((f) => {
        try {
          return JSON.parse(
            fs.readFileSync(path.join(/* turbopackIgnore: true */ dir, f), "utf8"),
          ) as PaperOpportunity;
        } catch {
          return null;
        }
      })
      .filter((r): r is PaperOpportunity => r !== null)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  } catch {
    return [];
  }
}

export function updatePaperOpportunity(
  id: string,
  patch: Partial<PaperOpportunity>,
): PaperOpportunity | null {
  const opp = getPaperOpportunity(id);
  if (!opp) return null;
  const updated: PaperOpportunity = {
    ...opp,
    ...patch,
    id: opp.id,
    createdAt: opp.createdAt,
    // Preserve immutable snapshot fields
    entry: opp.entry,
    stop: opp.stop,
    target1: opp.target1,
    target2: opp.target2,
    riskPerUnit: opp.riskPerUnit,
    score: opp.score,
    reasons: opp.reasons,
    strategyVersion: opp.strategyVersion,
    updatedAt: new Date().toISOString(),
  };
  savePaperOpportunity(updated);
  return updated;
}

// ── Opening claim ─────────────────────────────────────────────────────────────
// Lets one open attempt run at a time per opportunity. The check and the write are one synchronous step (no await
// between them), so two requests in the same server process cannot both take the claim.
// shortcut: claim is kept in the record, not an OS file lock; one server process only. Multiple processes need a file lock.
const OPEN_CLAIM_MS = 120_000; // a crashed attempt cannot block the opportunity for longer than this

// Returns this attempt's claim id, or null when the opportunity is linked or another live claim holds it.
export function claimOpportunityOpening(id: string, now: Date): string | null {
  const opp = getPaperOpportunity(id);
  if (!opp || opp.openedPaperTradeId) return null;
  const since = opp.openingClaimedAt ? Date.parse(opp.openingClaimedAt) : NaN;
  if (Number.isFinite(since) && now.getTime() - since < OPEN_CLAIM_MS) return null;
  const claimId = randomUUID();
  updatePaperOpportunity(id, { openingClaimedAt: now.toISOString(), openingClaimId: claimId });
  return claimId;
}

// Clears the claim only when it is still this attempt's. A request whose claim expired must not clear a newer one.
export function releaseOpportunityOpening(id: string, claimId: string): void {
  const opp = getPaperOpportunity(id);
  if (!opp || opp.openingClaimId !== claimId) return;
  updatePaperOpportunity(id, { openingClaimedAt: null, openingClaimId: null });
}

// ── Instrument-level summary ─────────────────────────────────────────────────

export interface InstrumentSummary {
  instrumentType: InstrumentType;
  underlying: string;
  optionType: "CE" | "PE" | null;
  completedTrades: number;
  sampleSizeLabel: SampleSizeLabel;
  winRate: number | null;
  averageR: number | null;
  expectancyR: number | null;
  profitFactor: number | null;
  byExitReason: Record<string, number>;
}

export function buildInstrumentSummaries(opps: PaperOpportunity[]): InstrumentSummary[] {
  const completed = opps.filter(
    (o) => TERMINAL_STATES.includes(o.status) && o.status !== "EOD_UNPRICED" && !isFixture(o),
  );

  const groups = new Map<string, PaperOpportunity[]>();
  for (const opp of completed) {
    const key = `${opp.instrumentType}|${opp.underlying}|${opp.optionType ?? ""}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(opp);
  }

  return Array.from(groups.entries())
    .map(([key, group]) => {
      const parts = key.split("|");
      const instrumentType = parts[0] as InstrumentType;
      const underlying = parts[1];
      const optionType = parts[2] ? (parts[2] as "CE" | "PE") : null;

      const wins = group.filter((o) => (o.realizedR ?? 0) > 0).length;
      const rs = group.map((o) => o.realizedR).filter((r): r is number => r !== null);
      const avgR = rs.length ? rs.reduce((a, b) => a + b, 0) / rs.length : null;
      const grossProfit = group
        .filter((o) => (o.realizedR ?? 0) > 0)
        .reduce((s, o) => s + o.realizedR!, 0);
      const grossLoss = group
        .filter((o) => (o.realizedR ?? 0) <= 0)
        .reduce((s, o) => s + Math.abs(o.realizedR!), 0);

      const byExitReason: Record<string, number> = {};
      for (const opp of group) {
        const r = opp.exitReason ?? opp.status;
        byExitReason[r] = (byExitReason[r] ?? 0) + 1;
      }

      return {
        instrumentType,
        underlying,
        optionType,
        completedTrades: group.length,
        sampleSizeLabel: sampleSizeLabel(group.length),
        winRate: group.length > 0 ? wins / group.length : null,
        averageR: rs.length > 0 ? avgR : null,
        expectancyR: rs.length > 0 ? avgR : null,
        profitFactor: grossLoss > 0 ? grossProfit / grossLoss : null,
        byExitReason,
      };
    })
    .sort((a, b) => b.completedTrades - a.completedTrades);
}

// ── Analytics helpers ─────────────────────────────────────────────────────────

export type SampleSizeLabel =
  | "INSUFFICIENT_SAMPLE"
  | "EARLY_EVIDENCE"
  | "PRELIMINARY"
  | "MEANINGFUL_SAMPLE";

export function sampleSizeLabel(n: number): SampleSizeLabel {
  if (n < 10) return "INSUFFICIENT_SAMPLE";
  if (n < 30) return "EARLY_EVIDENCE";
  if (n < 100) return "PRELIMINARY";
  return "MEANINGFUL_SAMPLE";
}

export interface DailySummary {
  date: string;
  generated: number;
  accepted: number;
  rejected: number;
  open: number;
  target1Hit: number;
  target2Hit: number;
  stopHit: number;
  expired: number;
  invalidated: number;
  wins: number;
  losses: number;
  completedTrades: number;
  sampleSizeLabel: SampleSizeLabel;
  winRate: number | null;
  averageR: number | null;
  expectancyR: number | null;
  profitFactor: number | null;
  averageMfeR: number | null;
  averageMaeR: number | null;
}

// One IST calendar day. Signal counts group by creation time. Performance is the net, costed R of the same readiness
// population /readiness uses, so the two views agree on what a completed trade is.
export function buildDailySummary(
  opps: PaperOpportunity[],
  date: string,
  trades: PaperTrade[] = [],
): DailySummary {
  const window = istDayWindow(date);
  const dayOpps = window ? opps.filter((o) => inWindow(o.createdAt, window)) : [];
  const open = dayOpps.filter((o) => o.status === "OPEN").length;
  const t1 = dayOpps.filter((o) => o.status === "TARGET1_HIT").length;
  const t2 = dayOpps.filter((o) => o.status === "TARGET2_HIT").length;
  const stop = dayOpps.filter((o) => o.status === "STOP_HIT").length;
  const expired = dayOpps.filter((o) => o.status === "EXPIRED").length;
  const invalidated = dayOpps.filter((o) => o.status === "INVALIDATED").length;

  // Evidence starts at the exec-v1 window, the same cutoff /readiness uses. A day before it carries no evidence.
  const evidenceFrom = window && Date.parse(window.from) > Date.parse(EXEC_V1_EFFECTIVE_FROM) ? window.from : EXEC_V1_EFFECTIVE_FROM;
  const costed = window
    ? classifyPopulation({ opportunities: opps, trades, from: evidenceFrom, to: window.to }).flatMap((record) =>
        record.outcome.kind === "COSTED"
          ? [{ opportunity: record.opportunity, realizedR: record.outcome.realizedR }]
          : [],
      )
    : [];
  const rs = costed.map((c) => c.realizedR);
  const winRs = rs.filter((r) => r > 0);
  const lossRs = rs.filter((r) => r <= 0).map((r) => Math.abs(r));
  const wins = winRs.length;
  const losses = lossRs.length;
  const completed = wins + losses;

  const label = sampleSizeLabel(completed);
  const avgR = completed > 0 ? rs.reduce((a, b) => a + b, 0) / completed : null;
  const grossProfit = winRs.reduce((a, b) => a + b, 0);
  const grossLoss = lossRs.reduce((a, b) => a + b, 0);
  const pf = grossLoss > 0 ? grossProfit / grossLoss : null;

  const mfeRs = costed.map((c) => c.opportunity?.mfeR).filter((v): v is number => typeof v === "number");
  const maeRs = costed.map((c) => c.opportunity?.maeR).filter((v): v is number => typeof v === "number");

  return {
    date,
    generated: dayOpps.length,
    accepted: dayOpps.length,
    rejected: 0,
    open,
    target1Hit: t1,
    target2Hit: t2,
    stopHit: stop,
    expired,
    invalidated,
    wins,
    losses,
    completedTrades: completed,
    sampleSizeLabel: label,
    winRate: completed > 0 ? wins / completed : null,
    averageR: avgR,
    expectancyR: avgR, // E[R] = avgR when uniform bet size
    profitFactor: completed > 0 ? pf : null,
    averageMfeR: mfeRs.length > 0 ? mfeRs.reduce((a, b) => a + b, 0) / mfeRs.length : null,
    averageMaeR: maeRs.length > 0 ? maeRs.reduce((a, b) => a + b, 0) / maeRs.length : null,
  };
}

export interface ScoreBandStat {
  band: string;    // e.g. "50–60"
  low: number;
  high: number;
  total: number;   // completed (non-open) trades in band
  wins: number;
  winRate: number | null;
  avgR: number | null;
  hasSufficientSample: boolean; // requires min 10 closed trades for statistical reliability
}

/** Win-rate and average-R bucketed by opportunity score, across all closed paper trades. */
export function scoreBandAccuracy(opps: PaperOpportunity[]): ScoreBandStat[] {
  const bands = [
    { low: 70, high: 100, band: "70–100" },
    { low: 60, high: 70,  band: "60–70"  },
    { low: 50, high: 60,  band: "50–60"  },
    { low: 40, high: 50,  band: "40–50"  },
  ];
  const closed = opps.filter(
    (o) => TERMINAL_STATES.includes(o.status) && o.status !== "EOD_UNPRICED",
  );
  return bands.map(({ low, high, band }) => {
    const group = closed.filter((o) => o.score >= low && o.score < high);
    const wins = group.filter((o) => (o.realizedR ?? 0) > 0).length;
    const rs = group.map((o) => o.realizedR).filter((r): r is number => r !== null);
    const avgR = rs.length ? rs.reduce((a, b) => a + b, 0) / rs.length : null;
    return {
      band, low, high,
      total: group.length,
      wins,
      winRate: group.length > 0 ? wins / group.length : null,
      avgR,
      hasSufficientSample: group.length >= 10,
    };
  });
}
