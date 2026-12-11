// Overview summary. Pure: the caller passes open positions and the readiness strategy report (read from existing stores).
import { LANE_CONFIG, laneStatus, whenToCheck, type LaneId, type LaneState } from "../config/lanes.ts";
import { EXEC_V1_2_EFFECTIVE_FROM } from "../services/executionFilters.ts";
import { istToday } from "../time.ts";

export interface ReadinessInput {
  completedTrades: number;
  profitFactor: number | null;
  maxDrawdownR: number;
  netR: number;
  distinctRegimes: number;
}

export interface Requirements {
  minimumCompletedTrades: number;
  minimumProfitFactor: number;
  maximumDrawdownR: number;
  minimumNetR: number;
  minimumDistinctRegimes: number;
}

export interface ReadinessMetric { name: string; required: string; actual: number | null; pass: boolean | null }

export interface LaneCard {
  lane: LaneId;
  state: LaneState;
  msUntilLastEntry: number;
  msUntilClose: number;
  nextScanAt: string | null;
  whenToCheck: string;
  versionBadge: string | null; // shown on the exec-v1.2 card only, until the version is active
}

export interface OverviewSummary {
  generatedAt: string;
  lanes: LaneCard[];
  openPositions: number;
  readiness: { completedTrades: number; metrics: ReadinessMetric[] } | null;
  // Not wired: no alert-health source exists yet. Shown as "Alerts: not instrumented" rather than a guessed status.
  alertHealth: "NOT_INSTRUMENTED";
  nextScanAt: string | null;
}

// Null-safe: a null metric is shown as unknown, never as a pass.
export function readinessMetrics(s: ReadinessInput, req: Requirements): ReadinessMetric[] {
  return [
    { name: "Completed trades", required: `>= ${req.minimumCompletedTrades}`, actual: s.completedTrades, pass: s.completedTrades >= req.minimumCompletedTrades },
    { name: "Profit factor", required: `>= ${req.minimumProfitFactor}`, actual: s.profitFactor, pass: s.profitFactor === null ? null : s.profitFactor >= req.minimumProfitFactor },
    { name: "Max drawdown (R)", required: `<= ${req.maximumDrawdownR}`, actual: s.maxDrawdownR, pass: s.maxDrawdownR <= req.maximumDrawdownR },
    { name: "Net R", required: `>= ${req.minimumNetR}`, actual: s.netR, pass: s.netR >= req.minimumNetR },
    { name: "Distinct regimes", required: `>= ${req.minimumDistinctRegimes}`, actual: s.distinctRegimes, pass: s.distinctRegimes >= req.minimumDistinctRegimes },
  ];
}

function versionBadge(lane: LaneId, now: Date): string | null {
  if (lane !== "exec-v1.2") return null;
  const effective = new Date(EXEC_V1_2_EFFECTIVE_FROM);
  return now.getTime() < effective.getTime()
    ? `exec-v1.2 · activates ${istToday(effective)}`
    : "exec-v1.2 · active";
}

export function buildOverviewSummary(input: {
  now: Date;
  openPositions: number;
  readiness: { completedTrades: number; metrics: ReadinessMetric[] } | null;
}): OverviewSummary {
  const { now } = input;
  // Expiry is per contract, so the overview evaluates lanes without an expiry (no expiry-day override shown here).
  const lanes: LaneCard[] = (Object.keys(LANE_CONFIG) as LaneId[]).map((lane) => {
    const s = laneStatus(lane, now, null);
    return {
      lane,
      state: s.state,
      msUntilLastEntry: s.msUntilLastEntry,
      msUntilClose: s.msUntilClose,
      nextScanAt: s.nextScanAt,
      whenToCheck: whenToCheck(lane),
      versionBadge: versionBadge(lane, now),
    };
  });
  const scans = lanes.map((l) => l.nextScanAt).filter((x): x is string => x !== null).sort();
  return {
    generatedAt: now.toISOString(),
    lanes,
    openPositions: input.openPositions,
    readiness: input.readiness,
    alertHealth: "NOT_INSTRUMENTED",
    nextScanAt: scans[0] ?? null,
  };
}
