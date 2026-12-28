// Strategy Lab collector (pure, dependencies injected). For each live index it scans every lab profile's bars for fresh
// signals and records one lab opportunity per index, profile, direction and IST session. Only LIVE, completed bars count.
import type { Candle, OptionRow, Snapshot, UnderlyingId } from "../types.ts";
import type { PaperOpportunity } from "../services/paperOpportunityStore.ts";
import { createPaperOpportunity } from "../services/paperOpportunityMonitor.ts";
import { ACTIVE_FILTER_VERSION, isExpiryToday, laneEntryWindow, midSpreadPct } from "../services/executionFilters.ts";
import {
  appendConfluenceEvent, CONFLUENCE_NEXT_EXPIRY_FEED_MIN, CONFLUENCE_STRATEGY_VERSION, confluenceEnabled, confluenceStatusText, OiRing, runConfluenceCycle,
  type ConfluenceDecision, type ConfluenceSnapshot,
} from "./niftyConfluence.ts";
import { r2 } from "../paperMath.ts";
import { averageVolume, completedBars, istDate, runningVwap, SESSION_OPEN_MIN, sessionIndicators, type DailyContext } from "./bars.ts";
import { istMinutes, istToday } from "../time.ts";
import { scoreAtCreation } from "./scoring.ts";
import { emptyCandleGates, scanCandle5m } from "./candle5m.ts";
import { focusedNiftyOrbEnabled, focusedOrbSignals, FOCUSED_ORB_RR, FOCUSED_ORB_STRATEGY_VERSION, planFocusedOrb } from "./focusedNiftyOrb.ts";
import { getRiskConfig } from "../services/risk/riskConfig.ts";
import { scanPullback5m } from "./pullback5m.ts";
import { atmRow, buildLabAnalysis } from "./premium.ts";
import { emptyRunnerGates, runnerExpiryGate, runnerRvolAt, scanAfternoonRunner, tradingDaysAfter } from "./runner.ts";
import { contractObservation, type PremiumObservation } from "./premiumObservations.ts";
import { evaluateTradeRisk } from "../services/risk/riskService.ts";
import {
  isLiveLabProfile, LAB_PER_TRADE_RISK, LAB_PROFILES, LAB_RULES, LAB_SINGLE_LOT_RISK, labFallbackLotSize, labRiskOverride, labSignalMaxAgeMs, RUNNER_LIVE_INDEXES, targetRFor,
  type LabOpportunityMeta, type LabProfile, type LabSignal,
} from "./profiles.ts";
import { recordMomentum } from "./postEntryManager.ts";
import { candleRegimeReject, REGIME_LABEL, type RegimeCode } from "./candleRegime.ts";
import { noteSpreadBlock, recordLabBarReadiness, recordLabScan, type LabBarReadiness, type LabLatestCheck } from "./scanStatus.ts";

export const LAB_LIVE_INDEXES: UnderlyingId[] = ["nifty", "banknifty", "finnifty", "midcpnifty", "sensex"];

// The contract lot when the option metadata has none. Sizing rejects an unknown lot, so the fallback keeps a lane sizable.
function withFallbackLot(index: UnderlyingId, snapshot: Snapshot): Snapshot {
  if (snapshot.lotSize && snapshot.lotSize > 0) return snapshot;
  return { ...snapshot, lotSize: labFallbackLotSize(index, snapshot.expiry) };
}

// The strike a lab signal trades. Walks ATM and up to three steps out of the money (higher strikes for a CE, lower for a PE)
// and takes the nearest one whose single lot fits the ₹5,000 budget. If none fits, the nearest that fits the ₹7,500 one-lot
// cap. If none fits either, ATM: the open then refuses it with its reason, so the skip is never silent.
export function pickLabStrike(snapshot: Snapshot, profile: LabProfile, direction: "LONG" | "SHORT", now: Date): OptionRow | null {
  const atm = atmRow(snapshot.chain, snapshot.spot);
  if (!atm) return null;
  const strikes = [...new Set(snapshot.chain.map((r) => r.strike))].sort((a, b) => a - b);
  const atmIndex = strikes.indexOf(atm.strike);
  const outward = direction === "LONG" ? 1 : -1;
  const candidates: OptionRow[] = [atm];
  // The runner is ATM first; one strike out of the money is its fallback (see below). Deeper OTM strikes decay too fast overnight.
  const maxSteps = profile === "lab-options-runner" ? 1 : 3;
  for (let step = 1; step <= maxSteps; step++) {
    const strike = strikes[atmIndex + outward * step];
    const row = strike === undefined ? undefined : snapshot.chain.find((r) => r.strike === strike);
    if (row) candidates.push(row);
  }
  const optionType = direction === "LONG" ? "CE" : "PE";
  const oneLotCost = (row: OptionRow): number | null => {
    const analysis = buildLabAnalysis(snapshot, { profile, direction, strike: row.strike, optionType }, now);
    if (!analysis.plan) return null;
    const sized = evaluateTradeRisk(analysis.plan, snapshot, {}, labRiskOverride(profile), now);
    return (sized.fixedCostsInr ?? 0) + (sized.netRiskPerLot ?? 0);
  };
  const costs = candidates.map((row) => ({ row, cost: oneLotCost(row) }));
  // The runner is locked to ATM: it takes one strike out of the money only when the ATM quote cannot be analysed.
  if (profile === "lab-options-runner" && costs[0]?.cost !== null) return atm;
  const nearestWithin = (limit: number) => costs.find((c) => c.cost !== null && c.cost <= limit)?.row ?? null;
  return nearestWithin(LAB_PER_TRADE_RISK) ?? nearestWithin(LAB_SINGLE_LOT_RISK) ?? atm;
}
// v3: lab exits gain the net-breakeven floor and the post-entry manager (postEntryManager.ts).
export const LAB_STRATEGY_VERSION = "lab/v3 (2026-12-10)";
// Bars kept on each opportunity for the journal chart: one full session of 5-minute bars is 75.
const CHART_BARS = 80;

// Same windows as the scanners: candle5m.ts and pullback5m.ts average 20 bars of volume. Used only for the latest-check line.
const VOLUME_LOOKBACK: Record<LabProfile, number> = { "lab-candle-5m": 20, "lab-scalp-2m": 20, "lab-options-runner": 20, "lab-stocks-intraday": 20, "lab-focused-nifty-orb": 20, "lab-nifty-confluence": 10 };
const NEEDS_DAILY_CONTEXT = new Set<LabProfile>(["lab-candle-5m", "lab-options-runner", "lab-nifty-confluence"]);
const NO_SIGNAL: Record<LabProfile, string> = {
  "lab-candle-5m": "no breakout", "lab-scalp-2m": "no trend pullback", "lab-options-runner": "no afternoon break", "lab-stocks-intraday": "no equity break",
  "lab-focused-nifty-orb": "no ORB + VWAP trigger", "lab-nifty-confluence": "no PDH/PDL break",
};
// Confluence state for this process: the OI ring (15 minutes) and the signal bars already decided. Lost on restart by design.
const confluenceRing = new OiRing();
const confluenceEvaluated = new Set<string>();

// The daily context (prior 3 sessions, ATR14) gates the candle and runner scanners. Null blocks them: see deps.dailyContext.
// `gates` is the per-gate rejection count for the latest scan, only for lanes that keep one.
const SCANNERS: Record<LabProfile, (session: Candle[], daily: DailyContext | null) => { signals: LabSignal[]; gates?: Record<string, number> }> = {
  "lab-candle-5m": (session, daily) => {
    const gates = emptyCandleGates();
    return { signals: scanCandle5m(session, daily, gates), gates: { ...gates } };
  },
  "lab-scalp-2m": (session) => ({ signals: scanPullback5m(session) }),
  "lab-options-runner": (session, daily) => {
    const gates = emptyRunnerGates();
    return { signals: scanAfternoonRunner(session, LAB_RULES["lab-options-runner"], daily, gates), gates: { ...gates } };
  },
  // Equities are scanned and paper-traded by stocksLive.ts, never as index options.
  "lab-stocks-intraday": () => ({ signals: [] }),
  // Focused NIFTY ORB triggers come from focusedOrbSignals in the loop below, not from this table.
  "lab-focused-nifty-orb": () => ({ signals: [] }),
  // NIFTY Confluence decides in niftyConfluence.ts (runConfluenceCycle), inside the loop below.
  "lab-nifty-confluence": () => ({ signals: [] }),
};

export interface LabCollectDeps {
  now(): Date;
  candles(index: UnderlyingId, barMinutes: number): Promise<Candle[]>; // completed bars, volume where available, oldest first
  snapshot(index: UnderlyingId): Promise<Snapshot>;
  provenanceOk(snapshot: Snapshot): boolean;
  // The chain for the expiry after currentExpiry; null when none is listed. Used only by the runner's expiry-day roll.
  nextExpirySnapshot?(index: UnderlyingId, currentExpiry: string): Promise<Snapshot | null>;
  existing(): Pick<PaperOpportunity, "strategyProfile" | "underlying" | "direction" | "createdAt" | "labMeta" | "status">[];
  save(opportunity: PaperOpportunity): void;
  // Receives one compact quote per opportunity recorded in this run: the contract the lab signal would trade.
  recordPremium?(rows: PremiumObservation[]): void;
  // Prior-session context for the candle and runner gates. Not wired in production yet (the live bars hold today only), so
  // those two lanes record nothing until a caller supplies it.
  dailyContext?(index: UnderlyingId): DailyContext | null;
  // Live India VIX for the candle lane's VIX gate. Null or a throw means unavailable: the gate fails open and logs it.
  vixLevel?(): Promise<number | null>;
  // Focused NIFTY ORB circuit breaker: the reason it blocks new trades, or null when open. Absent means blocked (fail closed).
  focusedBreakerBlock?(): string | null;
  // NIFTY Confluence circuit breaker: the reason it blocks a new trade, or null when open. Absent means blocked (fail closed).
  confluenceBreakerBlock?(): string | null;
  // NIFTY Confluence volume baseline: the prior session's last 10 completed bars (futures volume). Empty when unavailable.
  confluenceSeedBars?(index: UnderlyingId): Promise<Candle[]>;
  // NIFTY Confluence 2nd signal on a day whose paper cap is used: alert only. Never saved as an opportunity.
  confluenceWatch?(decision: Extract<ConfluenceDecision, { kind: "WATCH" }>): void;
  // Records one regime event per unique signal (regimeLog.ts). Optional: the collector runs without it.
  regimeLog?: { record(day: string, key: string, code: RegimeCode): void };
}

async function vixOrNull(fn: (() => Promise<number | null>) | undefined): Promise<number | null> {
  if (!fn) return null;
  try {
    return await fn();
  } catch {
    return null;
  }
}

export interface LabCollectResult {
  created: string[];
  errors: string[]; // operational faults: a provider failure, non-LIVE provenance, no ATM strike
  blocked: string[]; // a signal a rule refused (spread gate, no executable quote): expected in a live market, not a fault
}

export async function collectLabOpportunities(deps: LabCollectDeps): Promise<LabCollectResult> {
  const now = deps.now();
  recordLabScan(now);
  const created: string[] = [];
  const errors: string[] = [];
  const blocked: string[] = [];
  const known = deps.existing();
  const premium: PremiumObservation[] = [];
  const readiness = new Map<string, LabBarReadiness>();
  const vix = await vixOrNull(deps.vixLevel);

  for (const index of LAB_LIVE_INDEXES) {
    const underlying = index.toUpperCase();
    let snapshot: Snapshot | null = null;
    // Next-expiry chain for the runner's expiry-day roll: undefined = not fetched yet this cycle, null = unavailable.
    let rolled: Snapshot | null | undefined;
    for (const profile of LAB_PROFILES) {
      if (profile === "lab-stocks-intraday") continue; // equities: stocksLive.ts
      if (profile === "lab-options-runner" && !RUNNER_LIVE_INDEXES.includes(index)) continue; // IS-refuted indices (profiles.ts)
      if (!isLiveLabProfile(profile)) continue; // disabled for live trading (profiles.ts LIVE_DISABLED_PROFILES)
      if (profile === "lab-focused-nifty-orb" && !(focusedNiftyOrbEnabled() && index === "nifty")) continue; // FOCUSED_NIFTY_ORB=on, NIFTY only
      if (profile === "lab-nifty-confluence" && !(confluenceEnabled() && index === "nifty")) continue; // CONFLUENCE_NIFTY_SCANNER=on, NIFTY only
      const timeframe = LAB_RULES[profile].timeframe;
      // Last write wins per index, timeframe and lane: the bar state the scan ended with. Lanes sharing a timeframe keep separate rows.
      const key = `${underlying}|${timeframe}|${profile}`;
      const note = (bars: number, firstBar: string | null, blocker: string | null, latest = readiness.get(key)?.latest ?? null) =>
        readiness.set(key, { index: underlying, timeframe, lane: profile, bars, firstBar, blocker, latest });
      try {
        const rules = LAB_RULES[profile];
        // Completed bars only: a bar still forming has partial volume. The check is repeated here so every feed is covered.
        const bars = completedBars(await deps.candles(index, rules.barMinutes), rules.barMinutes, now.getTime());
        if (!bars.length) {
          note(0, null, "no completed bar yet");
          continue;
        }
        // The session is the IST date of the newest completed bar.
        const day = istDate(bars[bars.length - 1]!.timestamp);
        const session = bars.filter((c) => istDate(c.timestamp) === day);
        const firstBar = session[0] ? istHHMM(session[0].timestamp) : null;
        // Bars that start after the open leave the opening range (and its volume history) incomplete for the day.
        const lateStart = session[0] !== undefined && istMinutes(new Date(session[0].timestamp)).minutes > SESSION_OPEN_MIN;
        const daily = deps.dailyContext?.(index) ?? null;
        const { signals, gates } = SCANNERS[profile](session, daily);
        const lastIndex = session.length - 1;
        const last = session[lastIndex]!;
        const indicators = sessionIndicators(session);
        const avgVolume = averageVolume(session, lastIndex, VOLUME_LOOKBACK[profile], 1);
        const ema9 = indicators.ema9[lastIndex] ?? null;
        const ema21 = indicators.ema21[lastIndex] ?? null;
        // 5m momentum for the post-entry manager, which the paper engine reads when it evaluates open lab trades.
        recordMomentum(index, { at: last.timestamp, close: last.close, vwap: runningVwap(session, lastIndex), ema9, ema21, atr: indicators.atr[lastIndex] ?? null });
        const atLast = signals.find((s) => s.signalTime === last.timestamp);
        const latest: LabLatestCheck = {
          barTime: istHHMM(last.timestamp),
          // A missing daily context is reported as such, never as a quiet market (both scanners return nothing without it).
          outcome: atLast ? `${atLast.patternName} signal` : daily === null && NEEDS_DAILY_CONTEXT.has(profile) ? "no daily context" : NO_SIGNAL[profile],
          gates,
          volRatio: last.volume !== null && avgVolume ? r2(last.volume / avgVolume) : null,
          rsi: indicators.rsi[lastIndex] ?? null,
          trend: ema9 === null || ema21 === null ? null : ema9 >= ema21 ? "EMA9>EMA21" : "EMA9<EMA21",
        };
        note(session.length, firstBar, lateStart ? `bars start ${firstBar}, not 09:15: opening range incomplete` : null, latest);
        if (profile === "lab-nifty-confluence") {
          // One chain pull per cycle feeds the OI ring; the next expiry is pulled only on an expiry day from 13:00 so a 13:30 roll
          // already has 30 minutes of OI history. The decision is pure (runConfluenceCycle); this block only places the order.
          const toSnap = (s: Snapshot): ConfluenceSnapshot => ({
            expiry: s.expiry, spot: s.spot, rows: s.chain, lotSize: s.lotSize ?? null,
            constituents: s.breadth?.constituents, provenanceOk: deps.provenanceOk(s),
          });
          const frontSnap = withFallbackLot(index, await deps.snapshot(index));
          const nextSnap = isExpiryToday(frontSnap.expiry, now) && istMinutes(now).minutes >= CONFLUENCE_NEXT_EXPIRY_FEED_MIN && deps.nextExpirySnapshot
            ? await deps.nextExpirySnapshot(index, frontSnap.expiry).catch(() => null)
            : null;
          const sameLane = known.filter((o) => o.strategyProfile === profile && o.underlying === underlying);
          // Prior-session volume baseline, so the 10-bar rule works from 09:20. Failure fails closed (no seed, no volume history).
          const seed = deps.confluenceSeedBars ? await deps.confluenceSeedBars(index).catch(() => [] as Candle[]) : [];
          const decision = runConfluenceCycle({
            now, bars: [...seed, ...bars], daily,
            front: toSnap(frontSnap),
            next: nextSnap ? toSnap(withFallbackLot(index, nextSnap)) : null,
            breakerBlock: deps.confluenceBreakerBlock ? deps.confluenceBreakerBlock() : "circuit breaker not wired",
            tradesToday: sameLane.filter((o) => istDate(o.createdAt) === istDate(now.toISOString())).length,
            openTrade: sameLane.some((o) => o.status === "OPEN"),
            ring: confluenceRing,
            evaluatedBars: confluenceEvaluated,
            log: appendConfluenceEvent,
          });
          if (latest) latest.outcome = confluenceStatusText(decision); // the same object the readiness row holds
          if (decision.kind === "TRADE") {
            const lot = decision.lotSize ?? 0;
            const oneLotRisk = r2((decision.entry - decision.stop) * lot);
            const opportunity = createPaperOpportunity({
              instrumentType: "OPTION",
              underlying,
              symbol: null,
              instrumentKey: decision.instrumentKey,
              optionType: decision.direction,
              strike: decision.strike,
              expiry: decision.expiry,
              strategyType: "Confluence NIFTY Scanner",
              direction: decision.direction === "CE" ? "BULLISH" : "BEARISH",
              entry: decision.entry,
              stop: decision.stop,
              target1: decision.target,
              target2: decision.target,
              spotAtEntry: decision.spot,
              iv: decision.iv,
              delta: decision.delta,
              oi: decision.oi,
              volume: decision.volume,
              spread: null,
              score: 0,
              confidence: 0,
              grade: "UNGRADED",
              signalAgreement: 0,
              regime: decision.direction === "CE" ? "BULLISH" : "BEARISH",
              eventRisk: null,
              reasons: [
                `NIFTY Confluence ${decision.direction}: ${decision.direction === "CE" ? "PDH" : "PDL"} ${decision.meta.breakLevel} broken, ATM OI unwinding, ${decision.meta.heavyweightGreen}/${decision.meta.heavyweightTotal} heavyweights`,
                ...(decision.meta.expiryTag ? ["0-DTE: informational only, entered before 13:30"] : []),
              ],
              reasonCodes: [],
              strategyVersion: CONFLUENCE_STRATEGY_VERSION,
              source: "LIVE",
              provenance: "LIVE_COLLECTOR",
              strategyProfile: profile,
              labMeta: {
                timeframe: "5m",
                patternName: "CONFLUENCE_PDH_PDL",
                signalTime: decision.signalTime,
                bars: bars.filter((c) => Date.parse(c.timestamp) <= Date.parse(decision.signalTime)).slice(-CHART_BARS),
                vwap: null,
                orbHigh: null,
                orbLow: null,
                underlyingEntry: decision.spot,
                underlyingStop: decision.meta.breakLevel, // the level that was broken: this lane's spot reference
                underlyingTarget: decision.spot,          // not used by this lane (fixed option points); kept for the shared record shape
                volumeSource: "FUTURES",
                sizing: { lots: 1, quantity: lot, lotSize: lot, riskRupees: oneLotRisk, oneLotRiskRupees: oneLotRisk, status: "ONE_LOT_PLANNED" },
                confluence: decision.meta,
              },
            });
            deps.save(opportunity);
            known.push(opportunity);
            created.push(opportunity.id);
          } else if (decision.kind === "WATCH") {
            deps.confluenceWatch?.(decision);
          } else if (decision.kind === "NONE" && /^(BREAKER|PROVENANCE|PREMIUM_|ONE_LOT_)/.test(decision.reason)) {
            // Rule refusals a reader should see. Quiet non-events (no break, weak body, layer misses) stay in the events log.
            blocked.push(`${index} ${profile}: ${decision.reason}`);
          }
          continue;
        }
        if (profile === "lab-focused-nifty-orb") {
          // The day's first two triggers come from the whole session, so each cycle recomputes the same ones. A trigger is
          // deduped by its 5m candle time, and only a candle that just closed is traded.
          if (!session.some((c) => c.volume !== null)) {
            blocked.push(`${index} ${profile}: no futures volume, so VWAP cannot trigger`);
            continue;
          }
          const breakerBlock = deps.focusedBreakerBlock ? deps.focusedBreakerBlock() : "circuit breaker not wired";
          for (const signal of focusedOrbSignals(session)) {
            const direction = signal.direction === "CE" ? "BULLISH" : "BEARISH";
            const seen = known.some((o) => o.strategyProfile === profile && o.underlying === underlying && o.labMeta?.signalTime === signal.signalTime);
            const age = now.getTime() - (Date.parse(signal.signalTime) + rules.barMinutes * 60_000);
            if (seen || age < 0 || age > labSignalMaxAgeMs(profile)) continue;
            snapshot ??= withFallbackLot(index, await deps.snapshot(index));
            if (!deps.provenanceOk(snapshot)) {
              errors.push(`${index} ${profile}: provenance not LIVE, lab signals skipped`);
              break;
            }
            if (breakerBlock !== null) {
              blocked.push(`${index} ${profile}: ${breakerBlock}`);
              continue;
            }
            if (known.some((o) => o.strategyProfile === profile && o.underlying === underlying && o.status === "OPEN")) {
              blocked.push(`${index} ${profile}: a trade is already open on this index in this profile`);
              continue;
            }
            const atm = atmRow(snapshot.chain, snapshot.spot);
            const quote = atm ? (signal.direction === "CE" ? atm.call : atm.put) : null;
            const { accountCapital, riskPerTradePercent } = getRiskConfig();
            // News that leans against the trade is a warning tag only (|score| ≥ 0.2 on the opposite side).
            const newsScore = snapshot.news.score;
            const opposed = signal.direction === "CE" ? newsScore <= -0.2 : newsScore >= 0.2;
            // The provenance check above is the connection gate; the breaker check above is the daily-loss gate.
            const plan = planFocusedOrb({
              signal,
              premium: quote?.ask ?? null,
              delta: quote?.delta ?? null,
              lotSize: snapshot.lotSize ?? null,
              accountCapital,
              riskPerTradePercent,
              upstoxConnected: true,
              dailyLossCapHit: false,
              eventRisk: snapshot.news.detail?.eventRisk?.level ?? null,
              zeroDte: snapshot.expiry === istToday(now),
              sentiment: opposed ? `opposes ${signal.direction} (score ${newsScore.toFixed(2)})` : null,
            });
            if (!plan.ok || !atm || !quote) {
              blocked.push(`${index} ${profile}: ${plan.ok ? "no ATM quote" : `${plan.code}: ${plan.detail}`}`);
              continue;
            }
            const spread = midSpreadPct(quote.bid, quote.ask);
            const upTo = session.filter((c) => Date.parse(c.timestamp) <= Date.parse(signal.signalTime));
            const lot = snapshot.lotSize ?? 0;
            const oneLotRisk = r2((plan.entry - plan.stop) * lot);
            const opportunity = createPaperOpportunity({
              instrumentType: "OPTION",
              underlying,
              symbol: null,
              instrumentKey: quote.instrumentKey ?? null,
              optionType: signal.direction,
              strike: atm.strike,
              expiry: snapshot.expiry,
              strategyType: "Focused NIFTY ORB",
              direction,
              entry: plan.entry,
              stop: plan.stop,
              target1: plan.target,
              target2: plan.target,
              spotAtEntry: snapshot.spot,
              iv: quote.iv,
              delta: quote.delta,
              oi: quote.oi,
              volume: quote.volume,
              spread: spread === null ? null : Math.round(spread * 10_000) / 100,
              score: 0,
              confidence: 0,
              grade: "UNGRADED",
              signalAgreement: 0,
              regime: direction,
              eventRisk: snapshot.news.detail?.eventRisk?.level === "EXTREME" ? "EXTREME" : null,
              reasons: [`Focused NIFTY ORB ${signal.direction} on the 5m bar at ${signal.signalTime}`, ...plan.warnings],
              reasonCodes: [],
              strategyVersion: FOCUSED_ORB_STRATEGY_VERSION,
              source: "LIVE",
              provenance: "LIVE_COLLECTOR",
              strategyProfile: profile,
              labMeta: {
                timeframe: "5m",
                patternName: "ORB_5M_BREAKOUT",
                signalTime: signal.signalTime,
                bars: upTo.slice(-CHART_BARS),
                vwap: r2(signal.vwap),
                orbHigh: signal.orHigh,
                orbLow: signal.orLow,
                underlyingEntry: signal.spotEntry,
                underlyingStop: signal.spotStop,
                underlyingTarget: r2(signal.spotEntry + (signal.direction === "CE" ? 1 : -1) * FOCUSED_ORB_RR * signal.spotRisk),
                volumeSource: upTo.some((c) => c.volume !== null) ? "FUTURES" : "NONE",
                // One lot planned at collection; the open path re-checks the fill and the portfolio.
                sizing: { lots: 1, quantity: lot, lotSize: lot, riskRupees: oneLotRisk, oneLotRiskRupees: oneLotRisk, status: "ONE_LOT_PLANNED" },
              },
            });
            deps.save(opportunity);
            known.push(opportunity);
            created.push(opportunity.id);
          }
          continue;
        }
        const maxAge = labSignalMaxAgeMs(profile);
        const fresh = signals.filter((s) => {
          const age = now.getTime() - (Date.parse(s.signalTime) + rules.barMinutes * 60_000);
          return age >= 0 && age <= maxAge;
        });
        if (!fresh.length) continue;

        snapshot ??= withFallbackLot(index, await deps.snapshot(index));
        if (!deps.provenanceOk(snapshot)) {
          note(session.length, firstBar, "provenance not LIVE");
          errors.push(`${index} ${profile}: provenance not LIVE, lab signals skipped`);
          continue;
        }

        for (const signal of fresh) {
          const direction = signal.direction === "LONG" ? "BULLISH" : "BEARISH";
          // One lab opportunity per index, profile, direction and signal bar. Later signals in the session are new rows.
          const duplicate = known.some(
            (o) =>
              o.strategyProfile === profile && o.underlying === underlying && o.direction === direction &&
              o.labMeta?.signalTime === signal.signalTime,
          );
          if (duplicate) continue;
          // Candle-lane regime gates (candleRegime.ts). Each unique signal is logged once; a rejected signal is never opened.
          if (profile === "lab-candle-5m") {
            const key = `${underlying}|${profile}|${signal.signalTime}`;
            const reject = candleRegimeReject({ minute: istMinutes(new Date(signal.signalTime)).minutes, vix, isExpiryDay: snapshot.expiry === day });
            if (reject) {
              deps.regimeLog?.record(day, key, reject);
              blocked.push(`${index} ${profile}: ${REGIME_LABEL[reject]}`);
              continue;
            }
            if (vix === null) deps.regimeLog?.record(day, key, "vix_unavailable_pass");
          }
          // At most one open trade per underlying per profile: one breakout move must not open a second position on the same index.
          if (known.some((o) => o.strategyProfile === profile && o.underlying === underlying && o.status === "OPEN")) {
            blocked.push(`${index} ${profile}: a trade is already open on this index in this profile`);
            continue;
          }
          // One open trade per direction per profile across all indices: a second same-direction option would double the same bet.
          if (known.some((o) => o.strategyProfile === profile && o.direction === direction && o.status === "OPEN")) {
            blocked.push(`${index} ${profile}: a ${direction} trade is already open in this profile, across indices`);
            continue;
          }
          // Runner on expiry day after the 14:30 cutoff: the nearest contract has no time value left to carry overnight,
          // so the runner trades the next expiry instead.
          const runnerRules = rules.runner;
          let chain = snapshot;
          if (runnerRules && snapshot.expiry === istToday(now) && istMinutes(now).minutes >= runnerRules.zeroDteAfterMinute) {
            if (rolled === undefined) {
              try {
                rolled = deps.nextExpirySnapshot ? await deps.nextExpirySnapshot(index, snapshot.expiry) : null;
              } catch (err) {
                errors.push(`${index} ${profile}: next-expiry chain failed: ${err instanceof Error ? err.message : String(err)}`);
                rolled = null;
              }
            }
            if (!rolled || !deps.provenanceOk(rolled)) {
              blocked.push(`${index} ${profile}: expiry is today after the 14:30 cutoff and no next-expiry chain is available`);
              continue;
            }
            chain = withFallbackLot(index, rolled);
          }
          // Monthly-only underlyings are often far from expiry: beyond 5 trading days the break also needs RVOL >= 1.8x.
          if (runnerRules) {
            const gate = runnerExpiryGate(tradingDaysAfter(day, chain.expiry), runnerRvolAt(session, session.findIndex((c) => c.timestamp === signal.signalTime)));
            if (gate) {
              blocked.push(`${index} ${profile}: ${gate}`);
              continue;
            }
          }

          // The same entry window the paper engine applies at open: a signal it would refuse is not recorded as a setup.
          const window = laneEntryWindow({ lane: profile, expiry: chain.expiry, now, filterVersion: ACTIVE_FILTER_VERSION });
          if (window) {
            blocked.push(`${index} ${profile}: ${window.message}`);
            continue;
          }
          const row = pickLabStrike(chain, profile, signal.direction, now);
          if (!row) {
            errors.push(`${index} ${profile}: no ATM strike in the chain`);
            continue;
          }
          const optionType = signal.direction === "LONG" ? "CE" : "PE";
          // Plan, size and record on the chain the strike came from: after an expiry-day roll that is the next expiry.
          const analysis = buildLabAnalysis(chain, { profile, direction: signal.direction, strike: row.strike, optionType }, now);
          const plan = analysis.plan;
          if (!plan) {
            const reason = analysis.blockers[0] ?? "no plan";
            blocked.push(`${index} ${profile} ${row.strike} ${optionType}: ${reason}`);
            if (/spread|bid-ask/i.test(reason)) noteSpreadBlock(day); // execution spread (2.5% of mid) or the lane bid-ask gate
            const entry = readiness.get(key);
            if (entry?.latest && entry.latest.barTime === istHHMM(signal.signalTime)) {
              entry.latest = { ...entry.latest, outcome: `${signal.patternName} blocked: ${reason}` };
            }
            continue;
          }
          const quote = optionType === "CE" ? row.call : row.put;
          const spread = midSpreadPct(quote.bid, quote.ask);
          const upTo = session.filter((c) => Date.parse(c.timestamp) <= Date.parse(signal.signalTime));
          const risk = Math.abs(signal.entry - signal.stop);
          // Sizing planned on the lab's own limits, without portfolio state: the open re-checks the portfolio and the fill.
          const sized = evaluateTradeRisk(plan, chain, {}, labRiskOverride(profile), now);
          // Execution points need the quote's spread and the event level, so the final score is taken here, not in the scanner.
          const scored = signal.scoreBreakdown
            ? scoreAtCreation(signal.scoreBreakdown, { timeframe: rules.timeframe, signalTime: signal.signalTime, spreadPct: spread, eventRisk: snapshot.news.detail?.eventRisk?.level === "EXTREME" ? "EXTREME" : null })
            : null;
          const meta: LabOpportunityMeta = {
            scoreBreakdown: scored?.breakdown,
            timeframe: rules.timeframe,
            patternName: signal.patternName,
            signalTime: signal.signalTime,
            bars: upTo.slice(-CHART_BARS),
            vwap: signal.vwap === null ? null : r2(signal.vwap),
            orbHigh: signal.orbHigh,
            orbLow: signal.orbLow,
            underlyingEntry: signal.entry,
            underlyingStop: signal.stop,
            underlyingTarget: r2(signal.entry + (signal.direction === "LONG" ? 1 : -1) * targetRFor(profile) * risk),
            volumeSource: upTo.some((c) => c.volume !== null) ? "FUTURES" : "NONE",
            sizing: {
              lots: sized.lots,
              quantity: sized.quantity,
              lotSize: sized.lotSize,
              riskRupees: sized.totalRisk,
              oneLotRiskRupees: Math.round((sized.fixedCostsInr ?? 0) + (sized.netRiskPerLot ?? 0)),
              status: sized.sizingStatus ?? "UNCONFIGURED",
            },
          };
          const opportunity = createPaperOpportunity({
            instrumentType: "OPTION",
            underlying,
            symbol: null,
            instrumentKey: quote.instrumentKey ?? null,
            optionType,
            strike: row.strike,
            expiry: chain.expiry,
            strategyType: plan.strategy,
            direction,
            entry: plan.entry,
            stop: plan.stop,
            target1: plan.target1,
            target2: plan.target2,
            spotAtEntry: chain.spot,
            iv: quote.iv,
            delta: quote.delta,
            oi: quote.oi,
            volume: quote.volume,
            spread: spread === null ? null : Math.round(spread * 10_000) / 100,
            // Lab signals carry no score or grade: the signal pattern is the only evidence recorded.
            score: scored?.score ?? 0,
            confidence: 0,
            grade: scored?.grade ?? "UNGRADED",
            signalAgreement: 0,
            regime: direction,
            // Lab trades on EXTREME days (no block); the tag records it for review.
            eventRisk: snapshot.news.detail?.eventRisk?.level === "EXTREME" ? "EXTREME" : null,
            reasons: [`${signal.patternName} ${signal.direction} on the ${rules.timeframe} bar at ${signal.signalTime}`, ...(signal.reasons ?? [])],
            reasonCodes: [],
            strategyVersion: LAB_STRATEGY_VERSION,
            source: "LIVE",
            provenance: "LIVE_COLLECTOR",
            strategyProfile: profile,
            labMeta: meta,
          });
          deps.save(opportunity);
          known.push(opportunity);
          created.push(opportunity.id);
          const observed = contractObservation(chain, row.strike, optionType, { source: "SIGNAL", signalId: opportunity.id, tradeId: null, profile, underlying }, now);
          if (observed) premium.push(observed);
        }
      } catch (err) {
        // One index or profile failing never stops the others or the cycle.
        const message = err instanceof Error ? err.message : String(err);
        note(0, null, message);
        errors.push(`${index} ${profile}: ${message}`);
      }
    }
  }
  if (premium.length > 0) deps.recordPremium?.(premium);
  recordLabBarReadiness([...readiness.values()]);
  return { created, errors, blocked };
}

// IST clock time (HH:MM) of an ISO timestamp.
function istHHMM(iso: string): string {
  const m = istMinutes(new Date(iso)).minutes;
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
}
