// Execution, liquidity and session-window filters for option candidates. Pure: no I/O, the clock is passed in.
// Version marker: every collection result and /readiness carry it, so trades taken after a change can be separated.
import { istMinutes, istToday } from "../time.ts";

export const COLLECTOR_FILTER_VERSION = "exec-v1.1 (2026-12-10)";
// First instant (IST midnight, 2026-12-10) covered by the exec-v1.1 ledger. Earlier rows (2026-12-02 to 12-09) are excluded from readiness.
export const EXEC_V1_EFFECTIVE_FROM = "2026-12-09T18:30:00.000Z";
// exec-v1.2: entry windows, depth-quote telemetry, lane caps, alert integrity, exit layers (docs/FREEZE_PROTOCOL.md).
export const EXEC_V1_2_FILTER_VERSION = "exec-v1.2 (2026-12-12)";
// 2026-12-12 00:00 IST: the first full trading day after the push. Trades before it stay on exec-v1.1.
export const EXEC_V1_2_EFFECTIVE_FROM = "2026-12-11T18:30:00.000Z";
// The code default stays exec-v1.1. Operator switch: EXEC_FILTER_VERSION=exec-v1.2 on the host. Only that value
// (surrounding spaces ignored) switches; anything else (unset, typo, other version) keeps exec-v1.1.
export function resolveActiveFilterVersion(override: string | undefined): string {
  return override?.trim() === "exec-v1.2" ? EXEC_V1_2_FILTER_VERSION : COLLECTOR_FILTER_VERSION;
}
export const ACTIVE_FILTER_VERSION: string = resolveActiveFilterVersion(process.env.EXEC_FILTER_VERSION);

export const MAX_SPREAD_OF_MID = 0.025;          // (ask - bid) / mid above 2.5% is rejected; the execution gate, shared with paperEngine.ts
export const MIN_OI = { index: 10_000, commodity: 1_000 };
export const MIN_VOLUME = { index: 1_000, commodity: 100 };

const OPEN_BLOCK_END_MIN = 9 * 60 + 25;          // NSE/BSE index options: no entries 09:15–09:25 IST
const EXPIRY_CUTOFF_MIN = 13 * 60 + 30;          // index options: no entries after 13:30 IST on expiry day
const MCX_WINDOW_START_MIN = 16 * 60 + 30;       // MCX options: entries only 16:30–22:15 IST
const MCX_WINDOW_END_MIN = 22 * 60 + 15;

// exec-v1.2 entry windows (new entries only; open positions are managed by the exit rules). Minutes are IST from midnight.
// Only the exec-v1.2 filter version applies them: exec-v1.1 and earlier return no window, so a rollback is one constant.
export type EntryWindowReason = "OUTSIDE_SCAN_WINDOW" | "PAST_LAST_ENTRY" | "EXPIRY_LAST_ENTRY_CUTOFF";
export interface EntryWindowBlock { reason: EntryWindowReason; istTime: string; message: string }

const hm = (h: number, m: number) => h * 60 + m;
const hhmm = (min: number) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
// lab/v3 keeps its own expiry-morning block; the candle lane keeps its candleRegime expiry block. Lanes not listed here are unchanged.
export const LANE_V12_WINDOWS: Record<string,{ scanStart: number; scanEnd: number; lastEntry: number; label: string }> = {
  "exec-v1": { scanStart: hm(9, 45), scanEnd: hm(14, 45), lastEntry: hm(14, 15), label: "exec-v1.2 scan 09:45–14:45 IST, last entry 14:15" },
  "lab-options-runner": { scanStart: hm(13, 30), scanEnd: hm(15, 10), lastEntry: hm(14, 40), label: "lab/v3 scan 13:30–15:10 IST, last entry 14:40" },
  "lab-candle-5m": { scanStart: hm(9, 15), scanEnd: hm(13, 30), lastEntry: hm(13, 30), label: "5m candle scan 09:15–13:30 IST, last entry 13:30" },
};
export const EXPIRY_LAST_ENTRY_MIN = hm(11, 30); // expiry day: no new entries at or after 11:30 IST
export const EXPIRY_FORCE_EXIT_MIN = hm(14, 30); // expiry day: every open exec-v1.2 position exits at 14:30 IST (EXPIRY_SQUAREOFF)
export const EXEC_V1_2_SQUARE_OFF_MIN = hm(15, 10); // exec-v1.2 intraday square-off (exec-v1.1 keeps 15:15)

// True when the contract's expiry (a date or an instant) falls on today's IST date.
export function isExpiryToday(expiry: string | null | undefined, now: Date): boolean {
  if (!expiry) return false;
  return istToday(new Date(expiry.length === 10 ? `${expiry}T00:00:00Z` : expiry)) === istToday(now);
}

export function laneEntryWindow(args: { lane: string; expiry: string | null | undefined; now: Date; filterVersion: string }): EntryWindowBlock | null {
  if (args.filterVersion !== EXEC_V1_2_FILTER_VERSION) return null;
  const w = LANE_V12_WINDOWS[args.lane];
  if (!w) return null;
  const m = istMinutes(args.now).minutes;
  if (isExpiryToday(args.expiry, args.now) && m >= EXPIRY_LAST_ENTRY_MIN) {
    return { reason: "EXPIRY_LAST_ENTRY_CUTOFF", istTime: hhmm(m), message: `contract expires today: no new entries from 11:30 IST (now ${hhmm(m)})` };
  }
  if (m < w.scanStart || m >= w.scanEnd) return { reason: "OUTSIDE_SCAN_WINDOW", istTime: hhmm(m), message: `${w.label.split(",")[0]} (now ${hhmm(m)})` };
  if (m >= w.lastEntry) return { reason: "PAST_LAST_ENTRY", istTime: hhmm(m), message: `${w.label} (now ${hhmm(m)})` };
  return null;
}

export type ExecutionBlockCode = "SPREAD_WIDE" | "LIQUIDITY_LOW" | "INDEX_OPEN_BLOCK" | "EXPIRY_DAY_LATE" | "MCX_WINDOW";

export interface ExecutionBlock { code: ExecutionBlockCode; message: string }

export function midSpreadPct(bid: number | null | undefined, ask: number | null | undefined): number | null {
  if (!(bid && bid > 0) || !(ask && ask > 0) || ask < bid) return null;
  return (ask - bid) / ((ask + bid) / 2);
}

export function executionBlockFor(args: {
  label: string;
  isCommodity: boolean;
  bid: number | null | undefined;
  ask: number | null | undefined;
  oi: number | null | undefined;
  volume: number | null | undefined;
  expiry: string | null | undefined;
  now: Date;
}): ExecutionBlock | null {
  const spread = midSpreadPct(args.bid, args.ask);
  if (spread === null) return { code: "SPREAD_WIDE", message: "bid/ask unavailable: cannot verify the spread" };
  if (spread > MAX_SPREAD_OF_MID) {
    return { code: "SPREAD_WIDE", message: `bid-ask spread ${(spread * 100).toFixed(2)}% of mid exceeds 2.5%` };
  }
  const bucket = args.isCommodity ? "commodity" : "index";
  const oi = args.oi ?? 0;
  const volume = args.volume ?? 0;
  if (oi < MIN_OI[bucket] || volume < MIN_VOLUME[bucket]) {
    return { code: "LIQUIDITY_LOW", message: `thin contract: OI ${oi.toLocaleString("en-IN")}, volume ${volume.toLocaleString("en-IN")} below the ${bucket} minimum` };
  }

  const m = istMinutes(args.now).minutes;
  if (args.isCommodity) {
    if (m < MCX_WINDOW_START_MIN || m >= MCX_WINDOW_END_MIN) {
      return { code: "MCX_WINDOW", message: "MCX option entries are taken only 16:30–22:15 IST (full 45-minute window before the 23:15 square-off)" };
    }
    return null;
  }
  if (m >= 9 * 60 + 15 && m < OPEN_BLOCK_END_MIN) {
    return { code: "INDEX_OPEN_BLOCK", message: "index option entries are blocked 09:15–09:25 IST (opening noise)" };
  }
  if (args.expiry) {
    const expiryDay = istToday(new Date(args.expiry.length === 10 ? `${args.expiry}T00:00:00Z` : args.expiry));
    if (expiryDay === istToday(args.now) && m >= EXPIRY_CUTOFF_MIN) {
      return { code: "EXPIRY_DAY_LATE", message: "index option entries are blocked after 13:30 IST on expiry day (theta crush)" };
    }
  }
  return null;
}
