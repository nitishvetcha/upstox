import type { RealMoneyLane } from "./entryGate.ts";

export const EXIT_RULE: Record<RealMoneyLane, string> = {
  EXEC_V1: "Exit at the target or the stop. Otherwise close by 15:10 IST today.",
  OPTION_RUNNER: "No fixed target. Move the stop to your entry price at +30%, then trail it. Normally hold up to 2 trading days.",
};
