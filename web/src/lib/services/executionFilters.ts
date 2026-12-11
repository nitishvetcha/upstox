// Execution, liquidity and session-window filters for option candidates. Pure: no I/O, the clock is passed in.
// Version marker: every collection result and /readiness carry it, so trades taken after a change can be separated.
import { istMinutes, istToday } from "../time.ts";

export const COLLECTOR_FILTER_VERSION = "exec-v1.1 (2026-12-10)";
// First instant (IST midnight, 2026-12-10) covered by the exec-v1.1 ledger. Earlier rows (2026-12-02 to 12-09) are excluded from readiness.
export const EXEC_V1_EFFECTIVE_FROM = "2026-12-09T18:30:00.000Z";
// exec-v1.2: entry windows, depth-quote telemetry, lane caps, alert integrity, exit layers (docs/FREEZE_PROTOCOL.md).
// Not yet active. ACTIVE_FILTER_VERSION stays on exec-v1.1 until the v1.2 push, so rollback is one line.
export const EXEC_V1_2_FILTER_VERSION = "exec-v1.2 (2026-12-12)";
// 2026-12-12 00:00 IST: the first full trading day after the push. Trades before it stay on exec-v1.1.
export const EXEC_V1_2_EFFECTIVE_FROM = "2026-12-11T18:30:00.000Z";
export const ACTIVE_FILTER_VERSION: string = COLLECTOR_FILTER_VERSION;

export const MAX_SPREAD_OF_MID = 0.025;          // (ask - bid) / mid above 2.5% is rejected; the execution gate, shared with paperEngine.ts
export const MIN_OI = { index: 10_000, commodity: 1_000 };
export const MIN_VOLUME = { index: 1_000, commodity: 100 };

const OPEN_BLOCK_END_MIN = 9 * 60 + 25;          // NSE/BSE index options: no entries 09:15–09:25 IST
const EXPIRY_CUTOFF_MIN = 13 * 60 + 30;          // index options: no entries after 13:30 IST on expiry day
const MCX_WINDOW_START_MIN = 16 * 60 + 30;       // MCX options: entries only 16:30–22:15 IST
const MCX_WINDOW_END_MIN = 22 * 60 + 15;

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
