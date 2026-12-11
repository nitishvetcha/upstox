// Phase 4+ — Tracked Picks Store & Live Risk Guidance Engine.
// Tracks user-selected option contracts (supports 1, 2, 3, or more concurrent picks),
// computes live P&L, and generates real-time advice:
// - HOLD / WAIT: Trend intact, spot above support, R:R positive.
// - TRAIL_STOP: Near Target 1; shift stop to cost.
// - WARNING: Approaching institutional OI writer resistance wall.
// - CUT: Stop loss breached.
// - SQUARE_OFF: 15:15 IST intraday market cutoff reached.

import * as fs from "node:fs";
import * as path from "node:path";
import { fetchById, mirrorById } from "./durableState.ts";
import { istMinutes, istToday } from "../time.ts";
import { resolveIndexLot } from "./indexLotSizes.ts";

// Session ends per asset. MCX picks run to the evening close; NSE index options close intraday at 15:15.
const MCX_UNDERLYINGS = new Set(["GOLDM", "GOLD", "GOLDMINI", "GOLDPETAL", "SILVERM", "SILVER", "SILVERMIC", "CRUDEOIL", "CRUDEOILM", "NATURALGAS", "NATGASMINI"]);
const NSE_INTRADAY_CUTOFF_MIN = 15 * 60 + 15;
const NSE_CLOSE_MIN = 15 * 60 + 30;
const MCX_CLOSE_MIN = 23 * 60 + 30;

export const isMcxUnderlying = (underlying: string) => MCX_UNDERLYINGS.has(underlying.trim().toUpperCase());
// Lab runner and Swing-V1 picks span sessions: they stay active until expiry, exit or manual archive.
export const isPositionalStrategy = (strategyType?: string) => /runner|swing|positional/i.test(strategyType ?? "");

// Contract multiplier when the alert carries no lot size. MCX values are quote units per contract (GOLDM 100g quoted per 10g).
// Shared index table (services/indexLotSizes.ts). Only a dated revision in the table itself changes these values.
export function defaultLotSize(underlying: string, now: Date = new Date()): number {
  const u = underlying.trim().toUpperCase();
  if (u === "GOLDM") return 10;
  if (u === "SILVERM") return 5;
  if (u === "CRUDEOIL") return 100;
  if (u === "NATURALGAS") return 1250;
  return resolveIndexLot(null, u, now) ?? 65; // NIFTY and any other underlying without a listed multiplier
}

export type RiskAdvice = "HOLD" | "TRAIL_STOP" | "WARNING" | "CUT" | "SQUARE_OFF";

export interface TrackedPick {
  id: string;
  underlying: string;
  strike: number;
  optionType: "CE" | "PE";
  strategyType: string;
  entry: number;
  stop: number;
  target1: number;
  target2: number;
  lotSize: number;
  instrumentKey?: string | null;
  savedByChatId?: string | number;
  holdMode?: HoldMode; // absent on picks saved before the marker existed
  addedAt: string; // ISO
  lastLtp: number | null;
  lastPnl: number | null;
  lastPnlPct: number | null;
  riskAdvice: RiskAdvice;
  adviceReason: string;
  lastAlertedAdvice?: RiskAdvice;
  status: "ACTIVE" | "REMOVED" | "COMPLETED";
}

export type HoldMode = "INTRADAY" | "POSITIONAL";

export interface TrackedPickInput {
  underlying: string;
  strike: number;
  optionType: "CE" | "PE";
  strategyType?: string;
  entry: number;
  stop: number;
  target1: number;
  target2?: number;
  lotSize?: number;
  instrumentKey?: string | null;
  savedByChatId?: string | number;
  holdMode?: HoldMode;
}

const trackedPicksDir = () => process.env.TRACKED_PICKS_DIR ?? path.join(process.cwd(), ".data");
const trackedPicksFile = () => path.join(trackedPicksDir(), "tracked-picks.json");

function loadTrackedPicks(): TrackedPick[] {
  try {
    const file = trackedPicksFile();
    if (!fs.existsSync(file)) return [];
    const raw = fs.readFileSync(file, "utf8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as TrackedPick[]) : [];
  } catch {
    return [];
  }
}

// Local file first (the store is synchronous); the durable mirror follows in the background. An id that disappears
// from the local list is an explicit removal, so the mirror drops it instead of unioning it back.
function saveTrackedPicks(picks: TrackedPick[]): void {
  const dir = trackedPicksDir();
  fs.mkdirSync(dir, { recursive: true });
  const file = trackedPicksFile();
  const before = loadTrackedPicks();
  fs.writeFileSync(file, JSON.stringify(picks, null, 2), "utf8");
  const now = new Set(picks.map((p) => p.id));
  const removed = before.map((p) => p.id).filter((id) => !now.has(id));
  void mirrorById(TRACKED_PICKS_DURABLE, picks, removed).catch(() => false);
}

export const TRACKED_PICKS_DURABLE = "tracked_picks";

// Boot-time restore: merge durable picks into the local file (local wins on a conflict). Silent when the database is off.
export async function hydrateTrackedPicks(): Promise<number> {
  const local = loadTrackedPicks();
  const merged = await fetchById(TRACKED_PICKS_DURABLE, local);
  if (!merged || merged.length === local.length) return 0;
  const dir = trackedPicksDir();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(trackedPicksFile(), JSON.stringify(merged, null, 2), "utf8");
  return merged.length - local.length;
}

/** Generates clean deterministic pick key. */
export function buildPickKey(underlying: string, strike: number, optType: "CE" | "PE"): string {
  return `${underlying.trim().toUpperCase()}_${strike}_${optType}`;
}

/**
 * True once a pick's own session has closed. Without addedAt the pick is treated as opened before the cutoff.
 * An NSE pick saved after 15:15 is held to the next session's 15:30 close; an MCX pick runs to 23:30 the same day.
 */
export function isTrackedPickSessionOver(
  pick: { underlying: string; strategyType?: string; addedAt?: string; holdMode?: HoldMode },
  now: Date = new Date(),
): boolean {
  if (pick.holdMode === "POSITIONAL" || isPositionalStrategy(pick.strategyType)) return false;
  const mcx = isMcxUnderlying(pick.underlying);
  const mins = istMinutes(now).minutes;
  if (!pick.addedAt || Number.isNaN(Date.parse(pick.addedAt))) return mins >= (mcx ? MCX_CLOSE_MIN : NSE_INTRADAY_CUTOFF_MIN);
  const added = new Date(pick.addedAt);
  const dayAfter = istToday(now) > istToday(added);
  if (mcx) return dayAfter || mins >= MCX_CLOSE_MIN;
  if (istMinutes(added).minutes < NSE_INTRADAY_CUTOFF_MIN) return dayAfter || mins >= NSE_INTRADAY_CUTOFF_MIN;
  return dayAfter && mins >= NSE_CLOSE_MIN;
}

/**
 * Evaluates intelligent risk advice for an option pick given its current premium.
 */
export function evaluateRiskAdvice(
  pick: Pick<TrackedPick, "entry" | "stop" | "target1" | "target2" | "optionType" | "strike" | "underlying"> &
    Partial<Pick<TrackedPick, "strategyType" | "addedAt" | "holdMode">>,
  currentPrice: number,
  now: Date = new Date(),
): { advice: RiskAdvice; reason: string } {
  // 1. Session close for this asset (NSE 15:15 intraday, MCX 23:30)
  if (isTrackedPickSessionOver(pick, now)) {
    const label = isMcxUnderlying(pick.underlying) ? "23:30" : "15:15";
    return {
      advice: "SQUARE_OFF",
      reason: `⏰ ${label} IST INTRADAY CLOSE: Session closing. Close all open option positions.`,
    };
  }

  // 2. Check Stop Loss Hit / Breach
  if (currentPrice <= pick.stop) {
    const lossPerUnit = Math.round((pick.entry - currentPrice) * 10) / 10;
    return {
      advice: "CUT",
      reason: `🛑 CUT & REMOVE: Stop loss ₹${pick.stop.toFixed(1)} breached (Current ₹${currentPrice.toFixed(1)}, -₹${lossPerUnit}). Exit immediately to preserve capital.`,
    };
  }

  // 3. Check Target 1 Hit or Approached (>= 80% of move)
  const totalTargetRange = pick.target1 - pick.entry;
  const currentProgress = currentPrice - pick.entry;

  if (currentPrice >= pick.target1) {
    return {
      advice: "TRAIL_STOP",
      reason: `🎯 TARGET 1 HIT (₹${pick.target1.toFixed(1)})! Current ₹${currentPrice.toFixed(1)}. Book 50% profit and trail stop-loss to entry (₹${pick.entry.toFixed(1)}) for a risk-free run to Target 2 (₹${pick.target2.toFixed(1)}).`,
    };
  }

  if (totalTargetRange > 0 && currentProgress / totalTargetRange >= 0.75) {
    return {
      advice: "TRAIL_STOP",
      reason: `🟡 TRAIL STOP RECOMMENDED (75%+ of target achieved): Current ₹${currentPrice.toFixed(1)}. Move stop-loss to entry price ₹${pick.entry.toFixed(1)} to lock in risk-free trade.`,
    };
  }

  // 4. Default: WAIT / HOLD
  const pnlPerUnit = Math.round((currentPrice - pick.entry) * 10) / 10;
  const pnlPct = Math.round((pnlPerUnit / pick.entry) * 1000) / 10;
  const distToTarget = Math.max(0, Math.round((pick.target1 - currentPrice) * 10) / 10);
  const distToStop = Math.max(0, Math.round((currentPrice - pick.stop) * 10) / 10);

  if (pnlPerUnit >= 0) {
    return {
      advice: "HOLD",
      reason: `🟢 WAIT & HOLD: Current ₹${currentPrice.toFixed(1)} (+${pnlPct}%). ₹${distToStop} buffer above stop. Target 1 is ₹${distToTarget} away. Position healthy.`,
    };
  }

  return {
    advice: "HOLD",
    reason: `⚪ HOLD & MONITOR: Current ₹${currentPrice.toFixed(1)} (${pnlPct}%). Sitting above stop ₹${pick.stop.toFixed(1)} (₹${distToStop} cushion). Thesis intact.`,
  };
}

/**
 * Adds an option contract to active tracking ledger.
 */
export function addTrackedPick(input: TrackedPickInput, now = new Date()): TrackedPick {
  const all = loadTrackedPicks();
  const pickId = buildPickKey(input.underlying, input.strike, input.optionType);

  // If already exists, replace
  const existingIndex = all.findIndex((p) => p.id === pickId);
  const initialAdvice = evaluateRiskAdvice(
    {
      entry: input.entry,
      stop: input.stop,
      target1: input.target1,
      target2: input.target2 ?? Math.round(input.entry * 1.5),
      optionType: input.optionType,
      strike: input.strike,
      underlying: input.underlying,
      strategyType: input.strategyType,
      holdMode: input.holdMode,
      addedAt: now.toISOString(),
    },
    input.entry,
    now,
  );

  const newPick: TrackedPick = {
    id: pickId,
    underlying: input.underlying.toUpperCase(),
    strike: input.strike,
    optionType: input.optionType,
    strategyType: input.strategyType || (input.optionType === "CE" ? "LONG_CALL" : "LONG_PUT"),
    entry: input.entry,
    stop: input.stop,
    target1: input.target1,
    target2: input.target2 ?? Math.round(input.entry * 1.5),
    lotSize: input.lotSize || defaultLotSize(input.underlying, now),
    instrumentKey: input.instrumentKey ?? null,
    savedByChatId: input.savedByChatId,
    holdMode: input.holdMode ?? (isPositionalStrategy(input.strategyType) ? "POSITIONAL" : "INTRADAY"),
    addedAt: now.toISOString(),
    lastLtp: input.entry,
    lastPnl: 0,
    lastPnlPct: 0,
    riskAdvice: initialAdvice.advice,
    adviceReason: initialAdvice.reason,
    status: "ACTIVE",
  };

  if (existingIndex >= 0) {
    all[existingIndex] = newPick;
  } else {
    all.push(newPick);
  }

  saveTrackedPicks(all);
  return newPick;
}

/**
 * Removes or marks pick as removed (optionally filtered by user chat ID).
 */
export function removeTrackedPick(idOrKey: string, userChatId?: string | number): boolean {
  const all = loadTrackedPicks();
  let modified = false;

  for (const p of all) {
    const matchesUser =
      userChatId === undefined || userChatId === null || String(p.savedByChatId) === String(userChatId);
    if (
      p.status === "ACTIVE" &&
      matchesUser &&
      (p.id.toLowerCase() === idOrKey.toLowerCase() ||
        p.instrumentKey?.toLowerCase() === idOrKey.toLowerCase() ||
        buildPickKey(p.underlying, p.strike, p.optionType).toLowerCase() === idOrKey.toLowerCase())
    ) {
      p.status = "REMOVED";
      modified = true;
    }
  }

  if (modified) {
    saveTrackedPicks(all);
    return true;
  }
  return false;
}

/** Clears tracked picks (all picks if userChatId omitted, or user-specific picks if specified). */
export function clearAllTrackedPicks(userChatId?: string | number): number {
  const all = loadTrackedPicks();
  if (userChatId === undefined || userChatId === null) {
    saveTrackedPicks([]);
    return all.length;
  }
  const targetStr = String(userChatId);
  const remaining = all.filter((p) => String(p.savedByChatId) !== targetStr);
  const removedCount = all.length - remaining.length;
  saveTrackedPicks(remaining);
  return removedCount;
}

/**
 * Returns all active tracked picks (optionally filtered by user chat ID).
 */
export function listTrackedPicks(onlyActive = true, userChatId?: string | number): TrackedPick[] {
  const all = loadTrackedPicks();
  let filtered = onlyActive ? all.filter((p) => p.status === "ACTIVE") : all;
  if (userChatId !== undefined && userChatId !== null) {
    const targetStr = String(userChatId);
    filtered = filtered.filter((p) => String(p.savedByChatId) === targetStr);
  }
  return filtered;
}

/**
 * Updates quotes and risk advice for a tracked pick.
 */
export function updateTrackedPickQuote(
  idOrKey: string,
  currentPrice: number,
  now = new Date(),
): TrackedPick | null {
  const all = loadTrackedPicks();
  const pick = all.find(
    (p) =>
      p.status === "ACTIVE" &&
      (p.id.toLowerCase() === idOrKey.toLowerCase() ||
        p.instrumentKey?.toLowerCase() === idOrKey.toLowerCase() ||
        buildPickKey(p.underlying, p.strike, p.optionType).toLowerCase() === idOrKey.toLowerCase()),
  );

  if (!pick) return null;

  const pnlPerUnit = Math.round((currentPrice - pick.entry) * 10) / 10;
  const pnlPct = Math.round((pnlPerUnit / pick.entry) * 1000) / 10;
  const totalPnl = Math.round(pnlPerUnit * pick.lotSize);
  const evalAdvice = evaluateRiskAdvice(pick, currentPrice, now);

  pick.lastLtp = currentPrice;
  pick.lastPnl = totalPnl;
  pick.lastPnlPct = pnlPct;
  pick.riskAdvice = evalAdvice.advice;
  pick.adviceReason = evalAdvice.reason;

  if (evalAdvice.advice === "CUT") {
    pick.status = "COMPLETED";
  }

  saveTrackedPicks(all);
  return pick;
}

/**
 * Archives active picks whose own session has closed (NSE 15:15, MCX 23:30; positional picks never).
 */
export function archiveIntradayPicks(now: Date = new Date()): number {
  const all = loadTrackedPicks();
  let count = 0;
  for (const p of all) {
    if (p.status === "ACTIVE" && isTrackedPickSessionOver(p, now)) {
      p.status = "COMPLETED";
      p.riskAdvice = "SQUARE_OFF";
      p.adviceReason = "Session close reached. Contract archived.";
      count++;
    }
  }
  if (count > 0) {
    saveTrackedPicks(all);
  }
  return count;
}

/**
 * Records that a specific risk advice alert was sent to avoid duplicate spam.
 */
export function markAdviceAlerted(idOrKey: string, advice: RiskAdvice): void {
  const all = loadTrackedPicks();
  const pick = all.find(
    (p) =>
      p.id.toLowerCase() === idOrKey.toLowerCase() ||
      p.instrumentKey?.toLowerCase() === idOrKey.toLowerCase() ||
      buildPickKey(p.underlying, p.strike, p.optionType).toLowerCase() === idOrKey.toLowerCase(),
  );
  if (pick) {
    pick.lastAlertedAdvice = advice;
    saveTrackedPicks(all);
  }
}
