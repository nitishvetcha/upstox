// Manual exit reminder: a Telegram nudge to square off by hand before Upstox auto-closes the position and
// charges for it. Real money only, and only when something is actually open.
//
// Two slots, both IST:
//   14:20 on a day when an open position expires. Upstox squares off expiring contracts well before the close.
//   15:05 on every other open position, so there is time to exit before the 15:30 bell.
// Both can fire on the same day when the book holds an expiring and a non-expiring position at once; each slot
// dedupes on its own key, so a bot restart inside a window cannot send twice.
import { istMinutes, istToday, isTradingDay } from "../time.ts";
import { escapeTelegramHtml, forgetAlert, rememberAlert, sendTelegramMessage, wasAlertRemembered } from "./notificationService.ts";

export const MANUAL_EXIT_TITLE = "⏰ MANUAL EXIT REMINDER · SQUARE OFF BEFORE AUTO-CLOSE";
export const EXPIRY_REMINDER_MIN = 14 * 60 + 20; // 14:20 IST
export const DAILY_REMINDER_MIN = 15 * 60 + 5; // 15:05 IST
// The bot ticks every 20s. A 10-minute window means a restart inside it still catches the slot, and the dedup
// key stops the restart from sending a second copy.
export const REMINDER_WINDOW_MIN = 10;

export type ReminderSlot = "EXPIRY" | "DAILY";

/** One open real-money position the operator has to close by hand. */
export interface OpenManualPosition {
  underlying: string;
  lane: string; // EXEC_V1, OPTION_RUNNER, or whatever the operator logged
  contract: string;
  lots: number | null;
  expiry: string | null; // IST YYYY-MM-DD, null when the operator did not record one
}

export function alertKey(day: string, slot: ReminderSlot): string {
  return `MANUALEXIT|${day}|${slot}`;
}

/** Positions that belong to a slot: EXPIRY takes the ones expiring today, DAILY takes the rest. */
export function positionsForSlot(positions: readonly OpenManualPosition[], slot: ReminderSlot, day: string): OpenManualPosition[] {
  return positions.filter((p) => (slot === "EXPIRY" ? p.expiry === day : p.expiry !== day));
}

/**
 * The slot due right now, or null. Returns null on a non-trading day and whenever no open position belongs to
 * the slot, so the reminder never fires into an empty book.
 */
export function dueReminderSlot(now: Date, positions: readonly OpenManualPosition[]): ReminderSlot | null {
  const day = istToday(now);
  if (!isTradingDay(day)) return null;
  const m = istMinutes(now).minutes;
  const inWindow = (start: number) => m >= start && m < start + REMINDER_WINDOW_MIN;
  // Expiry first: it is the earlier slot and the one that costs money if missed.
  if (inWindow(EXPIRY_REMINDER_MIN) && positionsForSlot(positions, "EXPIRY", day).length > 0) return "EXPIRY";
  if (inWindow(DAILY_REMINDER_MIN) && positionsForSlot(positions, "DAILY", day).length > 0) return "DAILY";
  return null;
}

export function buildManualExitReminder(slot: ReminderSlot, day: string, positions: readonly OpenManualPosition[]): string {
  const rows = positionsForSlot(positions, slot, day);
  const when = slot === "EXPIRY" ? "14:20 IST · EXPIRY DAY" : "15:05 IST";
  const L = [
    `<b>${escapeTelegramHtml(MANUAL_EXIT_TITLE)}</b>`,
    `<i>${escapeTelegramHtml(`${when} · ${day}`)}</i>`,
    "",
    slot === "EXPIRY"
      ? "These contracts expire today. Upstox auto-squares off expiring positions and bills the charges to you. Exit them yourself now."
      : "Market closes at 15:30 IST. Square these off by hand rather than letting the broker close them for you.",
    "",
    `<b>Open real-money positions (${rows.length}):</b>`,
  ];
  for (const p of rows) {
    const lots = p.lots != null ? ` · ${p.lots} lot${p.lots === 1 ? "" : "s"}` : "";
    const exp = p.expiry ? ` · expiry ${p.expiry}` : " · expiry not recorded";
    L.push(`• <b>${escapeTelegramHtml(p.underlying)}</b> ${escapeTelegramHtml(p.contract)}${lots}${exp} · ${escapeTelegramHtml(p.lane)}`);
  }
  L.push("");
  L.push("Log the exit in /opportunity-journal so the daily loss breaker stays accurate.");
  return L.join("\n");
}

export interface ManualExitReminderDeps {
  positions(): readonly OpenManualPosition[];
  send(text: string): Promise<boolean>;
}

export const defaultManualExitReminderDeps = (): ManualExitReminderDeps => ({
  positions: () => [],
  send: async (text) => (await sendTelegramMessage(text)).success,
});

/**
 * Sends at most one reminder per slot per IST day. The dedup key is claimed before the send and released when
 * the send fails, so a transient Telegram failure retries on the next tick instead of losing the reminder.
 */
export async function runManualExitReminder(
  now: Date,
  deps: ManualExitReminderDeps,
): Promise<{ sent: boolean; slot: ReminderSlot | null; reason?: string }> {
  let positions: readonly OpenManualPosition[];
  try {
    positions = deps.positions();
  } catch (e) {
    return { sent: false, slot: null, reason: `positions unreadable: ${(e as Error).message}` };
  }
  const slot = dueReminderSlot(now, positions);
  if (!slot) return { sent: false, slot: null };

  const day = istToday(now);
  const key = alertKey(day, slot);
  if (wasAlertRemembered(key)) return { sent: false, slot, reason: "already sent" };
  rememberAlert(key, now.getTime());
  try {
    const ok = await deps.send(buildManualExitReminder(slot, day, positions));
    if (!ok) {
      forgetAlert(key);
      return { sent: false, slot, reason: "send failed" };
    }
    return { sent: true, slot };
  } catch (e) {
    forgetAlert(key);
    return { sent: false, slot, reason: (e as Error).message };
  }
}
