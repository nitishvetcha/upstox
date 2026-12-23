import type { RealMoneyLane } from "./entryGate.ts";

// One label and one set of rules per lane, used by every Telegram message and by the app, so no two places disagree.
export type GuideLane = RealMoneyLane | "CANDLE_5M";
export interface LaneGuide { tag: string; name: string; use: string; entry: string; stop: string; exit: string }

export const LANE_GUIDE: Record<GuideLane, LaneGuide> = {
  EXEC_V1: {
    tag: "🟦 EXEC-V1 · SAME DAY",
    name: "Exec-V1",
    use: "Real money only when it says BUY, 1 lot",
    entry: "09:45–14:15 IST",
    stop: "The stop price shown on the trade",
    exit: "Exit at the target or the stop. If it is not moving your way after 45 minutes, exit. Otherwise close by 15:10 IST today (14:30 on expiry day).",
  },
  OPTION_RUNNER: {
    tag: "🟧 OPTION RUNNER · OVERNIGHT",
    name: "Option Runner",
    use: "Real money only when it says BUY, 1 lot",
    entry: "13:30–14:40 IST",
    stop: "30% below entry",
    exit: "No fixed target. Move the stop to your entry price at +30%, then trail it. Normally hold up to 2 trading days; on expiry day close by 14:30 IST.",
  },
  CANDLE_5M: {
    tag: "🟪 5M CANDLE · PAPER ONLY",
    name: "5m Candle",
    use: "Paper only: do not buy",
    entry: "09:30–11:00 and 12:30–13:30 IST, VIX 18 or lower, not on expiry-day morning. Many days have no trade",
    stop: "25% below entry",
    exit: "Target +37.5%. At +25% the stop moves to entry, then trails 15% below the peak. It can close early if the move fades. Otherwise closes at 15:15 IST the same day.",
  },
};
