// NIFTY Confluence Scanner (lab-nifty-confluence). NIFTY ATM options only, paper only, behind CONFLUENCE_NIFTY_SCANNER=on
// (default off). Exec-V1 is not touched.
//
// Rules (fixed for the forward test; no parameter tuning while it runs):
//   Window: the signal 5m bar opens 09:20–13:59 IST. One trade per day. Entry at the ATM ask.
//   Layer 1: a fresh break. The 5m close is above the previous day high (CE) or below the previous day low (PE), and the
//     previous close was on the other side. The close is on the trend side of VWAP, the candle is trend-coloured with body
//     above 50% of its range, and futures volume is above 1.2x the mean of the prior 10 bars.
//   Layer 2: live OI unwinding at ATM over a rolling 15-minute window, from the in-memory OI ring (not prev_oi). CE needs
//     call OI down and put OI flat or up. PE is the inverse. The window needs at least 14 minutes of history.
//   Layer 3: at least 4 of the 5 heavyweights (HDFCBANK, RELIANCE, ICICIBANK, INFY, TCS) above their previous close for CE,
//     below it for PE, from quotes no older than 150 s.
//   Exit: fixed stop at entry − 20 points, fixed target at entry + 30 points, EOD square-off. No breakeven, trail or
//     momentum exits.
//   Sanity: entry at or below ₹30 is skipped. 0-DTE is allowed before 13:30 (tagged). After 13:30 on an expiry day the
//     trade rolls to the next expiry.
//
// PRE-REGISTERED EVALUATION, fixed before trade #1:
//   Judge the lane after 20 closed paper trades. PASS needs a win rate of at least 50% AND net P&L above zero after costs.
//   EARLY FAIL: a win rate under 30% over the first 10 closed trades. Anything else keeps collecting. No tuning mid-test.
import fs from "node:fs";
import path from "node:path";
import type { Candle, ConstituentQuote } from "../types.ts";
import { averageVolume, bodyShare, istDate, istMinute, runningVwap } from "./bars.ts";
import type { ConfluenceMeta } from "./profiles.ts";
import { CONFLUENCE_MIN_PREMIUM, CONFLUENCE_STOP_POINTS, CONFLUENCE_TARGET_POINTS, CONFLUENCE_ACCOUNT_CAPITAL } from "./profiles.ts";
import { dataRoot } from "../dataRoot.ts";
import { BREADTH_NEUTRAL_TOLERANCE_PCT } from "../services/breadthConfig.ts";
import { isExpiryToday } from "../services/executionFilters.ts";

export const CONFLUENCE_STRATEGY_VERSION = "confluence-nifty/v1 (2026-12-15)";
export const CONFLUENCE_ENTRY_FROM_MIN = 9 * 60 + 20;
export const CONFLUENCE_ENTRY_TO_MIN = 14 * 60;
export const CONFLUENCE_ROLL_MIN = 13 * 60 + 30; // on an expiry day from this minute the contract rolls to the next expiry
export const CONFLUENCE_NEXT_EXPIRY_FEED_MIN = 13 * 60; // from this minute the next expiry's OI is recorded, so the roll has history
export const CONFLUENCE_OI_WINDOW_MS = 15 * 60_000;
const OI_MIN_HISTORY_MS = 14 * 60_000;
const OI_RING_KEEP_MS = CONFLUENCE_OI_WINDOW_MS + 2 * 60_000;
const VOLUME_LOOKBACK = 10;
const VOLUME_RATIO_MIN = 1.2;
const BODY_SHARE_MIN = 0.5;
export const HEAVYWEIGHTS = ["HDFCBANK", "RELIANCE", "ICICIBANK", "INFY", "TCS"] as const;
const HEAVY_NEEDED = 4;
const QUOTE_FRESH_MS = 150_000;
const OI_STRIKES_EACH_SIDE = 10;

export function confluenceEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.CONFLUENCE_NIFTY_SCANNER === "on";
}

export type Direction = "CE" | "PE";

export interface Layer1Hit {
  direction: Direction;
  signalTime: string;
  open: number;
  close: number;
  previousClose: number;
  breakLevel: number;
  vwap: number;
  volumeRatio: number;
  bodyShare: number;
}
export type Verdict<T> = ({ ok: true } & T) | { ok: false; reason: string };

// Layer 1 reads only the last completed bar. `bars` is every completed 5m bar with futures volume, oldest first.
export function layer1(bars: Candle[], daily: { previousHigh?: number; previousLow?: number } | null): Verdict<{ hit: Layer1Hit }> {
  const i = bars.length - 1;
  if (i < 1) return { ok: false, reason: "NO_BARS" };
  const bar = bars[i]!;
  const prev = bars[i - 1]!;
  const m = istMinute(bar.timestamp);
  if (m < CONFLUENCE_ENTRY_FROM_MIN || m >= CONFLUENCE_ENTRY_TO_MIN) return { ok: false, reason: "OUTSIDE_WINDOW" };
  const pdh = daily?.previousHigh;
  const pdl = daily?.previousLow;
  if (pdh === undefined || pdl === undefined) return { ok: false, reason: "NO_PRIOR_SESSION" };
  if (bar.volume === null) return { ok: false, reason: "NO_FUTURES_VOLUME" };

  const today = istDate(bar.timestamp);
  const session = bars.filter((c) => istDate(c.timestamp) === today);
  const vwap = runningVwap(session, session.length - 1);
  if (vwap === null) return { ok: false, reason: "NO_VWAP" };
  const avg = averageVolume(bars, i, VOLUME_LOOKBACK, VOLUME_LOOKBACK);
  if (avg === null || !(avg > 0)) return { ok: false, reason: "VOLUME_HISTORY_SHORT" };

  let direction: Direction;
  let breakLevel: number;
  if (bar.close > pdh && prev.close <= pdh) {
    direction = "CE";
    breakLevel = pdh;
  } else if (bar.close < pdl && prev.close >= pdl) {
    direction = "PE";
    breakLevel = pdl;
  } else {
    return { ok: false, reason: "NO_FRESH_BREAK" };
  }
  const onSide = direction === "CE" ? bar.close > vwap && bar.close > bar.open : bar.close < vwap && bar.close < bar.open;
  if (!onSide) return { ok: false, reason: direction === "CE" ? "NOT_GREEN_ABOVE_VWAP" : "NOT_RED_BELOW_VWAP" };
  const body = bodyShare(bar);
  if (!(body > BODY_SHARE_MIN)) return { ok: false, reason: "WEAK_BODY" };
  const volumeRatio = bar.volume / avg;
  if (!(volumeRatio > VOLUME_RATIO_MIN)) return { ok: false, reason: "LOW_VOLUME" };
  return {
    ok: true,
    hit: { direction, signalTime: bar.timestamp, open: bar.open, close: bar.close, previousClose: prev.close, breakLevel, vwap, volumeRatio, bodyShare: body },
  };
}

// The volume baseline from the prior session: its last 10 completed bars, prepended to today's bars so the 10-bar volume
// rule has history from 09:20. Today's bars are never returned. Empty when no prior session is in `bars`.
// shortcut: the seed is the prior session's closing hour, so 09:20 volume is measured against a hotter-than-midday baseline; revisit after Day-1 volume ratios are logged.
export function priorSessionSeed(bars: Candle[], today: string): Candle[] {
  const prior = bars.filter((c) => istDate(c.timestamp) < today);
  const lastDay = prior.map((c) => istDate(c.timestamp)).sort().at(-1);
  if (!lastDay) return [];
  return prior.filter((c) => istDate(c.timestamp) === lastDay).slice(-VOLUME_LOOKBACK);
}

// ── Layer 2: rolling OI ring (in memory, one writer, lost on restart) ────────────────────────────

export interface ChainLeg { oi: number; ask: number | null; delta: number | null; ltp: number; volume: number; iv: number | null; instrumentKey?: string | null }
export interface ChainRow { strike: number; call: ChainLeg; put: ChainLeg }

export interface OiStats {
  ready: boolean;          // at least OI_MIN_HISTORY_MS of samples inside the window
  spanMs: number;          // age of the oldest sample in the window
  ceFrom: number; ceNow: number; peFrom: number; peNow: number;
  ceDelta: number; peDelta: number;
  ticks: number;           // consecutive samples where call or put OI changed
}

export class OiRing {
  private readonly series = new Map<string, { at: number; ce: number; pe: number }[]>();

  // Records the strikes nearest spot for one expiry at one cycle. Samples older than the window are dropped.
  record(expiry: string, rows: ChainRow[], spot: number, at: number): void {
    const nearest = [...rows].sort((a, b) => Math.abs(a.strike - spot) - Math.abs(b.strike - spot)).slice(0, OI_STRIKES_EACH_SIDE * 2 + 1);
    for (const row of nearest) {
      const key = `${expiry}|${row.strike}`;
      const list = this.series.get(key) ?? [];
      list.push({ at, ce: row.call.oi, pe: row.put.oi });
      this.series.set(key, list.filter((s) => at - s.at <= OI_RING_KEEP_MS));
    }
  }

  stats(expiry: string, strike: number, now: number): OiStats | null {
    const all = this.series.get(`${expiry}|${strike}`);
    if (!all) return null;
    const win = all.filter((s) => now - s.at <= CONFLUENCE_OI_WINDOW_MS && s.at <= now);
    if (win.length < 2) return null;
    const first = win[0]!;
    const last = win[win.length - 1]!;
    let ticks = 0;
    for (let k = 1; k < win.length; k++) if (win[k]!.ce !== win[k - 1]!.ce || win[k]!.pe !== win[k - 1]!.pe) ticks++;
    const spanMs = now - first.at;
    return {
      ready: spanMs >= OI_MIN_HISTORY_MS,
      spanMs,
      ceFrom: first.ce, ceNow: last.ce, peFrom: first.pe, peNow: last.pe,
      ceDelta: last.ce - first.ce, peDelta: last.pe - first.pe,
      ticks,
    };
  }
}

export function layer2(direction: Direction, stats: OiStats | null): Verdict<{ ceChangePct: number | null; peChangePct: number | null; ticks: number; spanMs: number }> {
  if (!stats) return { ok: false, reason: "OI_NO_HISTORY" };
  if (!stats.ready) return { ok: false, reason: "OI_HISTORY_SHORT" };
  const pct = (from: number, delta: number) => (from > 0 ? Math.round((delta / from) * 10000) / 100 : null);
  const out = { ceChangePct: pct(stats.ceFrom, stats.ceDelta), peChangePct: pct(stats.peFrom, stats.peDelta), ticks: stats.ticks, spanMs: stats.spanMs };
  if (direction === "CE") {
    if (stats.ceDelta < 0 && stats.peDelta >= 0) return { ok: true, ...out };
    return { ok: false, reason: "CE_OI_NOT_UNWINDING" };
  }
  if (stats.peDelta < 0 && stats.ceDelta >= 0) return { ok: true, ...out };
  return { ok: false, reason: "PE_OI_NOT_UNWINDING" };
}

// ── Layer 3: heavyweights, on the same definition as breadth (above or below previous close, with its neutral band) ──

export function layer3(direction: Direction, constituents: ConstituentQuote[] | undefined, now: number): Verdict<{ green: number; total: number }> {
  let green = 0;
  for (const symbol of HEAVYWEIGHTS) {
    const q = constituents?.find((c) => c.symbol === symbol);
    const ts = q?.timestamp ? Date.parse(q.timestamp) : NaN;
    if (!q || !Number.isFinite(ts) || Math.abs(now - ts) > QUOTE_FRESH_MS || !(q.previousClose > 0)) continue;
    const changePct = ((q.lastPrice - q.previousClose) / q.previousClose) * 100;
    if (direction === "CE" ? changePct > BREADTH_NEUTRAL_TOLERANCE_PCT : changePct < -BREADTH_NEUTRAL_TOLERANCE_PCT) green++;
  }
  const total = HEAVYWEIGHTS.length;
  if (green >= HEAVY_NEEDED) return { ok: true, green, total };
  return { ok: false, reason: `HEAVYWEIGHTS_${green}_OF_${total}` };
}

// ── Sizing and levels ─────────────────────────────────────────────────────────────────────────

// Fixed points on the option premium. Used at collection and again at open with the fresh entry.
export function confluenceLevels(entry: number): { stop: number; target: number } {
  return { stop: entry - CONFLUENCE_STOP_POINTS, target: entry + CONFLUENCE_TARGET_POINTS };
}

export function confluencePlan(premium: number | null, lotSize: number | null): Verdict<{ entry: number; stop: number; target: number }> {
  if (premium === null || !(premium > 0) || lotSize === null || !(lotSize > 0)) return { ok: false, reason: "ONE_LOT_UNPRICED" };
  if (premium <= CONFLUENCE_MIN_PREMIUM) return { ok: false, reason: `PREMIUM_AT_OR_BELOW_${CONFLUENCE_MIN_PREMIUM}` };
  if (premium * lotSize > CONFLUENCE_ACCOUNT_CAPITAL) return { ok: false, reason: "ONE_LOT_OVER_CAPITAL" };
  return { ok: true, entry: premium, ...confluenceLevels(premium) };
}

// Which contract to trade: the front expiry, or the next one once an expiry day passes 13:30 IST.
export function usesNextExpiry(frontExpiry: string, now: Date): boolean {
  return isExpiryToday(frontExpiry, now) && istMinute(now.toISOString()) >= CONFLUENCE_ROLL_MIN;
}

// Nearest strike to spot; ties go to the lower strike (same rule as the lab's ATM pick).
export function atmRowOf(rows: ChainRow[], spot: number): ChainRow | null {
  let best: ChainRow | null = null;
  for (const r of rows) {
    if (!best) { best = r; continue; }
    const d = Math.abs(r.strike - spot);
    const bd = Math.abs(best.strike - spot);
    if (d < bd || (d === bd && r.strike < best.strike)) best = r;
  }
  return best;
}

// The pre-registered verdict (see the header). Net P&L is the realised P&L of each closed trade, in rupees.
export function confluenceVerdict(closed: { win: boolean; netPnl: number }[]): { status: "COLLECTING" | "PASS" | "FAIL" | "EARLY_FAIL"; detail: string } {
  if (closed.length >= 10) {
    const first10 = closed.slice(0, 10);
    const wr10 = first10.filter((t) => t.win).length / 10;
    if (wr10 < 0.3) return { status: "EARLY_FAIL", detail: `win rate ${Math.round(wr10 * 100)}% after 10 trades (below 30%)` };
  }
  if (closed.length < 20) return { status: "COLLECTING", detail: `${closed.length} of 20 closed trades` };
  const first20 = closed.slice(0, 20);
  const wr = first20.filter((t) => t.win).length / 20;
  const net = first20.reduce((sum, t) => sum + t.netPnl, 0);
  const pass = wr >= 0.5 && net > 0;
  return { status: pass ? "PASS" : "FAIL", detail: `win rate ${Math.round(wr * 100)}%, net ₹${Math.round(net)} over 20 trades` };
}

// ── Logging: every OI sample, every near-miss and every trigger, one JSON line each. Best-effort. ─────────────────────

export function appendConfluenceEvent(event: Record<string, unknown>): void {
  try {
    const dir = path.join(dataRoot(), "confluence-scanner");
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, "events.jsonl"), `${JSON.stringify(event)}\n`);
  } catch {
    // A disk fault must never block a scan.
  }
}

// ── One cycle ──────────────────────────────────────────────────────────────────────────────────

export interface ConfluenceSnapshot {
  expiry: string;
  spot: number;
  rows: ChainRow[];
  lotSize: number | null;
  constituents: ConstituentQuote[] | undefined;
  provenanceOk: boolean;
}

export interface ConfluenceCycleInput {
  now: Date;
  bars: Candle[];                              // completed 5m bars with futures volume, oldest first
  daily: { previousHigh?: number; previousLow?: number } | null;
  front: ConfluenceSnapshot;
  next: ConfluenceSnapshot | null;             // the next expiry; only fetched on an expiry day from 13:00
  breakerBlock: string | null;                 // the lane breaker's reason, or null when it allows a trade
  tradesToday: number;                         // confluence trades opened today (IST)
  openTrade: boolean;                          // a confluence trade is open now
  ring: OiRing;
  evaluatedBars: Set<string>;                  // signal bar times already decided (dedupe across cycles)
  log: (event: Record<string, unknown>) => void;
}

export type ConfluenceDecision =
  | { kind: "NONE"; reason: string }
  | { kind: "NEAR_MISS"; reason: string }
  | { kind: "TRADE"; direction: Direction; strike: number; expiry: string; ltp: number; instrumentKey: string | null;
      ask: number; iv: number | null; delta: number | null; oi: number; volume: number; spot: number; lotSize: number | null;
      entry: number; stop: number; target: number; meta: ConfluenceMeta; signalTime: string }
  // A valid signal after the daily paper cap is used. Watch only: nothing opens, nothing counts in the official 20-trade exam.
  | { kind: "WATCH"; direction: Direction; strike: number; expiry: string; ltp: number; instrumentKey: string | null;
      ask: number; stop: number; target: number; oi15mCePct: number | null; oi15mPePct: number | null; heavyweights: string;
      meta: ConfluenceMeta; signalTime: string; reasons: string[] };

export function runConfluenceCycle(input: ConfluenceCycleInput): ConfluenceDecision {
  const at = input.now.getTime();
  const feedFront = input.front.provenanceOk;
  if (feedFront) input.ring.record(input.front.expiry, input.front.rows, input.front.spot, at);
  if (input.next?.provenanceOk) input.ring.record(input.next.expiry, input.next.rows, input.next.spot, at);

  const rolled = usesNextExpiry(input.front.expiry, input.now);
  const active = rolled ? input.next : input.front;
  const inWindow = istMinute(input.now.toISOString()) >= CONFLUENCE_ENTRY_FROM_MIN && istMinute(input.now.toISOString()) < CONFLUENCE_ENTRY_TO_MIN;
  const atm = active ? atmRowOf(active.rows, active.spot) : null;
  const atmStats = active && atm ? input.ring.stats(active.expiry, atm.strike, at) : null;
  if (inWindow && active && atm) {
    input.log({
      event: "OI_SAMPLE", at: input.now.toISOString(), expiry: active.expiry, strike: atm.strike,
      ceOi: atm.call.oi, peOi: atm.put.oi, ticks: atmStats?.ticks ?? null, spanMin: atmStats ? Math.round(atmStats.spanMs / 60_000) : null,
    });
  }

  if (!input.bars.length) return { kind: "NONE", reason: "NO_BARS" };
  const l1 = layer1(input.bars, input.daily);
  if (!l1.ok) return { kind: "NONE", reason: l1.reason };
  const hit = l1.hit;
  if (input.evaluatedBars.has(hit.signalTime)) return { kind: "NONE", reason: "ALREADY_EVALUATED" };
  input.evaluatedBars.add(hit.signalTime);
  if (!active || !atm) return { kind: "NONE", reason: rolled ? "NEXT_EXPIRY_UNAVAILABLE" : "NO_CHAIN" };

  const l2 = layer2(hit.direction, atmStats);
  const l3 = layer3(hit.direction, active.constituents, at);
  const leg = hit.direction === "CE" ? atm.call : atm.put;
  const oppositeOi = hit.direction === "CE" ? atmStats?.peDelta : atmStats?.ceDelta;
  const sameOi = hit.direction === "CE" ? atmStats?.ceDelta : atmStats?.peDelta;
  if (!l2.ok || !l3.ok) {
    const reason = !l2.ok ? l2.reason : !l3.ok ? l3.reason : "";
    input.log({
      event: "NEAR_MISS", at: input.now.toISOString(), signalTime: hit.signalTime, direction: hit.direction, strike: atm.strike,
      expiry: active.expiry, optionLtp: leg.ltp, breakLevel: hit.breakLevel, volumeRatio: Math.round(hit.volumeRatio * 100) / 100,
      layer2: l2.ok ? "PASS" : l2.reason, layer3: l3.ok ? `PASS ${l3.green}/${l3.total}` : l3.reason,
      oiSameSideDelta: sameOi ?? null, oiOppositeSideDelta: oppositeOi ?? null, distinctOiTicks: atmStats?.ticks ?? null,
    });
    return { kind: "NEAR_MISS", reason };
  }
  const meta: ConfluenceMeta = {
    direction: hit.direction, strike: atm.strike, expiry: active.expiry, rolledToNextExpiry: rolled,
    expiryTag: isExpiryToday(active.expiry, input.now) ? "0-DTE" : null,
    breakLevel: hit.breakLevel, previousClose: hit.previousClose,
    volumeRatio: Math.round(hit.volumeRatio * 100) / 100, bodyShare: Math.round(hit.bodyShare * 100) / 100,
    oiWindowMinutes: CONFLUENCE_OI_WINDOW_MS / 60_000, oiSpanMinutes: Math.round((atmStats?.spanMs ?? 0) / 60_000),
    ceOiChangePct: l2.ok ? l2.ceChangePct : null, peOiChangePct: l2.ok ? l2.peChangePct : null,
    distinctOiTicks: atmStats?.ticks ?? 0,
    heavyweightGreen: l3.green, heavyweightTotal: l3.total,
  };

  // The daily paper cap is used: a valid 2nd signal is watch only. It is logged and alerted, never opened or scored.
  if (input.tradesToday >= 1) {
    if (!active.provenanceOk) return { kind: "NONE", reason: "PROVENANCE_NOT_LIVE" };
    const ask = leg.ask;
    if (ask === null || !(ask > CONFLUENCE_MIN_PREMIUM)) return { kind: "NONE", reason: `PREMIUM_AT_OR_BELOW_${CONFLUENCE_MIN_PREMIUM}` };
    const levels = confluenceLevels(ask);
    const heavyweights = `${l3.green}/${l3.total}`;
    const reasons = watchReasons(meta);
    input.log({
      event: "SECOND_SIGNAL_WATCH_ONLY", at: input.now.toISOString(), signalTime: hit.signalTime, direction: hit.direction,
      strike: atm.strike, expiry: active.expiry, instrumentKey: leg.instrumentKey ?? null, entryAsk: ask, entryLtp: leg.ltp,
      stop: levels.stop, target: levels.target, oi15mCePct: meta.ceOiChangePct, oi15mPePct: meta.peOiChangePct,
      oi15mCeDelta: atmStats?.ceDelta ?? null, oi15mPeDelta: atmStats?.peDelta ?? null, distinctOiTicks: meta.distinctOiTicks,
      heavyweights, reasons,
    });
    return {
      kind: "WATCH", direction: hit.direction, strike: atm.strike, expiry: active.expiry, ltp: leg.ltp,
      instrumentKey: leg.instrumentKey ?? null, ask, stop: levels.stop, target: levels.target,
      oi15mCePct: meta.ceOiChangePct, oi15mPePct: meta.peOiChangePct, heavyweights, meta, signalTime: hit.signalTime, reasons,
    };
  }
  if (input.openTrade) return { kind: "NONE", reason: "TRADE_ALREADY_OPEN" };
  if (input.breakerBlock !== null) return { kind: "NONE", reason: `BREAKER: ${input.breakerBlock}` };
  if (!active.provenanceOk) return { kind: "NONE", reason: "PROVENANCE_NOT_LIVE" };
  const plan = confluencePlan(leg.ask, active.lotSize);
  if (!plan.ok) return { kind: "NONE", reason: plan.reason };

  input.log({ event: "TRIGGERED", at: input.now.toISOString(), signalTime: hit.signalTime, direction: hit.direction, strike: atm.strike, expiry: active.expiry, ask: leg.ask, meta });
  return {
    kind: "TRADE", direction: hit.direction, strike: atm.strike, expiry: active.expiry, ltp: leg.ltp,
    instrumentKey: leg.instrumentKey ?? null, ask: plan.entry, iv: leg.iv, delta: leg.delta, oi: leg.oi, volume: leg.volume,
    spot: active.spot, lotSize: active.lotSize, entry: plan.entry, stop: plan.stop, target: plan.target, meta, signalTime: hit.signalTime,
  };
}

// ── 2nd-signal watch (watch only) ─────────────────────────────────────────────────────────────────

// The three confluence reasons, in words, for the alert and the card. The layer numbers match the header rules.
function watchReasons(m: ConfluenceMeta): string[] {
  const side = m.direction === "CE" ? "PDH" : "PDL";
  const oi = m.direction === "CE" ? m.ceOiChangePct : m.peOiChangePct;
  return [
    `Layer 1: ${side} ${m.breakLevel} broken on a fresh 5m close, volume ${m.volumeRatio}x the 10-bar baseline`,
    `Layer 2: ATM ${m.direction} OI ${oi ?? "n/a"}% over ${m.oiSpanMinutes} min (${m.distinctOiTicks} OI changes)`,
    `Layer 3: ${m.heavyweightGreen}/${m.heavyweightTotal} heavyweights ${m.direction === "CE" ? "above" : "below"} previous close`,
  ];
}

// Which path a decision takes. Only PAPER_OPEN reaches the paper book; WATCH_ONLY is logged and alerted, never opened or scored.
export type ConfluenceOutcome = "PAPER_OPEN" | "WATCH_ONLY" | "NONE";
export function confluenceOutcome(d: ConfluenceDecision): ConfluenceOutcome {
  return d.kind === "TRADE" ? "PAPER_OPEN" : d.kind === "WATCH" ? "WATCH_ONLY" : "NONE";
}

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// Telegram (HTML). The header and the watch-only line are fixed wording.
export function confluenceWatchText(d: Extract<ConfluenceDecision, { kind: "WATCH" }>): string {
  return [
    `👀 <b>[CONFLUENCE — 2ND SIGNAL WATCH ONLY] — NIFTY ATM ${d.direction}</b>`,
    `${d.strike} ${d.direction} · expiry ${escapeHtml(d.expiry)}${d.meta.expiryTag ? " (0-DTE)" : ""}`,
    `Entry ₹${d.ask} · SL ₹${d.stop} (−${CONFLUENCE_STOP_POINTS}) · Target ₹${d.target} (+${CONFLUENCE_TARGET_POINTS})`,
    `<b>Watch only — daily paper cap (1/day) already used.</b> No paper trade is opened and nothing counts in the 20-trade exam.`,
    ...d.reasons.map((r) => `• ${escapeHtml(r)}`),
  ].join("\n");
}

// One-line status for the lab row: what this bar's cycle decided. Shown on the dashboard in place of gate counts.
export function confluenceStatusText(d: ConfluenceDecision): string {
  switch (d.kind) {
    case "TRADE": return `${d.direction} break: paper trade opened`;
    case "WATCH": return `${d.direction} break: watch only (2nd signal, daily cap used)`;
    case "NEAR_MISS": return `${d.reason} (break seen, layers failed)`;
    case "NONE": return d.reason;
  }
}

export interface SecondSignalWatch {
  at: string; signalTime: string; direction: Direction; strike: number; expiry: string;
  entryAsk: number; stop: number; target: number; oi15mCePct: number | null; oi15mPePct: number | null;
  heavyweights: string; reasons: string[];
}

// Pure: the watch rows on one IST day from raw events-log lines, newest first, one row per bar and side.
export function parseSecondSignalWatches(lines: string[], day: string): SecondSignalWatch[] {
  const out: SecondSignalWatch[] = [];
  for (const line of lines) {
    if (!line.includes("SECOND_SIGNAL_WATCH_ONLY")) continue;
    let e: Record<string, unknown>;
    try { e = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    if (e.event !== "SECOND_SIGNAL_WATCH_ONLY" || typeof e.at !== "string" || istDate(e.at) !== day) continue;
    out.push({
      at: e.at, signalTime: String(e.signalTime), direction: e.direction as Direction, strike: Number(e.strike), expiry: String(e.expiry),
      entryAsk: Number(e.entryAsk), stop: Number(e.stop), target: Number(e.target),
      oi15mCePct: typeof e.oi15mCePct === "number" ? e.oi15mCePct : null, oi15mPePct: typeof e.oi15mPePct === "number" ? e.oi15mPePct : null,
      heavyweights: String(e.heavyweights), reasons: Array.isArray(e.reasons) ? e.reasons.map(String) : [],
    });
  }
  const seen = new Set<string>();
  return out
    .filter((w) => { const k = `${w.signalTime}|${w.direction}|${w.strike}`; if (seen.has(k)) return false; seen.add(k); return true; })
    .sort((a, b) => b.at.localeCompare(a.at));
}

// Best-effort read for the UI: a missing or unreadable log is an empty list, never a page error.
// shortcut: reads the whole events file per render, fine for one trading day of OI samples; tail the file once it grows.
export function readSecondSignalWatches(day: string): SecondSignalWatch[] {
  try {
    return parseSecondSignalWatches(fs.readFileSync(path.join(dataRoot(), "confluence-scanner", "events.jsonl"), "utf8").split("\n"), day);
  } catch {
    return [];
  }
}
