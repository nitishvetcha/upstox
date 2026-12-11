// Lane timing, the single source of truth for the overview and recommendations pages. IST minutes from midnight.
// Every value is read from the engine's exported constants, never restated here. These are the exec-v1.2 values;
// exec-v1.1 is still the active filter version until 2026-12-12 (13:30 expiry cutoff, 15:15 square-off, no lane window).
import { isTradingDay, istToday } from "../time.ts";
import {
  EXEC_V1_2_SQUARE_OFF_MIN, EXPIRY_FORCE_EXIT_MIN, EXPIRY_LAST_ENTRY_MIN, LANE_V12_WINDOWS, isExpiryToday,
} from "../services/executionFilters.ts";
import { SQUARE_OFF_MIN } from "../lab/bars.ts";

const IST_OFFSET_MS = 330 * 60_000;
const DAY_MS = 86_400_000;
const hhmm = (min: number) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;

// Fails at import if the engine renames a lane, so drift cannot pass silently.
function windowOf(engineLane: string) {
  const w = LANE_V12_WINDOWS[engineLane];
  if (!w) throw new Error(`lanes: engine has no exec-v1.2 window for ${engineLane}`);
  return w;
}

// Assumption, not from the engine: LAST_ENTRY_IN starts this long before the entry cutoff.
const LAST_ENTRY_IN_LEAD_MS = 15 * 60_000;

export type LaneId = "exec-v1.2" | "lab/v3" | "5m-candle";
export type LaneState = "OPEN" | "LAST_ENTRY_IN" | "CLOSED" | "EXPIRY_OVERRIDE";

export interface LaneTiming {
  engineLane: string;             // key in LANE_V12_WINDOWS (services/executionFilters.ts)
  scanStart: number;              // no new entries before this minute
  scanEnd: number;                // lane scan stops at this minute
  lastEntry: number;              // no new entries at or after this minute
  expiryLastEntry: number;        // expiry day: no new entries at or after this minute
  expiryForceExit: number | null; // expiry day: open positions exit at this minute (exec-v1.2 only)
  squareOff: number;              // intraday square-off
}

function timingFor(engineLane: string, opts: { forceExit: boolean; squareOff: number }): LaneTiming {
  const w = windowOf(engineLane);
  return {
    engineLane,
    scanStart: w.scanStart,
    scanEnd: w.scanEnd,
    lastEntry: w.lastEntry,
    expiryLastEntry: EXPIRY_LAST_ENTRY_MIN, // laneEntryWindow applies this to every listed lane
    expiryForceExit: opts.forceExit ? EXPIRY_FORCE_EXIT_MIN : null,
    squareOff: opts.squareOff,
  };
}

export const LANE_CONFIG: Record<LaneId, LaneTiming> = {
  "exec-v1.2": timingFor("exec-v1", { forceExit: true, squareOff: EXEC_V1_2_SQUARE_OFF_MIN }),
  "lab/v3": timingFor("lab-options-runner", { forceExit: false, squareOff: SQUARE_OFF_MIN }),
  "5m-candle": timingFor("lab-candle-5m", { forceExit: false, squareOff: SQUARE_OFF_MIN }),
};

export interface LaneStatus {
  lane: LaneId;
  state: LaneState;
  nextScanAt: string | null; // next scan-window open today; null once the window has opened (no per-lane cadence is defined)
  msUntilLastEntry: number;  // 0 once the cutoff has passed
  msUntilClose: number;      // 0 once square-off has passed
}

// Milliseconds since IST midnight.
function istMsOfDay(now: Date): number {
  return (now.getTime() + IST_OFFSET_MS) % DAY_MS;
}

export function laneStatus(lane: LaneId, now: Date, expiry: string | null | undefined): LaneStatus {
  const t = LANE_CONFIG[lane];
  const ms = istMsOfDay(now);
  const expiryToday = isExpiryToday(expiry, now);
  const cutoffMs = (expiryToday ? Math.min(t.expiryLastEntry, t.lastEntry) : t.lastEntry) * 60_000;
  const scanStartMs = t.scanStart * 60_000;
  const scanOpen = ms >= scanStartMs && ms < t.scanEnd * 60_000;

  let state: LaneState;
  if (!isTradingDay(istToday(now)) || !scanOpen || ms >= cutoffMs) state = "CLOSED";
  else if (expiryToday) state = "EXPIRY_OVERRIDE";
  else if (cutoffMs - ms <= LAST_ENTRY_IN_LEAD_MS) state = "LAST_ENTRY_IN";
  else state = "OPEN";

  const nextScanAt = ms < scanStartMs && isTradingDay(istToday(now))
    ? new Date(now.getTime() - ms + scanStartMs).toISOString()
    : null;

  return {
    lane,
    state,
    nextScanAt,
    msUntilLastEntry: Math.max(0, cutoffMs - ms),
    msUntilClose: Math.max(0, t.squareOff * 60_000 - ms),
  };
}

// One-line "best entry windows" hint, generated from the config so the text cannot drift from the timings.
export function whenToCheck(lane: LaneId): string {
  const t = LANE_CONFIG[lane];
  return `Best entries ${hhmm(t.scanStart)}–${hhmm(t.lastEntry)} IST; expiry day until ${hhmm(t.expiryLastEntry)}`;
}
