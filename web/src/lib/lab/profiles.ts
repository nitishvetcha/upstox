// Strategy Lab profiles. exec-v1 is the production strategy and the only profile a record without a `strategyProfile`
// belongs to. Lab profiles are paper-only research and must never enter exec-v1 readiness.
export const LAB_PROFILES = ["lab-candle-5m", "lab-scalp-2m"] as const;
export type LabProfile = (typeof LAB_PROFILES)[number];
export type StrategyProfile = "exec-v1" | LabProfile;

// Intraday time exits. Minutes are measured from the paper trade's entry timestamp.
export const PROFILE_TIME_EXIT: Record<LabProfile, { minutes: number; reason: "TIME_EXIT_25M" | "TIME_EXIT_8M" }> = {
  "lab-candle-5m": { minutes: 25, reason: "TIME_EXIT_25M" },
  "lab-scalp-2m": { minutes: 8, reason: "TIME_EXIT_8M" },
};

export interface LabSignal {
  profile: LabProfile;
  date: string;                       // IST session date, YYYY-MM-DD
  direction: "LONG" | "SHORT";
  kind: "OR_BREAKOUT" | "ENGULF_VWAP" | "MICRO_SWING_BREAK";
  signalTime: string;                 // open time of the bar that produced the signal
  entry: number;                      // bar close
  stop: number;                       // structural stop: signal bar (or pair) low/high
}

export function profileOf(record: { strategyProfile?: StrategyProfile | null }): StrategyProfile {
  return record.strategyProfile ?? "exec-v1";
}

export function isLabProfile(value: unknown): value is LabProfile {
  return (LAB_PROFILES as readonly unknown[]).includes(value);
}
