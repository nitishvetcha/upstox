// Strategy Lab presentation: labels, badges, the profile filter and the chart model. Pure, so server pages and the
// client chart share one implementation. Chart prices are the underlying's; the option premium stays in text.
import type { Candle } from "../types.ts";
import { numText } from "../displayNumbers.ts";
import { istMinute, runningVwap } from "./bars.ts";
import { ENTRY_CUTOFF_MIN } from "./candle5m.ts";
import { PULLBACK_TO_MIN as PULLBACK_ENTRY_CUTOFF_MIN } from "./pullback5m.ts";
import {
  isExecV1Record, isLabProfile, LAB_PER_TRADE_RISK, LAB_RULES, LAB_SINGLE_LOT_RISK, profileOf,
  type LabPatternName, type LabProfile, type LabSizing, type StrategyProfile,
} from "./profiles.ts";
import type { ScoreBreakdown } from "./scoring.ts";
import { REGIME_CODES, REGIME_LABEL, type RegimeCode } from "./candleRegime.ts";
import type { PaperOpportunity } from "../services/paperOpportunityStore.ts";
import type { LabBarReadiness, StockLaneScan } from "./scanStatus.ts";
import { istToday } from "../time.ts";

// A working lab setup for /opportunities: raised today (IST) and still holding a linked open paper trade.
// The options runner is held overnight, so an open runner stays a working setup on later days until its exit.
export function isWorkingLabSetup(opp: PaperOpportunity, today: string): boolean {
  if (opp.status !== "OPEN" || !opp.openedPaperTradeId) return false;
  return profileOf(opp) === "lab-options-runner" || istToday(new Date(opp.createdAt)) === today;
}

// Today's lab setups that are no longer working: closed by an exit, or never opened (watch or refused).
export function isLabSessionActivity(opp: PaperOpportunity, today: string): boolean {
  return istToday(new Date(opp.createdAt)) === today && !isWorkingLabSetup(opp, today);
}

// The last completed bar per lane and what it showed: "Latest check: NIFTY 5m 10:40 bar no breakout (vol 0.8x, RSI 51, EMA9<EMA21) · ..."
export function latestCheckLine(rows: LabBarReadiness[]): string {
  if (rows.length === 0) return "Latest check: no lab scan yet in this process";
  const parts = rows.map((r) => {
    if (!r.latest) return r.blocker ? `${r.index} ${laneLabel(r)} ✗ ${r.blocker}` : `${r.index} ${laneLabel(r)} no completed bar yet`;
    const { barTime, outcome, volRatio, rsi, trend, gates } = r.latest;
    const detail = [volRatio === null ? "vol n/a" : `vol ${volRatio.toFixed(1)}x`, rsi === null ? null : `RSI ${Math.round(rsi)}`, trend]
      .filter((d): d is string => d !== null)
      .join(", ");
    // Gate counts list only the gates that rejected something, so a quiet bar stays one short line.
    const rejects = gates ? Object.entries(gates).filter(([, n]) => n > 0).map(([k, n]) => `${k} ${n}`).join(", ") : "";
    return `${r.index} ${laneLabel(r)} ${barTime} bar ${outcome} (${detail})${rejects ? ` · rejects: ${rejects}` : ""}`;
  });
  return `Latest check: ${parts.join(" · ")}`;
}

// Header line for the lanes: "Bars ready: NIFTY 5m ✓ 2m ✓ · BANKNIFTY 5m ✓ 2m ✓", or the blocker that held one lane back.
// The lane's short name when the row carries one, else its timeframe (rows built without a lane keep the old text).
const laneLabel = (r: { timeframe: string; lane?: string }) => (r.lane && SHORT_PROFILE[r.lane as LabProfile]) || r.timeframe;

export function barReadinessLine(rows: LabBarReadiness[]): string {
  if (rows.length === 0) return "Bars: no live lab scan yet in this process";
  const byIndex = new Map<string, string[]>();
  for (const r of rows) byIndex.set(r.index, [...(byIndex.get(r.index) ?? []), r.blocker ? `${laneLabel(r)} ✗ ${r.blocker}` : `${laneLabel(r)} ✓`]);
  return `Bars ready: ${[...byIndex].map(([index, parts]) => `${index} ${parts.join(" ")}`).join(" · ")}`;
}

// Gate keys each lab lane counts (candle5m.ts CandleGates, runner.ts RunnerGates) in the order the bar shows them.
const LANE_GATES: Partial<Record<StrategyProfile, string[]>> = {
  "lab-candle-5m": ["no_daily_ctx", "or_width", "htf_15m", "rvol_gate", "score_gate", "no_pullback"],
  "lab-options-runner": ["trend", "rsi", "volume", "strong_close", "prior_break", "day_range", "htf_15m"],
};
const GATE_LABEL: Record<string, string> = {
  no_daily_ctx: "Daily Context", or_width: "OR Width", htf_15m: "15m Trend", rvol_gate: "RVOL", score_gate: "Score", no_pullback: "Pullback",
  trend: "Trend", rsi: "RSI", volume: "Volume", strong_close: "Close", prior_break: "Prior High/Low", day_range: "Day Range",
};

// "Why 0 setups right now": the last scan time, then one line per lane and index with each gate's rejections so far today.
// `regime` is today's 5M Candle regime tally (regimeLog.ts): one line when any gate has rejected a signal.
export function whyNoSetupLines(
  rows: LabBarReadiness[], lastScanAt: string | null, lanes: ReadonlyArray<StrategyProfile>, regime?: Record<RegimeCode, number>,
): string[] {
  const last = lastScanAt ? `${hhmm(istMinute(lastScanAt))} IST` : "not yet on this server";
  const lines = [`Why 0 setups right now · last scan ${last}`];
  for (const r of rows) {
    if (!r.lane || !lanes.includes(r.lane as StrategyProfile)) continue;
    const keys = LANE_GATES[r.lane as StrategyProfile] ?? [];
    const head = `${SHORT_PROFILE[r.lane as LabProfile]} ${r.index}`;
    if (!r.latest?.gates) {
      // Lanes without per-gate counts (confluence, focused ORB, stocks) show their last bar's outcome instead.
      if (r.blocker) lines.push(`${head}: ✗ ${r.blocker}`);
      else if (r.latest) lines.push(`${head}: ${r.latest.barTime} ${r.latest.outcome}`);
      else lines.push(`${head}: no bar scanned yet`);
      continue;
    }
    const counts = keys.map((k) => `${GATE_LABEL[k] ?? k} ${r.latest?.gates?.[k] ?? 0}`);
    lines.push(`${head}: ${counts.join(" · ")}`);
  }
  const regimeText = regimeLine(regime);
  if (regimeText && lanes.includes("lab-candle-5m")) lines.push(regimeText);
  return lines;
}

// Shown on the 5m Candle lane: the lane is research, not an approved strategy. Its OOS read did not clear the approval bar.
export const CANDLE_LANE_STATUS = "5m Candle Lab: EXPERIMENTAL · PAPER-ONLY · simulated fills, no real orders · not approved for live use";

// "Regime rejects today: VIX above 18 2 · midday 11:00–12:30 5 …", or null when nothing has been rejected or passed open.
export function regimeLine(regime: Partial<Record<RegimeCode, number>> | undefined): string | null {
  if (!regime) return null;
  const parts = REGIME_CODES.filter((c) => (regime[c] ?? 0) > 0).map((c) => `${REGIME_LABEL[c]} ${regime[c]}`);
  return parts.length ? `5M CANDLE regime today: ${parts.join(" · ")}` : null;
}

const STOCK_GATE_LABEL: Record<string, string> = {
  no_volume: "No volume", rvol: "RVOL", warmup: "Warm-up", body: "Body", level: "Level", trend: "Trend", rsi: "RSI",
  htf_15m: "15m Trend", nifty: "NIFTY align", score: "Score", size: "Size",
};

// Research/Shadow line for the Stocks Intraday lane: the last cycle's scanned count, candidates and per-gate rejections.
export function stockLaneStatusText(s: StockLaneScan | null): string {
  if (!s) return "Stocks Intraday: no scan yet on this server";
  const time = `${hhmm(istMinute(s.at))} IST`;
  if (s.blocked && !s.gates) return `Stocks Intraday scan ${time} did not run: ${s.blocked}`;
  const rejects = Object.entries(s.gates ?? {}).filter(([, n]) => n > 0).map(([k, n]) => `${STOCK_GATE_LABEL[k] ?? k} ${n}`);
  const partial = s.blocked ? ` (${s.blocked})` : "";
  return `Stocks Intraday scan ${time}${partial}: ${s.scanned} stocks · ${s.candidates} candidates · rejects: ${rejects.length ? rejects.join(" · ") : "none"}`;
}

export const PATTERN_LABEL: Record<LabPatternName, string> = {
  ORB_5M_BREAKOUT: "ORB Breakout",
  VWAP_ENGULFING_5M: "VWAP Engulfing",
  INSIDE_BAR_5M_BREAKOUT: "Inside-Bar Breakout",
  MOMENTUM_SWING_2M: "Momentum Breakout (retired)",
  VWAP_RECLAIM_2M: "VWAP Reclaim (retired)",
  PULLBACK_5M_TREND: "Trend Pullback",
  AFTERNOON_TREND_5M: "Afternoon Trend",
  CONFLUENCE_PDH_PDL: "PDH/PDL Confluence",
};

const SHORT_PROFILE: Record<LabProfile, string> = {
  "lab-candle-5m": "5m Candle", "lab-scalp-2m": "5m Pullback", "lab-options-runner": "Option Runner", "lab-stocks-intraday": "Stocks Intraday",
  "lab-focused-nifty-orb": "Focused NIFTY ORB", "lab-nifty-confluence": "NIFTY Confluence",
};

export type ProfileFilter = "all" | StrategyProfile;

// Every value the filter accepts. The bar shows PRIMARY_PROFILE_FILTERS; the research lanes sit in a collapsed section.
export const PROFILE_FILTERS: ReadonlyArray<{ value: ProfileFilter; label: string }> = [
  { value: "all", label: "All Active" },
  { value: "exec-v1", label: "Exec-V1" },
  { value: "lab-candle-5m", label: LAB_RULES["lab-candle-5m"].label },
  { value: "lab-scalp-2m", label: LAB_RULES["lab-scalp-2m"].label },
  { value: "lab-options-runner", label: LAB_RULES["lab-options-runner"].label },
  { value: "lab-stocks-intraday", label: LAB_RULES["lab-stocks-intraday"].label },
  { value: "lab-focused-nifty-orb", label: "Focused NIFTY ORB" },
  { value: "lab-nifty-confluence", label: "NIFTY Confluence" },
];
export const PRIMARY_PROFILE_FILTERS: ReadonlyArray<ProfileFilter> = ["all", "exec-v1", "lab-candle-5m", "lab-options-runner", "lab-focused-nifty-orb", "lab-nifty-confluence"];
export const RESEARCH_PROFILE_FILTERS: ReadonlyArray<ProfileFilter> = ["lab-scalp-2m", "lab-stocks-intraday"];
// The lanes the All Active view shows: live-enabled and not negative-expectancy.
export const ALL_ACTIVE_LANES: ReadonlyArray<StrategyProfile> = ["lab-candle-5m", "lab-options-runner", "lab-focused-nifty-orb", "lab-nifty-confluence"];

// exec-v1 is the global default (paper APIs and the journal depend on it). /opportunities passes its own fallback of "all".
export const DEFAULT_PROFILE_FILTER: ProfileFilter = "exec-v1";

export function parseProfileFilter(raw: string | string[] | undefined, fallback: ProfileFilter = DEFAULT_PROFILE_FILTER): ProfileFilter {
  const value = Array.isArray(raw) ? raw[0] : raw;
  return PROFILE_FILTERS.some((f) => f.value === value) ? (value as ProfileFilter) : fallback;
}

export function matchesProfileFilter(record: { strategyProfile?: StrategyProfile | null; strategy?: string | null; instrumentType?: string | null }, filter: ProfileFilter): boolean {
  if (filter === "exec-v1") return isExecV1Record(record);
  return filter === "all" || profileOf(record) === filter;
}

// "5m Candle · VWAP Engulfing" for a lab record; null for exec-v1, which carries no badge.
export function recordBadge(record: {
  strategyProfile?: StrategyProfile | null;
  labMeta?: { patternName: LabPatternName } | null;
}): string | null {
  const profile = profileOf(record);
  if (!isLabProfile(profile)) return null;
  if (profile === "lab-focused-nifty-orb") return "FOCUSED NIFTY ORB";
  if (profile === "lab-nifty-confluence") return "NIFTY CONFLUENCE";
  const pattern = record.labMeta?.patternName;
  return pattern ? `${SHORT_PROFILE[profile]} · ${PATTERN_LABEL[pattern]}` : SHORT_PROFILE[profile];
}

export { LAB_PER_TRADE_RISK };

const inr = (n: number) => `₹${Math.round(n).toLocaleString("en-IN")}`;

// The second line under an instrument on the paper-trading screen. A cash stock has no strike or option type: it shows its
// exchange, never "0 CE". An option shows its strike and side; a record without a leg shows its strategy.
export function instrumentDetail(trade: { instrumentType?: "OPTION" | "STOCK"; legs?: { strike: number; type: string }[]; strategy: string }): string {
  if (trade.instrumentType === "STOCK") return "EQ · NSE";
  const leg = trade.legs?.[0];
  return leg && leg.strike > 0 ? `${numText(leg.strike, 0)} ${leg.type}` : trade.strategy;
}

// Minutes after midnight as HH:MM.
const hhmm = (minute: number) => `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;

// "2 lots · qty 130 · risk ₹4,870 of ₹5,000"; a lone lot over the budget says it used the ₹7,500 floor. Null: predates sizing.
export function sizingText(sizing: LabSizing | null | undefined): string {
  if (!sizing) return "Sizing not recorded";
  if (sizing.lots < 1) return `No whole lot fits ${inr(LAB_PER_TRADE_RISK)}: one lot risks ${inr(sizing.oneLotRiskRupees)}`;
  const lots = `${sizing.lots} lot${sizing.lots === 1 ? "" : "s"} · qty ${sizing.quantity}`;
  if (sizing.riskRupees > LAB_PER_TRADE_RISK) return `${lots} · risk ${inr(sizing.riskRupees)} (one-lot floor, max ${inr(LAB_SINGLE_LOT_RISK)})`;
  return `${lots} · risk ${inr(sizing.riskRupees)} of ${inr(LAB_PER_TRADE_RISK)}`;
}

// "Grade A · 83/100"; null for an ungraded record (exec-v1, or a lab record that predates scoring).
export function gradeText(score: number | null | undefined, grade: string | null | undefined): string | null {
  if (!grade || grade === "UNGRADED" || grade === "REJECT" || typeof score !== "number" || !Number.isFinite(score)) return null;
  return `Grade ${grade} · ${Math.round(score)}/100`;
}

// "Trend 25 · Vol 21 · Struct 22 · RSI 15 · Exec 10"; null when the record has no breakdown.
export function breakdownText(b: ScoreBreakdown | null | undefined): string | null {
  if (!b) return null;
  return `Trend ${b.trend} · Vol ${b.volume} · Struct ${b.structure} · RSI ${b.rsi} · Exec ${b.execution}`;
}

export const CANDLE_ENTRY_CUTOFF_TEXT =`${hhmm(ENTRY_CUTOFF_MIN)} IST`;

// Shown on the 5m section after the 13:30 IST entry cutoff, so a quiet 5m section never looks broken.
export function candleCutoffNote(now: Date): string | null {
  return istMinute(now.toISOString()) >= ENTRY_CUTOFF_MIN
    ? `New 5m entries paused after ${CANDLE_ENTRY_CUTOFF_TEXT} — active trades still managed until 15:15 IST`
    : null;
}

// One line at the top of the lab section: when the scanner last ran and until when each profile takes new entries.
// A scan restored from an earlier session (scanSnapshot.ts) carries its IST date, so it never reads as today's.
export function scanStatusText(lastScanAt: string | null, now?: Date): string {
  const day = lastScanAt ? istToday(new Date(lastScanAt)) : null;
  const last = lastScanAt ? `${now && day !== istToday(now) ? `${day} ` : ""}${hhmm(istMinute(lastScanAt))} IST` : "not yet on this server";
  return `Last scan ${last} · Active until ${CANDLE_ENTRY_CUTOFF_TEXT} (5m candle) / ${hhmm(PULLBACK_ENTRY_CUTOFF_MIN)} IST (5m pullback)`;
}

export interface ChartModel {
  candles: { time: number; open: number; high: number; low: number; close: number }[];
  overlays: { name: string; color: string; data: { time: number; value: number }[] }[];
  marks: { time: number; side: "LONG" | "SHORT"; kind: "ENTRY"; text: string }[];
  levels: { price: number; color: string; title: string }[];
}

const COLORS = { vwap: "#f59e0b", orHigh: "#22c55e", orLow: "#ef4444", entry: "#60a5fa", stop: "#f87171", target: "#34d399" };
const toSeconds = (iso: string) => Math.floor(Date.parse(iso) / 1000);

// `bars` are the record's own completed bars, oldest first. VWAP is drawn only when the bars carry volume.
export function chartModel(
  meta: { bars: Candle[]; signalTime: string; orbHigh: number | null; orbLow: number | null; underlyingEntry: number; underlyingStop: number; underlyingTarget: number },
  side: "LONG" | "SHORT",
  markText: string,
): ChartModel {
  const vwap = meta.bars.flatMap((c, i) => {
    const v = runningVwap(meta.bars, i);
    return v === null ? [] : [{ time: toSeconds(c.timestamp), value: v }];
  });
  return {
    candles: meta.bars.map((c) => ({ time: toSeconds(c.timestamp), open: c.open, high: c.high, low: c.low, close: c.close })),
    overlays: vwap.length > 0 ? [{ name: "VWAP", color: COLORS.vwap, data: vwap }] : [],
    marks: [{ time: toSeconds(meta.signalTime), side, kind: "ENTRY", text: markText }],
    levels: [
      ...(meta.orbHigh === null ? [] : [{ price: meta.orbHigh, color: COLORS.orHigh, title: "OR high" }]),
      ...(meta.orbLow === null ? [] : [{ price: meta.orbLow, color: COLORS.orLow, title: "OR low" }]),
      { price: meta.underlyingEntry, color: COLORS.entry, title: "Entry (underlying)" },
      { price: meta.underlyingStop, color: COLORS.stop, title: "Stop (underlying)" },
      { price: meta.underlyingTarget, color: COLORS.target, title: "T1 (underlying)" },
    ],
  };
}
