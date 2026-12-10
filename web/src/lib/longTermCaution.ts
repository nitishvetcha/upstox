// Caution for a /long-term pick whose results or corporate action is imminent. Pure. The actions come from the evaluator's
// upcoming list; a pick with no list, or no action inside the window, gets no caution.
export const CAUTION_WINDOW_DAYS = 14;
const RESULTS_NAME = /result|earning|board meeting|quarter|financial/i;

export interface UpcomingAction { name: string; expiryDate: string }
export interface Caution { kind: "RESULTS" | "CORPORATE_ACTION"; days: number; name: string; date: string }

// The nearest action dated from today to CAUTION_WINDOW_DAYS ahead (inclusive). Dates are IST YYYY-MM-DD.
export function upcomingCaution(actions: UpcomingAction[], today: string): Caution | null {
  let best: Caution | null = null;
  for (const a of actions) {
    const days = Math.round((Date.parse(`${a.expiryDate}T12:00:00+05:30`) - Date.parse(`${today}T12:00:00+05:30`)) / 86_400_000);
    if (!Number.isFinite(days) || days < 0 || days > CAUTION_WINDOW_DAYS) continue;
    if (!best || days < best.days) best = { kind: RESULTS_NAME.test(a.name) ? "RESULTS" : "CORPORATE_ACTION", days, name: a.name, date: a.expiryDate };
  }
  return best;
}

export function cautionText(c: Caution): string {
  const when = c.days === 0 ? "today" : `in ${c.days} day${c.days === 1 ? "" : "s"}`;
  return c.kind === "RESULTS" ? `Caution: results ${when}` : `Caution: ${c.name} ${when}`;
}
