// Option-premium replay for the index lanes (pure). The premium is a Black-Scholes model price (options/greeks.ts) on the stored
// index bars. No option premium history is stored, so these are MODELLED premiums, not market fills. Every assumption is a
// named constant below; change them here, and say so in any report that uses them.
import { greeks, type OptionType } from "../options/greeks.ts";
import { dailyContext, istDate, istMinute, resampleSessions, SQUARE_OFF_MIN } from "./bars.ts";
import { isRegularSession } from "../time.ts";
import { scanCandle5m } from "./candle5m.ts";
import { scanPullback5m } from "./pullback5m.ts";
import { LAB_RULES, type LabProfile, type LabRules, type LabSignal, type RunnerRules } from "./profiles.ts";
import { runnerEntryRisk, runnerExpiryGate, runnerGapExit, runnerRvolAt, runnerStop, runnerTimeExit, runnerTrailingActive, scanAfternoonRunner, tradingDaysAfter } from "./runner.ts";
import type { Candle } from "../types.ts";
import { BASIC_PLAN_COSTS, costsFor } from "../services/transactionCosts.ts";

export type IndexId = "NIFTY" | "BANKNIFTY";
export type Moneyness = "ATM" | "OTM1";

// ASSUMPTIONS. Strike step and lot size are the current contract values; historical lots differed, which changes rupee
// amounts and charge shares, not R. Vol is a flat implied vol per index. Expiry follows the dated calendar in expiryOn below.
export const INDEX_OPTION_SPECS: Record<IndexId, { step: number; lot: number; vol: number }> = {
  NIFTY: { step: 50, lot: 75, vol: 0.13 },
  BANKNIFTY: { step: 100, lot: 30, vol: 0.16 },
};

// A runner underlying for the replay: its strike ladder, lot, vol and expiry calendar. Indices use the fixed specs above;
// a stock model (research scripts) supplies a price-based ladder, a notional lot and a vol known before the entry day.
export interface UnderlyingModel {
  id: string;
  step(spot: number): number;
  lot(spot: number, day?: string): number;   // day: the entry date, for contracts whose lot size changes by date
  vol(day: string): number;
  expiry(day: string): string;
  entryAllowed?(day: string): boolean;        // false: no entry on this day (e.g. a lot size the calendar does not cover)
}
export function indexModel(index: IndexId): UnderlyingModel {
  const s = INDEX_OPTION_SPECS[index];
  return { id: index, step: () => s.step, lot: () => s.lot, vol: () => s.vol, expiry: (day) => expiryOn(index, day) };
}
// Charges come from the options schedule in services/transactionCosts.ts, Upstox Basic plan (single source).
const TC = BASIC_PLAN_COSTS;
export const OPTION_ASSUMPTIONS = {
  rate: 0.065,        // risk-free, continuously compounded
  spreadPct: 0.01,    // bid-ask gap as a fraction of premium, half paid on each side
  spreadMinRupees: 0.1,
  brokeragePerOrder: TC.brokeragePerOrder,
  sttOnSell: TC.sttRate,        // on sell premium value
  exchangeTxn: TC.exchangeTxnRate, // on both sides
  sebi: TC.sebiRate,
  stampOnBuy: TC.stampDutyRate,
  gst: TC.gstRate,             // on brokerage, exchange charge and SEBI fee
};

const DAY_MS = 86_400_000;
const EXPIRY_CLOSE = "15:30:00";

// NSE expiry calendar. NIFTY weekly: Thursday until 2025-08-31, Tuesday from 2025-09-01. BANKNIFTY weekly (Wednesday) ended after
// 2024-11-13. BANKNIFTY monthly: last Thursday from 2024-11-14 to 2025-08-31, last Tuesday from 2025-09-01 (NSE circular
// FAOP/68685, 23 Jun 2025, and FAOP/68747, 25 Jun 2025; see time.ts). An expiry on an NSE holiday or a non-regular session
// moves to the previous trading day (time.ts).
// shortcut: the holiday list in time.ts covers 2025-08 onward and 2026, so earlier holiday-shifted expiries are not moved.
const NIFTY_TUESDAY_FROM = "2025-09-01";
const BANKNIFTY_WEEKLY_LAST = "2024-11-13";
// NSE moved every index and stock expiry to Tuesday from this date; BSE moved SENSEX to Thursday.
const NSE_TUESDAY_FROM = "2025-09-01";
const addDaysYmd = (ymd: string, n: number) => new Date(Date.parse(`${ymd}T12:00:00+05:30`) + n * DAY_MS).toISOString().slice(0, 10);
const dowOf = (ymd: string) => new Date(Date.parse(`${ymd}T12:00:00+05:30`)).getUTCDay();
const isLastWeekdayOfMonth = (ymd: string, dow: number) => dowOf(ymd) === dow && addDaysYmd(ymd, 7).slice(5, 7) !== ymd.slice(5, 7);
// NSE monthly contract: last Thursday of the month, last Tuesday from 2025-09-01.
const isNseMonthly = (ymd: string) => isLastWeekdayOfMonth(ymd, ymd >= NSE_TUESDAY_FROM ? 2 : 4);

// Whether `ymd` is a nominal expiry date before any holiday shift.
function isNominalExpiry(index: IndexId, ymd: string): boolean {
  if (index === "NIFTY") return dowOf(ymd) === (ymd >= NIFTY_TUESDAY_FROM ? 2 : 4);
  if (ymd <= BANKNIFTY_WEEKLY_LAST) return dowOf(ymd) === 3;
  return isNseMonthly(ymd); // monthly only after the last weekly
}

// The first nominal expiry on or after `day` (IST YYYY-MM-DD), moved back to a regular session when it falls on a holiday.
function nextExpiry(day: string, isNominal: (ymd: string) => boolean, label: string): string {
  for (let k = 0; k <= 62; k++) {
    const nominal = addDaysYmd(day, k);
    if (!isNominal(nominal)) continue;
    let actual = nominal;
    while (!isRegularSession(actual)) actual = addDaysYmd(actual, -1);
    if (actual >= day) return actual;
  }
  throw new Error(`no ${label} expiry found within 62 days of ${day}`);
}

// The contract expiry on or after `day` (IST YYYY-MM-DD), with NSE holidays and special sessions moved back to a regular day.
export function expiryOn(index: IndexId, day: string): string {
  return nextExpiry(day, (ymd) => isNominalExpiry(index, ymd), index);
}

// NSE monthly expiry on or after `day`: stock options, and the index monthlies (last Thursday, last Tuesday from 2025-09-01).
export function nseMonthlyExpiryOn(day: string): string {
  return nextExpiry(day, isNseMonthly, "NSE monthly");
}

// 2026 runner calendars. NIFTY weekly Tuesday (monthly = last Tuesday); SENSEX weekly Thursday (monthly = last Thursday);
// BANKNIFTY, FINNIFTY and MIDCPNIFTY monthly only, last Tuesday. No intraday history exists for SENSEX, FINNIFTY or
// MIDCPNIFTY, so their calendars before 2025-09-01 are not modelled and throw. SENSEX holidays use the NSE list (time.ts).
export type RunnerIndexId = IndexId | "SENSEX" | "FINNIFTY" | "MIDCPNIFTY";
export function runnerExpiryOn(index: RunnerIndexId, day: string): string {
  if (index === "NIFTY" || index === "BANKNIFTY") return expiryOn(index, day);
  if (day < NSE_TUESDAY_FROM) throw new Error(`${index} expiry calendar before ${NSE_TUESDAY_FROM} is not modelled`);
  if (index === "SENSEX") return nextExpiry(day, (ymd) => dowOf(ymd) === 4, index);
  return nseMonthlyExpiryOn(day);
}

// Black-Scholes premium at spot `spot`, `now` (ms-precise), for the contract expiring at the close of `expiry`.
export function modelPremium(index: IndexId, spot: number, strike: number, type: OptionType, now: Date, expiry: string): number {
  return premiumAt(INDEX_OPTION_SPECS[index].vol, spot, strike, type, now, expiry);
}

function premiumAt(vol: number, spot: number, strike: number, type: OptionType, now: Date, expiry: string): number {
  const end = Date.parse(`${expiry}T${EXPIRY_CLOSE}+05:30`);
  const tYears = Math.max((end - now.getTime()) / (365 * DAY_MS), 1 / (365 * 24 * 60));
  const price = greeks({ spot, strike, tYears, rate: OPTION_ASSUMPTIONS.rate, vol, type }).price;
  return Math.max(price, 0.05);
}

export function strikeFor(index: IndexId, spot: number, type: OptionType, moneyness: Moneyness): number {
  return strikeWith(INDEX_OPTION_SPECS[index].step, spot, type, moneyness);
}

function strikeWith(step: number, spot: number, type: OptionType, moneyness: Moneyness): number {
  const atm = Math.round(spot / step) * step;
  if (moneyness === "ATM") return atm;
  return type === "CE" ? atm + step : atm - step;
}

// Bid-ask spread as a fraction of premium: the liquid case and the stress case the report prints side by side.
export const SPREAD_LIQUID = 0.0035;
export const SPREAD_STRESS = OPTION_ASSUMPTIONS.spreadPct;
const halfSpread = (premium: number, spreadPct: number) => Math.max(OPTION_ASSUMPTIONS.spreadMinRupees, spreadPct * premium) / 2;

// NSE option charges for one round trip of `qty` units (brokerage per order, STT on the sell, exchange, SEBI, stamp, GST).
export function optionChargesRupees(buyPremium: number, sellPremium: number, qty: number): number {
  return costsFor(
    [{ side: "BUY", price: buyPremium, quantity: qty }, { side: "SELL", price: sellPremium, quantity: qty }],
    BASIC_PLAN_COSTS,
  ).totalCosts;
}

export interface OptionTrade {
  profile: LabProfile;
  index: string;        // an IndexId for the index lanes; the model id (e.g. a stock symbol) for the runner
  moneyness: Moneyness;
  date: string;
  direction: "LONG" | "SHORT";
  kind: string;
  signalTime: string;
  expiry: string;
  strike: number;
  fill: number;
  exitTime: string;
  exitPremium: number;
  exitReason: string;
  minutesHeld: number;
  grossR: number;
  netR: number;
}

function settle(
  base: { profile: LabProfile; index: string; moneyness: Moneyness; date: string; direction: "LONG" | "SHORT"; kind: string; signalTime: string; expiry: string; strike: number; fill: number; risk: number; entryMs: number; lot: number; spreadPct: number },
  exitMid: number, exitTime: string, exitReason: string,
): OptionTrade {
  const exitSell = Math.max(0, exitMid - halfSpread(exitMid, base.spreadPct));
  const grossR = (exitSell - base.fill) / base.risk;
  const netRupees = (exitSell - base.fill) * base.lot - optionChargesRupees(base.fill, exitSell, base.lot);
  return {
    profile: base.profile, index: base.index, moneyness: base.moneyness, date: base.date, direction: base.direction, kind: base.kind,
    signalTime: base.signalTime, expiry: base.expiry, strike: base.strike, fill: base.fill, exitTime, exitPremium: exitSell, exitReason,
    minutesHeld: Math.round((Date.parse(exitTime) - base.entryMs) / 60_000),
    grossR: Math.round(grossR * 1000) / 1000,
    netR: Math.round((netRupees / (base.risk * base.lot)) * 1000) / 1000,
  };
}

// One intraday signal on the index's 5m session: entry at the signal bar's close premium, the profile's premium stop, target,
// breakeven and peak trail, the timed hold (when `timed`) and the 15:15 square-off. Adverse extremes are checked before favourable
// ones, so an ambiguous bar books the stop.
export function simulateOptionSignal(
  signal: LabSignal, session: Candle[], index: IndexId, moneyness: Moneyness, timed: boolean, spreadPct = OPTION_ASSUMPTIONS.spreadPct,
): OptionTrade | null {
  const k = session.findIndex((c) => c.timestamp === signal.signalTime);
  if (k < 0) return null;
  const rules = LAB_RULES[signal.profile];
  const spec = INDEX_OPTION_SPECS[index];
  const long = signal.direction === "LONG";
  const type: OptionType = long ? "CE" : "PE";
  const entryMs = Date.parse(signal.signalTime);
  const expiry = expiryOn(index, istDate(signal.signalTime));
  const strike = strikeFor(index, signal.entry, type, moneyness);
  const mid0 = modelPremium(index, signal.entry, strike, type, new Date(entryMs), expiry);
  const fill = mid0 + halfSpread(mid0, spreadPct);
  const risk = fill * rules.stopPct;
  const target = fill * (1 + rules.targetPct);
  const base = { profile: signal.profile, index, moneyness, date: istDate(signal.signalTime), direction: signal.direction, kind: signal.kind, signalTime: signal.signalTime, expiry, strike, fill, risk, entryMs, lot: spec.lot, spreadPct };
  const premium = (spot: number, at: string) => modelPremium(index, spot, strike, type, new Date(at), expiry);

  let stop = fill * (1 - rules.stopPct);
  let peak = fill;
  let armed = false;
  for (let j = k + 1; j < session.length; j++) {
    const bar = session[j]!;
    const adverse = premium(long ? bar.low : bar.high, bar.timestamp);
    const favour = premium(long ? bar.high : bar.low, bar.timestamp);
    if (adverse <= stop) {
      const open = premium(bar.open, bar.timestamp);
      const level = Math.min(stop, open);
      const reason = stop > fill + 1e-9 ? "TRAILING_SL" : armed ? "BREAKEVEN_STOP" : "STOP_LOSS";
      return settle(base, level, bar.timestamp, reason);
    }
    if (favour >= target) return settle(base, target, bar.timestamp, "TARGET");
    peak = Math.max(peak, favour);
    if (rules.breakevenR !== null && peak >= fill * (1 + rules.breakevenR * rules.stopPct)) {
      armed = true;
      stop = Math.max(stop, fill);
    }
    if (armed && rules.trailPct > 0) stop = Math.max(stop, peak * (1 - rules.trailPct));
    const held = (Date.parse(bar.timestamp) - entryMs) / 60_000;
    if (timed && held >= rules.timeExitMinutes) return settle(base, premium(bar.close, bar.timestamp), bar.timestamp, rules.timeExitReason);
    if (istMinute(bar.timestamp) >= SQUARE_OFF_MIN || j === session.length - 1) {
      return settle(base, premium(bar.close, bar.timestamp), bar.timestamp, "EOD_SQUARE_OFF");
    }
  }
  return null;
}

// Intraday index lane over a 1-minute index series: the same scanner and busy-gate as the underlying replay (one open trade
// per index per profile), priced through the option model.
export function replayIndexLane(
  profile: "lab-candle-5m" | "lab-scalp-2m", minuteBars: Candle[], index: IndexId, moneyness: Moneyness, timed: boolean, spreadPct = OPTION_ASSUMPTIONS.spreadPct,
): OptionTrade[] {
  const sessions = resampleSessions(minuteBars, 5);
  const out: OptionTrade[] = [];
  for (let s = 0; s < sessions.length; s++) {
    const session = sessions[s]!;
    let busyUntil = -Infinity;
    const signals = profile === "lab-candle-5m" ? scanCandle5m(session, dailyContext(sessions, s)) : scanPullback5m(session);
    for (const signal of signals) {
      if (Date.parse(signal.signalTime) < busyUntil) continue;
      const trade = simulateOptionSignal(signal, session, index, moneyness, timed, spreadPct);
      if (!trade) continue;
      out.push(trade);
      busyUntil = Date.parse(trade.exitTime);
    }
  }
  return out;
}

// Option Runner Lab over a 1-minute index series: enters on the afternoon signal, holds overnight on the entry contract, and
// exits through the runner's own rules: the 09:15–09:20 gap exit, the stop ladder (runnerStop), the 14:30 expiry cutoff and the
// 2-day cap while not trailing above entry.
export function replayIndexRunner(minuteBars: Candle[], index: IndexId, moneyness: Moneyness = "ATM", spreadPct = OPTION_ASSUMPTIONS.spreadPct): OptionTrade[] {
  return replayRunner(minuteBars, indexModel(index), moneyness, spreadPct);
}

// The runner on any underlying model (index or stock). A signal more than 5 trading days from its expiry also needs
// RVOL >= 1.8x (runnerExpiryGate); `gated` counts the signals that gate refused.
export function replayRunner(
  minuteBars: Candle[], model: UnderlyingModel, moneyness: Moneyness = "ATM", spreadPct = OPTION_ASSUMPTIONS.spreadPct,
  gated: { farDte: number; unspecified?: number } = { farDte: 0 },
): OptionTrade[] {
  const rules = LAB_RULES["lab-options-runner"];
  const runner = rules.runner!;
  const sessions = resampleSessions(minuteBars, 5);
  const out: OptionTrade[] = [];
  let open: RunnerPosition | null = null;

  for (let s = 0; s < sessions.length; s++) {
    const session = sessions[s]!;
    const prevClose = s > 0 ? sessions[s - 1]![sessions[s - 1]!.length - 1]!.close : null;
    if (!open) {
      let picked: { signal: LabSignal; k: number; day: string; expiry: string } | null = null;
      for (const signal of scanAfternoonRunner(session, rules, dailyContext(sessions, s))) {
        const day = istDate(signal.signalTime);
        const k = session.findIndex((c) => c.timestamp === signal.signalTime);
        // An expiry-day entry after the zero-DTE minute rolls to the next expiry (collector behaviour).
        if (model.entryAllowed && !model.entryAllowed(day)) { gated.unspecified = (gated.unspecified ?? 0) + 1; continue; }
        let expiry = model.expiry(day);
        if (expiry === day && istMinute(signal.signalTime) >= runner.zeroDteAfterMinute) expiry = model.expiry(addDaysYmd(day, 1));
        if (runnerExpiryGate(tradingDaysAfter(day, expiry), runnerRvolAt(session, k)) !== null) { gated.farDte++; continue; }
        picked = { signal, k, day, expiry };
        break;
      }
      if (!picked) continue;
      const { signal, k, day, expiry } = picked;
      const entryMs = Date.parse(signal.signalTime);
      const type: OptionType = signal.direction === "LONG" ? "CE" : "PE";
      const vol = model.vol(day);
      const strike = strikeWith(model.step(signal.entry), signal.entry, type, moneyness);
      const mid0 = premiumAt(vol, signal.entry, strike, type, new Date(entryMs), expiry);
      const fill = mid0 + halfSpread(mid0, spreadPct);
      const atr = runnerEntryRisk(signal.direction === "LONG" ? "BULLISH" : "BEARISH", session.slice(0, k + 1))?.atr ?? 0;
      open = {
        signal, entryDay: day, expiry, strike, type, fill, peak: fill, atr, entryMs, direction: signal.direction, kind: signal.kind,
        risk: fill * rules.stopPct, moneyness, spreadPct, vol, lot: model.lot(signal.entry, day),
      };
      // Walk the rest of the entry session first.
      const trade = walkRunner(open, session.slice(k + 1), prevClose, model.id, rules, runner);
      if (trade) { out.push(trade); open = null; }
      continue;
    }
    const trade = walkRunner(open, session, prevClose, model.id, rules, runner);
    if (trade) { out.push(trade); open = null; }
  }
  return out;
}

interface RunnerPosition {
  signal: LabSignal;
  entryDay: string;
  expiry: string;
  strike: number;
  type: OptionType;
  fill: number;
  peak: number;
  atr: number;
  entryMs: number;
  direction: "LONG" | "SHORT";
  kind: string;
  risk: number;
  moneyness: Moneyness;
  spreadPct: number;
  vol: number;          // fixed at entry for the whole hold
  lot: number;
}

// Walks one session of an open runner position. Returns the trade when it closes, null while it stays open.
function walkRunner(pos: RunnerPosition, bars: Candle[], prevClose: number | null, id: string, rules: LabRules, runner: RunnerRules): OptionTrade | null {
  const long = pos.direction === "LONG";
  const premium = (spot: number, at: string) => premiumAt(pos.vol, spot, pos.strike, pos.type, new Date(at), pos.expiry);
  const build = (exitMid: number, exitTime: string, reason: string): OptionTrade => settle({
    profile: "lab-options-runner", index: id, moneyness: pos.moneyness, date: pos.entryDay, direction: pos.direction, kind: pos.kind,
    signalTime: pos.signal.signalTime, expiry: pos.expiry, strike: pos.strike, fill: pos.fill, risk: pos.risk, entryMs: pos.entryMs, lot: pos.lot,
    spreadPct: pos.spreadPct,
  }, exitMid, exitTime, reason);

  for (const bar of bars) {
    const now = new Date(bar.timestamp);
    const gapTriggered = prevClose !== null && pos.atr > 0 && runnerGapExit(
      { direction: pos.direction, entryDay: pos.entryDay, atr: pos.atr, prevClose, spot: bar.open }, now, runner,
    );
    if (gapTriggered) return build(premium(bar.open, bar.timestamp), bar.timestamp, "OVERNIGHT_GAP_EXIT");

    const stopLevel = runnerStop(pos.fill, pos.peak, rules) ?? pos.fill * (1 - rules.stopPct);
    const trailing = runnerTrailingActive(pos.fill, pos.peak, stopLevel, rules);
    const adverse = premium(long ? bar.low : bar.high, bar.timestamp);
    if (adverse <= stopLevel) {
      const open = premium(bar.open, bar.timestamp);
      return build(Math.min(stopLevel, open), bar.timestamp, trailing ? "TRAILING_SL" : "STOP_LOSS");
    }
    const timeExit = runnerTimeExit(new Date(pos.entryMs), pos.expiry, now, runner, trailing);
    if (timeExit) return build(premium(bar.close, bar.timestamp), bar.timestamp, timeExit);
    pos.peak = Math.max(pos.peak, premium(long ? bar.high : bar.low, bar.timestamp));
  }
  return null;
}

export interface OptionSummary {
  trades: number;
  winRate: number | null;
  grossR: number;
  netR: number;
  pfGross: number | null;
  pfNet: number | null;
}

function pf(values: number[]): number | null {
  const gains = values.filter((v) => v > 0).reduce((a, v) => a + v, 0);
  const losses = -values.filter((v) => v < 0).reduce((a, v) => a + v, 0);
  return losses > 0 ? Math.round((gains / losses) * 100) / 100 : null;
}

export function summarizeOptionTrades(trades: OptionTrade[]): OptionSummary {
  const g = trades.map((t) => t.grossR);
  const n = trades.map((t) => t.netR);
  return {
    trades: trades.length,
    winRate: trades.length ? Math.round((trades.filter((t) => t.netR > 0).length / trades.length) * 1000) / 1000 : null,
    grossR: Math.round(g.reduce((a, v) => a + v, 0) * 100) / 100,
    netR: Math.round(n.reduce((a, v) => a + v, 0) * 100) / 100,
    pfGross: pf(g),
    pfNet: pf(n),
  };
}
