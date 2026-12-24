// Strategy Lab profiles. exec-v1 is the production strategy and the only profile a record without a `strategyProfile`
// belongs to. Lab profiles are paper-only research and must never enter exec-v1 readiness.
import type { Candle, StrategyName, UnderlyingId } from "../types.ts";
import { getRiskConfig, type RiskConfig } from "../services/risk/riskConfig.ts";
import type { LabGrade, ScoreBreakdown } from "./scoring.ts";

// Lab profiles use an isolated ₹5,00,000 paper equity baseline (1% = ₹5,000 max risk per trade) so 1-lot
// NIFTY (65 qty) and BANKNIFTY (30 qty) ATM entries open cleanly without relaxing exec-v1's ₹1,00,000 / 1% cap.
export const LAB_ACCOUNT_CAPITAL = 500_000;
// Per-trade risk budget (1%, ₹5,000). A lab trade may go up to LAB_SINGLE_LOT_RISK_PERCENT (1.5%, ₹7,500) only when not
// even one lot fits the budget, so an expensive index (BANKNIFTY) still paper-trades one lot. Never more than one lot.
export const LAB_PER_TRADE_RISK = LAB_ACCOUNT_CAPITAL * 0.01;
export const LAB_SINGLE_LOT_RISK_PERCENT = 1.5;
export const LAB_SINGLE_LOT_RISK = LAB_ACCOUNT_CAPITAL * (LAB_SINGLE_LOT_RISK_PERCENT / 100);

// lab-focused-nifty-orb: NIFTY-only ORB + VWAP lane (focusedNiftyOrb.ts). Scanned only when FOCUSED_NIFTY_ORB=on.
// lab-nifty-confluence: NIFTY-only PDH/PDL + OI unwinding + heavyweights lane (niftyConfluence.ts). Scanned only when
// CONFLUENCE_NIFTY_SCANNER=on. Paper forward-test under a pre-registered rule; see niftyConfluence.ts.
export const LAB_PROFILES = ["lab-candle-5m", "lab-scalp-2m", "lab-options-runner", "lab-stocks-intraday", "lab-focused-nifty-orb", "lab-nifty-confluence"] as const;
export type LabProfile = (typeof LAB_PROFILES)[number];
export type StrategyProfile = "exec-v1" | LabProfile;
// Profiles the live collector does not scan or auto-open. Their metadata and history stay loaded. lab-scalp-2m (5m Trend Pullback)
// lost in the backtest at commit d6980ae3: Net R -123.5 IS, -118.8 OOS, Net PF 0.85 / 0.77 at 0.35% spread.
export const LIVE_DISABLED_PROFILES: readonly LabProfile[] = ["lab-scalp-2m"];
export function isLiveLabProfile(profile: LabProfile): boolean {
  return !LIVE_DISABLED_PROFILES.includes(profile);
}
// Indices the Option Runner Lab scans; the candle labs keep all five. IS 2022–2024 at 1.0% spread (options-runner-multi,
// options-runner-new-indices): NIFTY PF 1.69, BANKNIFTY 1.69, FINNIFTY 2.57. SENSEX 0.54 and MIDCPNIFTY 0.81 were refuted.
export const RUNNER_LIVE_INDEXES: readonly UnderlyingId[] = ["nifty", "banknifty", "finnifty"];

// Names of stored records stay in the union after a pattern is retired (VWAP_ENGULFING_5M, MOMENTUM_SWING_2M, VWAP_RECLAIM_2M),
// so old journal rows still type-check and label.
export type LabPatternName =
  | "ORB_5M_BREAKOUT"
  | "VWAP_ENGULFING_5M"
  | "INSIDE_BAR_5M_BREAKOUT"
  | "MOMENTUM_SWING_2M"
  | "VWAP_RECLAIM_2M"
  | "PULLBACK_5M_TREND"
  | "AFTERNOON_TREND_5M"
  | "CONFLUENCE_PDH_PDL";

// The options runner: an afternoon continuation held overnight. It has no fixed Target 1 and no 15:15 square-off. Its exit
// is the runner stop, plus an expiry-day cutoff and a trading-day cap (see paperEngine intradayTimeExit).
export interface RunnerRules {
  // Three-stage premium stop (runner.ts runnerStop), all in R of the initial stop:
  breakevenR: number;          // stage 1: at +1R (+30%) the stop moves to entry
  stage2ArmR: number;          // stage 2: at +2.5R (+75%) the stop locks stage2LockPct above entry and trails stage2TrailPct below peak
  stage2LockPct: number;       // e.g. 0.35 = entry x 1.35
  stage2TrailPct: number;      // e.g. 0.22 = 22% below the peak mark
  stage3ArmR: number;          // stage 3: at +5R (+150%) the trail tightens to stage3TrailPct with a floor of entry x (1 + stage3FloorPct)
  stage3FloorPct: number;      // e.g. 1.0 = entry x 2.0
  stage3TrailPct: number;      // e.g. 0.15 = 15% below the peak mark, no upper target
  maxTradingDays: number;      // exit at 15:15 IST on the Nth trading day after entry, unless the stop has trailed above entry
  expiryCutoffMinute: number;  // exit at this IST minute on the contract's expiry day (14:30: no final-hour gamma)
  gapAdverseAtr: number;       // Day 2+ open this far against the position (in ATR) exits at the open
  entryFromMinute: number;     // afternoon entry window, IST minutes
  entryToMinute: number;
  zeroDteAfterMinute: number;  // no entry on expiry day at or after this minute (no time value to carry overnight)
}

// Every rule a lab profile runs on, in one place. Premium percentages apply to the option ask at entry.
// `breakevenR` is the R multiple at which the premium stop moves to entry (null: no trail).
export interface LabRules {
  label: string;
  timeframe: "5m" | "2m";
  barMinutes: number;
  stopPct: number;
  targetPct: number;
  breakevenR: number | null;
  trailPct: number;
  timeExitMinutes: number; // the hold limit used when the lane's exit mode is TIMED
  timeExitReason: "TIME_EXIT_25M" | "TIME_EXIT_45M";
  maxSpreadOfLtp: number | null; // bid-ask gap as a fraction of LTP; null: only the shared execution filters apply
  strategyName: StrategyName;
  runner: RunnerRules | null;    // set only for the overnight runner; its exit rules replace the intraday ones
}

export const LAB_RULES: Record<LabProfile, LabRules> = {
  "lab-candle-5m": {
    label: "5m Candle Lab",
    timeframe: "5m",
    barMinutes: 5,
    stopPct: 0.25,
    targetPct: 0.375, // 1.5R on a 25% stop
    breakevenR: 1,
    trailPct: 0.15, // once armed, the stop trails this far below the peak mark (never below entry)
    timeExitMinutes: 25,
    timeExitReason: "TIME_EXIT_25M",
    maxSpreadOfLtp: null,
    strategyName: "Lab Candle 5m ORB",
    runner: null,
  },
  // The profile id stays lab-scalp-2m so stored records and the ledger keep their lane. Since 2026-12-08 it is a 5-minute
  // trend pullback (pullback5m.ts): the 2-minute breakout rule had a 21.7% resolved hit rate against a 36% breakeven.
  "lab-scalp-2m": {
    label: "5m Trend Pullback Lab",
    timeframe: "5m",
    barMinutes: 5,
    stopPct: 0.20,          // -20% premium stop (1.5 ATR underlying cap)
    targetPct: 0.40,        // +40% = 2.0R
    breakevenR: 1,          // stop to entry at +1R (+20%)
    trailPct: 0.12,         // then trails 12% below the peak
    timeExitMinutes: 45,
    timeExitReason: "TIME_EXIT_45M",
    maxSpreadOfLtp: 0.008,
    strategyName: "Lab 5m Trend Pullback",
    runner: null,
  },
  "lab-stocks-intraday": {
    label: "Stocks Intraday Lab",
    timeframe: "5m",
    barMinutes: 5,
    stopPct: 0.012,         // stock stop cap (1.2%); the live stop is 1.0 x ATR(14) inside it (stocks.ts)
    targetPct: 0.0216,      // T1 = 1.8R on the 1.2% cap (stocks.ts STOCK_T1_R)
    breakevenR: 1,          // stop to entry at +1R
    trailPct: 0,            // trails 0.8 x ATR behind the peak from +1.3R (stocks.ts), not a percentage
    timeExitMinutes: 0,     // unused: the lane is UNTIMED and squares off at 15:15 IST
    timeExitReason: "TIME_EXIT_25M",
    maxSpreadOfLtp: null,
    strategyName: "Lab Stocks Intraday",
    runner: null,
  },
  "lab-options-runner": {
    label: "Option Runner Lab",
    timeframe: "5m",
    barMinutes: 5,
    stopPct: 0.30,          // premium stop: entry x 0.70
    targetPct: 0.60,        // display anchor only (2R): the runner has no fixed Target 1 and the engine never takes one
    breakevenR: 1,
    trailPct: 0.22,         // = runner.stage2TrailPct; the live stop is runnerStop (22% then 15%), not this field
    timeExitMinutes: 0,     // unused: the runner has no intraday hold limit (LAB_EXIT_MODE UNTIMED)
    timeExitReason: "TIME_EXIT_25M",
    maxSpreadOfLtp: 0.008,
    strategyName: "Lab Options Runner",
    runner: {
      breakevenR: 1,
      stage2ArmR: 2.5,
      stage2LockPct: 0.35,
      stage2TrailPct: 0.22,
      stage3ArmR: 5,
      stage3FloorPct: 1.0,
      stage3TrailPct: 0.15,
      maxTradingDays: 2,           // overnight cap; lifted only while the stop has trailed above entry (runner.ts)
      expiryCutoffMinute: 14 * 60 + 30,
      gapAdverseAtr: 1.0,
      entryFromMinute: 13 * 60 + 30,
      entryToMinute: 15 * 60 + 10,
      zeroDteAfterMinute: 14 * 60 + 30,
    },
  },
  // Stop is at most 20% of the entry premium and the target is 2R on that stop. The breakout-candle stop is set at collection
  // (focusedNiftyOrb.ts) and re-based on the fresh entry at open (paperOpportunityOpenFlow.ts).
  "lab-focused-nifty-orb": {
    label: "Focused NIFTY ORB Lab",
    timeframe: "5m",
    barMinutes: 5,
    stopPct: 0.20,
    targetPct: 0.40,
    breakevenR: null,
    trailPct: 0,
    timeExitMinutes: 0, // unused: UNTIMED
    timeExitReason: "TIME_EXIT_25M",
    maxSpreadOfLtp: null,
    strategyName: "Focused NIFTY ORB",
    runner: null,
  },
  // Fixed points, not percentages: the stop is entry - 20 and the target entry + 30 on the option premium, set at collection and
  // re-based on the fresh entry at open (paperOpportunityOpenFlow.ts). The percentages below are display only.
  "lab-nifty-confluence": {
    label: "NIFTY Confluence Scanner",
    timeframe: "5m",
    barMinutes: 5,
    stopPct: 0.20,
    targetPct: 0.30,
    breakevenR: null,
    trailPct: 0,
    timeExitMinutes: 0, // unused: UNTIMED
    timeExitReason: "TIME_EXIT_25M",
    maxSpreadOfLtp: null,
    strategyName: "Confluence NIFTY Scanner",
    runner: null,
  },
};

// Fixed-point stop and target for the confluence lane, and its own paper capital (the user-set ₹25,000, not ACCOUNT_CAPITAL).
export const CONFLUENCE_STOP_POINTS = 20;
export const CONFLUENCE_TARGET_POINTS = 30;
export const CONFLUENCE_MIN_PREMIUM = 30; // entry at or below this is skipped: a −20 stop would take most of a deep-decayed premium
export const CONFLUENCE_ACCOUNT_CAPITAL = 25_000;

// Lanes whose exits are the fixed stop and target plus the EOD square-off only: no profit-lock, momentum-fade or breakeven
// exits (paperEngine.ts skips the post-entry manager for these).
export const FIXED_EXIT_LAB_PROFILES: readonly LabProfile[] = ["lab-focused-nifty-orb", "lab-nifty-confluence"];

// Exit mode per lane, chosen by the A/B backtest (see scripts/lab-backtest.ts). TIMED: the hold limit below applies.
// UNTIMED: no hold limit; a trade exits only on stop, target, trailing stop or the 15:15 IST square-off.
export type LabExitMode = "TIMED" | "UNTIMED";
export const LAB_EXIT_MODE: Record<LabProfile, LabExitMode> = {
  // Backtest 2026-12-08: candle UNTIMED wins PF and gross R on full and 2026; scalp splits PF vs gross R, so TIMED stays.
  "lab-candle-5m": "UNTIMED",
  "lab-scalp-2m": "TIMED",
  // The runner has no intraday hold limit: its overnight exit is in intradayTimeExit.
  "lab-options-runner": "UNTIMED",
  "lab-stocks-intraday": "UNTIMED",
  "lab-focused-nifty-orb": "UNTIMED",
  "lab-nifty-confluence": "UNTIMED",
};

// The hold limit for a lab lane, or null when the lane is untimed. Minutes run from the trade's entry timestamp.
export function labTimeExit(profile: LabProfile): { minutes: number; reason: "TIME_EXIT_25M" | "TIME_EXIT_45M" } | null {
  if (LAB_EXIT_MODE[profile] === "UNTIMED") return null;
  return { minutes: LAB_RULES[profile].timeExitMinutes, reason: LAB_RULES[profile].timeExitReason };
}

// Target 1 in R units of the premium stop.
export function targetRFor(profile: LabProfile): number {
  return LAB_RULES[profile].targetPct / LAB_RULES[profile].stopPct;
}

// A signal bar must have closed within this window: one bar plus a minute of slack for the cycle cadence.
export function labSignalMaxAgeMs(profile: LabProfile): number {
  return (LAB_RULES[profile].barMinutes + 1) * 60_000;
}

// One line a reader can scan on the readiness and journal screens.
export function labRuleSummary(profile: LabProfile): string {
  const r = LAB_RULES[profile];
  const pct = (v: number) => `${Math.round(v * 1000) / 10}%`;
  if (r.runner) {
    const u = r.runner;
    return [
      `${r.timeframe} bars 13:30–15:10 IST`,
      `stop -${pct(r.stopPct)}`,
      "no fixed T1",
      `stop to entry at +${pct(u.breakevenR * r.stopPct)}, +${pct(u.stage2LockPct)} lock at +${pct(u.stage2ArmR * r.stopPct)} (trail ${pct(u.stage2TrailPct)}), trail ${pct(u.stage3TrailPct)} from +${pct(u.stage3ArmR * r.stopPct)} (floor ${u.stage3FloorPct + 1}x entry)`,
      `overnight to expiry (14:30) or ${u.maxTradingDays} trading days (longer while the stop trails above entry)`,
      `gap exit: day 2+ open ${u.gapAdverseAtr}x ATR against`,
      `spread <= ${pct(r.maxSpreadOfLtp ?? 0)} of LTP`,
    ].join(" · ");
  }
  if (profile === "lab-stocks-intraday") {
    return [
      "5m bars 09:30–10:45 IST (morning opening-range window)",
      "RVOL ≥ 2.2x, 15m and 5m EMA9 > EMA21 > VWAP (short: inverse), RSI 58–74 (short 26–42), body ≥ 70%, A+ only",
      "NIFTY 50 aligned to VWAP",
      "stop 1.0x ATR(14), capped 1.2%; qty × stop ≤ ₹5,000",
      "T1 +1.8R, stop to entry at +1R, trail 0.8x ATR from +1.3R",
      "square-off 15:15 IST",
    ].join(" · ");
  }
  const parts = [
    `${r.timeframe} bars`,
    `stop -${pct(r.stopPct)}`,
    `T1 +${pct(r.targetPct)} (${Math.round(targetRFor(profile) * 100) / 100}R)`,
    r.breakevenR === null ? "no trail" : `stop to entry at +${r.breakevenR}R, then trails ${pct(r.trailPct)} below peak`,
    labTimeExit(profile) ? `time exit ${r.timeExitMinutes}m` : "no time exit",
  ];
  if (r.maxSpreadOfLtp !== null) parts.push(`spread <= ${pct(r.maxSpreadOfLtp)} of LTP`);
  return parts.join(" · ");
}

export interface LabSignal {
  profile: LabProfile;
  date: string;                       // IST session date, YYYY-MM-DD
  direction: "LONG" | "SHORT";
  kind: "OR_BREAKOUT" | "ENGULF_VWAP" | "INSIDE_BAR_BREAK" | "MICRO_SWING_BREAK" | "VWAP_RECLAIM" | "TREND_PULLBACK" | "AFTERNOON_BREAK";
  patternName: LabPatternName;
  signalTime: string;                 // open time of the bar that produced the signal
  entry: number;                      // bar close (underlying scale)
  stop: number;                       // structural stop: signal bar (or pair) low/high (underlying scale)
  vwap: number | null;                // session VWAP at the signal bar; null without volume
  orbHigh: number | null;             // 5m opening range, 5m profile only
  orbLow: number | null;
  reasons?: string[];                 // chart qualities the setup passed, e.g. "EMA9>EMA21", "RSI 61"
  score?: number;                     // conviction 0-100 (scanner stage: execution not yet known)
  grade?: LabGrade;
  scoreBreakdown?: ScoreBreakdown;
}

// Position sizing planned at signal time with the lab's ₹5,00,000 / 1% rule, before the fill re-check at open.
// `oneLotRiskRupees` is set even when no lot fits, so the card can say why.
export interface LabSizing {
  lots: number;
  quantity: number;
  lotSize: number;
  riskRupees: number;             // total planned risk for `lots`; 0 when no lot fits
  oneLotRiskRupees: number;       // stop loss on one lot, net of costs
  status: string;                 // SIZED | ZERO_LOTS | UNCONFIGURED | PORTFOLIO_CONSTRAINED
}

// Recorded on each lab opportunity so the journal can draw the signal. Every price is on the underlying scale, the same
// scale as `bars`. The trade's own Entry, Stop and Target 1 are option premium (see the opportunity's entry/stop/target1).
export interface LabOpportunityMeta {
  timeframe: "5m" | "2m";
  patternName: LabPatternName;
  signalTime: string;
  bars: Candle[];                     // completed bars up to and including the signal bar, oldest first, capped
  vwap: number | null;
  orbHigh: number | null;
  orbLow: number | null;
  underlyingEntry: number;
  underlyingStop: number;
  underlyingTarget: number;           // entry + targetR x risk on the underlying (1.5R candle, 2R pullback)
  volumeSource: "FUTURES" | "NONE";   // index spot carries no volume: the futures contract supplies it
  sizing?: LabSizing | null;          // absent on records written before sizing was stored
  scoreBreakdown?: ScoreBreakdown;    // the five conviction parts; the opportunity's score and grade sum them
  confluence?: ConfluenceMeta;        // lab-nifty-confluence only: the layer readings at the moment of entry
}

// What the NIFTY Confluence scanner saw when it triggered. Every field is a reading, not a verdict.
export interface ConfluenceMeta {
  direction: "CE" | "PE";
  strike: number;
  expiry: string;                     // the contract traded (the next expiry after a 13:30 roll)
  rolledToNextExpiry: boolean;
  expiryTag: "0-DTE" | null;          // informational only: 0-DTE entries before 13:30 are allowed
  breakLevel: number;                 // previous day high (CE) or low (PE) that the 5m close broke
  previousClose: number;
  volumeRatio: number;                // signal bar futures volume / prior 10-bar average
  bodyShare: number;                  // signal bar body as a share of its range
  oiWindowMinutes: number;            // rolling OI window (15)
  oiSpanMinutes: number;              // how much OI history existed when the scanner decided
  ceOiChangePct: number | null;       // change of the ATM call OI over the window
  peOiChangePct: number | null;       // change of the ATM put OI over the window
  distinctOiTicks: number;            // OI changes seen inside the window (cadence check)
  heavyweightGreen: number;           // heavyweights above (CE) or below (PE) previous close, of 5
  heavyweightTotal: number;
}

// Ledger trades opened by openLabStockTrade before 2026-12-10 carry no profile: their strategy names the lane.
export function profileOf(record: { strategyProfile?: StrategyProfile | null; strategy?: string | null }): StrategyProfile {
  return record.strategyProfile ?? (record.strategy === "Lab Stocks Intraday" ? "lab-stocks-intraday" : "exec-v1");
}

// Exec-V1 is verified index and commodity options only. Cash equity records without a lab profile (the stock-engine
// opportunities and the Swing-V1 Mode B ₹10k delivery trades) belong to no Exec-V1 view or readiness count.
export function isExecV1Record(record: { strategyProfile?: StrategyProfile | null; strategy?: string | null; instrumentType?: string | null }): boolean {
  return profileOf(record) === "exec-v1" && record.instrumentType !== "STOCK" && record.strategy !== "Swing-V1 Mode B";
}

export function labRiskOverride(
  profile: StrategyProfile | null | undefined,
  baseOverride?: Partial<RiskConfig>,
): Partial<RiskConfig> | undefined {
  if (!isLabProfile(profile)) return baseOverride;
  if (profile === "lab-nifty-confluence") {
    // One lot on its own ₹25,000 paper capital. The per-trade risk cap is not a gate here: the −20 point stop is the risk, and
    // the outlay is checked at collection (niftyConfluence.ts). One position at a time, open risk uncapped for this lane.
    return {
      ...baseOverride,
      accountCapital: CONFLUENCE_ACCOUNT_CAPITAL,
      singleLotRiskPercent: 100,
      maxPositionValuePercent: 100, // one lot may use the lane's full capital: the default 20% is less than one ATM lot
      maxLotsPerTrade: 1,
      blockExtremeEventRisk: false,
      maxConcurrentPositions: 1,
      maxOpenRiskPercent: 100,
    };
  }
  if (profile === "lab-focused-nifty-orb") {
    // Sized on the configured paper capital (ACCOUNT_CAPITAL) at exactly one lot. The rupee stop-loss cap is a warning tag
    // (focusedNiftyOrb.ts), so singleLotRiskPercent is 100: one lot always fits the risk check. Outlay is gated at collection.
    const risk = getRiskConfig();
    return {
      ...baseOverride,
      accountCapital: risk.accountCapital,
      riskPerTradePercent: risk.riskPerTradePercent,
      singleLotRiskPercent: 100,
      maxPositionValuePercent: 100, // one lot may use the lane's full capital: the default 20% is less than one ATM lot
      maxLotsPerTrade: 1,
      blockExtremeEventRisk: false,
      // Open-risk cap off for this lane: a 1-lot stop (about ₹2,600 on ₹25k) would fail the default 3% cap before any trade
      // opened, so the stop cost is a warning and the lane's exposure is bounded by its own breaker and one open per index.
      maxConcurrentPositions: 2,
      maxOpenRiskPercent: 100,
    };
  }
  return {
    ...baseOverride,
    accountCapital: LAB_ACCOUNT_CAPITAL,
    // Pinned, not env-driven: RISK_PER_TRADE_PERCENT must never change the lab's ₹5,000 per-trade risk.
    riskPerTradePercent: 1,
    singleLotRiskPercent: LAB_SINGLE_LOT_RISK_PERCENT,
    // Lab keeps trading on EXTREME event days; the opportunity is tagged instead (collector.ts). exec-v1 still blocks.
    blockExtremeEventRisk: false,
    // Up to 6 open lab positions, each at most 1% (₹5,000) of the lab capital: open risk can reach 6%. The overnight runner
    // is capped at 4 (4%), since its trades stay open for days.
    maxConcurrentPositions: profile === "lab-options-runner" ? 4 : profile === "lab-stocks-intraday" ? 5 : 6,
    maxOpenRiskPercent: profile === "lab-options-runner" ? 4 : profile === "lab-stocks-intraday" ? 5 : 6,
  };
}

// Lot sizes used only when the option contract metadata carries none (sizing rejects an unknown lot). Contract metadata
// is always preferred. SENSEX's lot changes on the Jan-2027 cycle, so its fallback depends on the expiry.
export function labFallbackLotSize(index: UnderlyingId, expiry: string | null): number | null {
  switch (index) {
    case "nifty": return 65;
    case "banknifty": return 30;
    case "finnifty": return 60;
    case "midcpnifty": return 120;
    case "sensex": return expiry !== null && expiry >= "2027-01" ? 25 : 20;
    default: return null;
  }
}

export function isLabProfile(value: unknown): value is LabProfile {
  return (LAB_PROFILES as readonly unknown[]).includes(value);
}
