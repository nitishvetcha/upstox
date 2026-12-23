// When a real-money entry may be shown at all: market hours, the lane's entry window and the age of the scan. Pure.
// The windows are the exec-v1.2 ones (executionFilters.ts) whichever filter version collects, so a BUY is never shown at a
// time the stricter version refuses. This gates what is shown and alerted; it does not change what Exec-V1 collects.
import { EXEC_V1_2_FILTER_VERSION, EXPIRY_LAST_ENTRY_MIN, LANE_V12_WINDOWS, isExpiryToday, laneEntryWindow } from "../services/executionFilters.ts";
import { marketStatus } from "../time.ts";

export type RealMoneyLane = "EXEC_V1" | "OPTION_RUNNER";
export const SCAN_MAX_AGE_MS = 2 * 60_000;
// A runner signal fires once per 5m bar, so it is judged on its own age as well as on the lab scan's.
export const SIGNAL_MAX_AGE_MS = 30 * 60_000;

const WINDOW_KEY: Record<RealMoneyLane, string> = { EXEC_V1: "exec-v1", OPTION_RUNNER: "lab-options-runner" };
const hhmm = (min: number) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;

// Why no new entry may be taken right now, or null when the window is open.
export function entryTimeBlock(lane: RealMoneyLane, expiry: string | null | undefined, now: Date): string | null {
  if (marketStatus(now) !== "OPEN") return "Market is closed: no new entries";
  const { scanStart, lastEntry } = LANE_V12_WINDOWS[WINDOW_KEY[lane]];
  const block = laneEntryWindow({ lane: WINDOW_KEY[lane], expiry, now, filterVersion: EXEC_V1_2_FILTER_VERSION });
  if (!block) return null;
  if (block.reason === "EXPIRY_LAST_ENTRY_CUTOFF") return `Contract expires today: no new entries from ${hhmm(EXPIRY_LAST_ENTRY_MIN)} IST`;
  return `Outside the entry time: ${hhmm(scanStart)}–${hhmm(lastEntry)} IST only`;
}

export function lastEntryIst(lane: RealMoneyLane, expiry: string | null | undefined, now: Date): string {
  const { lastEntry } = LANE_V12_WINDOWS[WINDOW_KEY[lane]];
  return hhmm(isExpiryToday(expiry, now) ? Math.min(lastEntry, EXPIRY_LAST_ENTRY_MIN) : lastEntry);
}

// Fails closed: an unknown, future or old scan time blocks.
export function scanAgeBlock(scannedAt: string | null | undefined, now: Date): string | null {
  const age = scannedAt ? now.getTime() - Date.parse(scannedAt) : NaN;
  if (!Number.isFinite(age) || age < 0) return "Refreshing: no current scan yet";
  return age > SCAN_MAX_AGE_MS ? `Scan is ${Math.round(age / 60_000)} min old: refresh before buying` : null;
}
