// Daily heartbeat scheduling, pure: which slot is due at this instant, given the slots already sent.
// Each slot is POSTed once per IST date, so the scheduler sends two requests a trading day instead of one per minute
// of each window. Holidays are not known here: the route answers a holiday POST OUTSIDE_WINDOW, and the slot is still
// recorded as sent, so a holiday costs two requests and nothing more.

const IST_OFFSET_MS = 330 * 60_000;

// Half-open IST minute windows. The route's own windows (09:10–09:19 and 15:35–15:49) contain both.
// The EOD slot starts at 15:45, after the 15:30 close and the 15:40 swing scan.
export const HEARTBEAT_SLOTS = Object.freeze([
  { slot: "TOKEN_CHECK", fromMin: 9 * 60 + 10, toMin: 9 * 60 + 20 },
  { slot: "EOD_SUMMARY", fromMin: 15 * 60 + 45, toMin: 15 * 60 + 50 },
]);

// IST calendar date, minute of the IST day, and weekday (0 = Sunday) for an instant.
export function istClock(nowMs) {
  const ist = new Date(nowMs + IST_OFFSET_MS);
  return {
    ymd: ist.toISOString().slice(0, 10),
    minute: ist.getUTCHours() * 60 + ist.getUTCMinutes(),
    weekday: ist.getUTCDay(),
  };
}

// The first tick inside a slot's window fires it, so a tick missed at the window's start does not lose the day.
// Returns { slot, key, ymd } when a slot is due and not yet sent for that IST date, else null.
export function dueHeartbeatSlot(nowMs, sent) {
  const { ymd, minute, weekday } = istClock(nowMs);
  if (weekday === 0 || weekday === 6) return null;
  const window = HEARTBEAT_SLOTS.find((s) => minute >= s.fromMin && minute < s.toMin);
  if (!window) return null;
  const key = `${window.slot}|${ymd}`;
  return sent.has(key) ? null : { slot: window.slot, key, ymd };
}

// Records a slot as sent and forgets earlier dates, so the set never holds more than one IST day's slots.
export function recordHeartbeatSent(sent, due) {
  for (const key of sent) if (!key.endsWith(`|${due.ymd}`)) sent.delete(key);
  sent.add(due.key);
  return sent;
}

// The monthly mutual fund pick: one POST per weekday at 09:30 IST. The route decides the day of month and the
// once-per-month send, so this only spaces the requests out, as the heartbeat does.
export const MONTHLY_PICK_WINDOW = Object.freeze({ slot: "MONTHLY_MF_PICK", fromMin: 9 * 60 + 30, toMin: 9 * 60 + 40 });

export function dueMonthlyPick(nowMs, sent) {
  const { ymd, minute, weekday } = istClock(nowMs);
  if (weekday === 0 || weekday === 6) return null;
  if (minute < MONTHLY_PICK_WINDOW.fromMin || minute >= MONTHLY_PICK_WINDOW.toMin) return null;
  const key = `${MONTHLY_PICK_WINDOW.slot}|${ymd}`;
  return sent.has(key) ? null : { slot: MONTHLY_PICK_WINDOW.slot, key, ymd };
}
