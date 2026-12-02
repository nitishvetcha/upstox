// Entry (buy) dates for saved picks and holdings. Pure and client-safe.
// A user may backdate an entry; it cannot be in the future (IST), and it drives the day counter and the 15-day exit.
import { istToday } from "./time.ts";

export const SWING_MAX_HOLD_WEEKDAYS = 15;
const YMD = /^\d{4}-\d{2}-\d{2}$/;

// Returns an error message, or null when the date is usable as an entry date.
export function entryDateError(ymd: unknown, now: Date): string | null {
  if (typeof ymd !== "string" || !YMD.test(ymd)) return "entryDate must be YYYY-MM-DD";
  const d = new Date(`${ymd}T00:00:00Z`);
  if (!Number.isFinite(d.getTime()) || d.toISOString().slice(0, 10) !== ymd) return "entryDate is not a real calendar date";
  if (ymd > istToday(now)) return "entryDate cannot be in the future";
  return null;
}

// The instant used as savedAt for an entry date: mid-morning IST on that day, so its IST day is exactly the entry date.
export function savedAtForEntryDate(ymd: string): string {
  return new Date(`${ymd}T09:15:00+05:30`).toISOString();
}

// Adds weekdays (Mon–Fri), matching the swing engine's 15-trading-day rule.
export function addWeekdays(ymd: string, n: number): string {
  const d = new Date(`${ymd}T00:00:00Z`);
  let added = 0;
  while (added < n) {
    d.setUTCDate(d.getUTCDate() + 1);
    const day = d.getUTCDay();
    if (day !== 0 && day !== 6) added++;
  }
  return d.toISOString().slice(0, 10);
}
