// The one answer shown at the top of Overview and Opportunities, and sent to Telegram: BUY, WAIT or NO TRADE. Pure.
// Every candidate goes through actionVerdict, so this can never say BUY for a setup whose own card says anything else.
import type { ContractOpportunity, OptionsOpportunityResult } from "../engine/opportunityEngine.ts";
import { maxEntryForNetRr } from "../options/manualExecution.ts";
import { actionVerdict, REAL_MONEY_INDEXES, type ActionVerdict } from "./actionVerdict.ts";
import { entryTimeBlock, lastEntryIst, scanAgeBlock, SCAN_MAX_AGE_MS, SIGNAL_MAX_AGE_MS, type RealMoneyLane } from "./entryGate.ts";
import { gradeCandidate } from "./grade.ts";

export interface LiveSetup {
  lane: RealMoneyLane;
  underlying: string;
  strike: number;
  optionType: "CE" | "PE";
  expiry: string | null;
  instrumentKey: string | null;
  grade: string;
  score: number;
  entry: number;
  stop: number;
  target1: number;
  lotSize: number | null;
  maxEntry: number | null;
  ltp: number | null;
  spreadPct: number | null;
  quoteAt: string | null;     // when the bid/ask response arrived
  scannedAt: string | null;   // when the engine produced or re-checked this setup; null while a scan is still running
  signalAt?: string | null;   // Option Runner only: when the signal fired
  dataLive: boolean;          // market and option chain were both LIVE in the scan
  strategyBlock?: string | null; // Exec-V1 only: why its own final check refuses this setup (optionLegGuard.ts)
}

export interface DecisionContext { now: Date; lockedOut: boolean | null }
export interface EvaluatedSetup { setup: LiveSetup; verdict: ActionVerdict; validUntil: string; expiresAt: string }

export interface IndexRow { index: string; realMoney: boolean; status: string; reason: string }
export interface LiveDecision {
  state: "BUY" | "WAIT" | "NO_TRADE";
  pick: EvaluatedSetup | null;   // the BUY, or the best setup being waited on; null for NO TRADE
  reason: string;
  scannedAt: string | null;
  indexes: IndexRow[];
  perTradeLimitRs?: number;      // the configured loss limit per trade (capital x risk %), shown beside the 1-lot loss
}

// What one lot costs and what it loses at the stop, in rupees, before charges. Null without a live price or lot size.
export function oneLotMoney(s: Pick<LiveSetup, "ltp" | "stop" | "lotSize">): { cost: number; loss: number } | null {
  if (s.ltp === null || s.lotSize === null) return null;
  return { cost: Math.round(s.ltp * s.lotSize), loss: Math.round((s.ltp - s.stop) * s.lotSize) };
}

// One line for the box and the Telegram BUY. It says so when the loss is above the configured per-trade limit.
export function oneLotRiskLine(s: Pick<LiveSetup, "ltp" | "stop" | "lotSize">, limitRs: number | undefined): { text: string; over: boolean } | null {
  const m = oneLotMoney(s);
  if (!m) return null;
  const rs = (n: number) => `₹${n.toLocaleString("en-IN")}`;
  const over = limitRs !== undefined && m.loss > limitRs;
  return {
    over,
    text: `1 lot costs ${rs(m.cost)} and loses about ${rs(m.loss)} at the stop, before charges.${over ? ` This is above your own limit of ${rs(Math.round(limitRs))} per trade.` : ""}`,
  };
}

// Spread as a percent of mid, from the live book.
export function spreadPctOf(bid: number | null | undefined, ask: number | null | undefined): number | null {
  return bid && ask && bid > 0 && ask >= bid ? ((ask - bid) / ((ask + bid) / 2)) * 100 : null;
}

// Null for a multi-leg contract: a spread is never a real-money setup.
export function setupFromContract(c: ContractOpportunity, result: Pick<OptionsOpportunityResult, "dataQuality" | "lotSize">, scannedAt: string | null): LiveSetup | null {
  if (c.legs && c.legs.length > 1) return null;
  const lotSize = result.lotSize ?? null;
  const costs = c.estimatedValues?.transactionCosts.totalCosts ?? null;
  const live = c.liveLtpAt != null;
  return {
    lane: "EXEC_V1", underlying: c.underlying, strike: c.strike, optionType: c.optionType, expiry: c.expiry, instrumentKey: c.instrumentKey,
    grade: c.grade, score: c.opportunityScore, entry: c.entry, stop: c.stop, target1: c.target1, lotSize,
    maxEntry: lotSize != null && costs != null ? maxEntryForNetRr({ target1: c.target1, stop: c.stop, lotSize, costs }) : null,
    ltp: live ? c.liveLtp ?? null : c.independentQuoteLtp ?? null,
    spreadPct: live ? spreadPctOf(c.liveBid, c.liveAsk) : c.spreadPct,
    quoteAt: c.liveLtpAt ?? c.quoteResponseTime ?? null,
    scannedAt,
    dataLive: result.dataQuality.market === "LIVE" && result.dataQuality.optionChain === "LIVE",
    strategyBlock: c.execV1Block ?? null,
  };
}

function gateBlock(s: LiveSetup, now: Date): string | null {
  const time = entryTimeBlock(s.lane, s.expiry, now) ?? scanAgeBlock(s.scannedAt, now);
  if (time) return time;
  if (!s.dataLive) return "Market data is not live";
  if (s.strategyBlock) return s.strategyBlock;
  if (s.lane === "OPTION_RUNNER") {
    const age = s.signalAt ? now.getTime() - Date.parse(s.signalAt) : NaN;
    if (!(age >= 0 && age <= SIGNAL_MAX_AGE_MS)) return "Signal is over 30 minutes old";
  }
  if (s.ltp !== null && s.ltp <= s.stop) return "Price is already at or below the stop";
  return null;
}

export function evaluateSetup(setup: LiveSetup, ctx: DecisionContext): EvaluatedSetup {
  const quoteMs = setup.quoteAt ? ctx.now.getTime() - Date.parse(setup.quoteAt) : null;
  const verdict = actionVerdict({
    lane: setup.lane, underlying: setup.underlying, conviction: setup.grade,
    fill: gradeCandidate({ entry_spread_pct: setup.spreadPct, entry_quote_age_ms: quoteMs }),
    ltp: setup.ltp, maxEntry: setup.maxEntry, lockedOut: ctx.lockedOut, gateBlock: gateBlock(setup, ctx.now),
  });
  const scanned = setup.scannedAt ? Date.parse(setup.scannedAt) : ctx.now.getTime();
  return { setup, verdict, validUntil: lastEntryIst(setup.lane, setup.expiry, ctx.now), expiresAt: new Date(scanned + SCAN_MAX_AGE_MS).toISOString() };
}

// Why each other index can never read BUY here. SENSEX and MIDCPNIFTY: Option Runner in-sample PF 0.54 and 0.81 (lab/profiles.ts).
export const PAPER_ONLY_INDEXES: readonly { index: string; reason: string }[] = [
  { index: "SENSEX", reason: "Option Runner lost money here in backtests" },
  { index: "MIDCPNIFTY", reason: "Option Runner lost money here in backtests" },
  { index: "BANKEX", reason: "Not approved; live contract prices are patchy" },
  { index: "CRUDEOIL, NATURALGAS, GOLDM, SILVERM", reason: "Commodities are not a real-money lane" },
];

const GRADE_RANK: Record<string, number> = { "A+": 3, A: 2, B: 1 };
const isWaiting = (e: EvaluatedSetup) => e.verdict.tone === "blue";
const rank = (e: EvaluatedSetup) => (e.verdict.buy ? 100 : isWaiting(e) ? 50 : 0) + (GRADE_RANK[e.setup.grade] ?? 0);

export function decide(setups: LiveSetup[], ctx: DecisionContext, scannedAt: string | null): LiveDecision {
  const ranked = setups
    .filter((s) => REAL_MONEY_INDEXES.includes(s.underlying))
    .map((s) => evaluateSetup(s, ctx))
    .sort((a, b) => rank(b) - rank(a) || b.setup.score - a.setup.score);
  const indexes: IndexRow[] = [
    ...REAL_MONEY_INDEXES.map((index) => {
      const best = ranked.find((e) => e.setup.underlying === index);
      const status = !best ? "NO TRADE" : best.verdict.buy ? "BUY" : isWaiting(best) ? "WAIT" : "NO TRADE";
      return { index, realMoney: true, status, reason: best?.verdict.reason ?? "No setup right now" };
    }),
    ...PAPER_ONLY_INDEXES.map((p) => ({ index: p.index, realMoney: false, status: "PAPER ONLY", reason: p.reason })),
  ];
  const top = ranked[0];
  const base = { scannedAt, indexes };
  if (top?.verdict.buy) return { ...base, state: "BUY", pick: top, reason: top.verdict.reason };
  if (top && isWaiting(top)) return { ...base, state: "WAIT", pick: top, reason: top.verdict.reason };
  // Reasons that hold for every setup come first, so an empty list still says why.
  const general =
    ctx.lockedOut === true ? "Daily loss limit reached: no new entries today"
    : ctx.lockedOut === null ? "Daily loss status could not be read: no entries until it can"
    : entryTimeBlock("EXEC_V1", null, ctx.now) && entryTimeBlock("OPTION_RUNNER", null, ctx.now) ? entryTimeBlock("EXEC_V1", null, ctx.now)
    : scanAgeBlock(scannedAt, ctx.now);
  return { ...base, state: "NO_TRADE", pick: null, reason: general ?? top?.verdict.reason ?? "No A or A+ setup on NIFTY, BANKNIFTY or FINNIFTY right now" };
}
