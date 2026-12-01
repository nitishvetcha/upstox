// Pure helper: decides whether the Upstox credential warning should show. Used by /api/health and the Home/Readiness banner.
import { commodityMarketStatus, marketStatus } from "../time.ts";

export const RECONNECT_PATH = "/api/auth/upstox/start";

// Any of these means the paper cycle cannot collect live data.
const BAD_STATUSES = new Set(["MISSING", "EXPIRED", "INVALID", "UNKNOWN", "VERIFICATION_FAILED"]);

// NSE equity hours or MCX commodity hours (regular or evening session).
export function anyMarketOpen(now: Date): boolean {
  return marketStatus(now) === "OPEN" || commodityMarketStatus(now) === "OPEN";
}

export function isUsableTokenStatus(status: string): boolean {
  return !BAD_STATUSES.has(status);
}

export function upstoxTokenWarning(status: string, marketOpen: boolean): string | null {
  if (!marketOpen) return null;
  if (isUsableTokenStatus(status)) return null;
  return `Upstox connection is ${status.toLowerCase()} during market hours, so the paper cycle cannot collect live data. Reconnect Upstox to resume.`;
}
