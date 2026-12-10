// Equity-V5 dual-regime portfolio, IN-SAMPLE 2021–2024 only. RESEARCH ONLY: writes .test-data/strategy-sprint/equity-v5/.
// Bars, delivery and NIFTY load through 2024-12-31; 2025–2026 is never read. There is no OOS mode: the OOS read waits for review.
//
// Breadth: breadthPct = share of the liquid universe (ALL_LIQUID_CONSTITUENTS with a verified daily series) closing above its
// EMA50 on that session. Stocks without an EMA50 yet are left out of that session's count.
//
// Arm A, breadth-gated trend breakout. Signal on the prior close, only when that session's breadthPct >= 55%:
//   Stage 2: close > EMA20 > EMA50 > EMA200, and the close breaks the highest close of the prior 20 sessions (the breakout).
//   Rank: percentile of 126-session RS (stock return minus NIFTY return) + percentile of the delivery surge
//         (DELIV_QTY / prior-20 average; a stock with no delivery history ranks last on that half).
//   Exits (the Swing-V4 house exits): stop 3.5x ATR(14) below entry, a 3.5x ATR chandelier trail from the highest high,
//         2 consecutive closes below EMA20, 60-session max hold.
// Arm B, quality large-cap mean reversion. Signal on the prior close, any breadth:
//   Universe: NIFTY 50 constituents (current membership) with a verified series.
//   Close > EMA200, RSI(2) < 10, close < EMA10, DELIV_QTY >= 1.2x its prior-20 average (no delivery history = no trade).
//   Rank: lowest RSI(2) first.
//   Exits: close > EMA5 (exit at that close), stop 2.5x ATR(14) below entry, 7-session max hold (exit at that close).
// Arm C, combined: one book, 4 shared slots. Each session fills free slots with Arm A candidates first (when breadth allows),
//   then Arm B candidates.
//
// Every variant: book ₹3,00,000 = 4 slots x ₹75,000 notional, one position per symbol. Entry fill at the next open + 0.05%;
// exits at the stop (min of open and stop) or the close, less 0.05%. Charges: roundTripDeliveryCharges (EQUITY_DELIVERY_COSTS).
// R = the planned stop distance x quantity. Drawdown: mark-to-market equity at each IS close (book + closed net + open at close).
// Bias: the universe is today's constituent list (survivorship), and Arm B uses today's NIFTY 50.
//
// Run from web/: node --experimental-strip-types scripts/research/equity-v5-dual-regime.ts
import * as fs from "node:fs";
import * as path from "node:path";
import { emaSeries, type DailyBar } from "../../src/lib/stockV2/swingV1.ts";
import { roundTripDeliveryCharges } from "../../src/lib/stockV2/risk.ts";
import { ALL_LIQUID_CONSTITUENTS, NIFTY_50 } from "../../src/lib/services/breadthConstituents.generated.ts";

// Modes:
//   (default)       IN-SAMPLE 2021–2024, arms A, B and C.
//   --oos-dry-run   the OOS code path on the IN-SAMPLE window (arms A and C), to check it before the read. NOT an OOS read.
//   --oos           the single pre-registered OOS read, entries 2025-01-01..2026-11-05, arms A and C. Refuses to run twice.
//                   Pre-set bar per arm (adjusted OOS = without the forced closes on the last bar): net PF >= 1.35,
//                   >= 40 trades, max MTM drawdown <= 30% of book, still net profitable without the largest winner.
type RunMode = "IS" | "OOS" | "DRY_RUN";
const RUN: RunMode = process.argv.includes("--oos") ? "OOS" : process.argv.includes("--oos-dry-run") ? "DRY_RUN" : "IS";

const ROOT = process.cwd();
const SERIES_DIR = path.join(ROOT, ".research-data", "upstox-daily-universe-verified-2026-11-08", "series");
const NIFTY_FILE = path.join(ROOT, ".research-data", "upstox-clean-2026-11-06-v1", "NSE_INDEX_Nifty_50__1d.json");
const CAL_FILE = path.join(ROOT, ".research-data", "upstox-daily-universe-verified-2026-11-08", "calendar.json");
const DELIV_FILE = path.join(ROOT, ".research-data", "nse-delivery-daily.json");
const OUT = path.join(ROOT, ".test-data", "strategy-sprint", "equity-v5");

const WARM_FROM = "2019-06-01"; // EMA200 and the 126-session RS need history before 2021
const START = RUN === "OOS" ? "2025-01-01" : "2021-01-01";
const END = RUN === "OOS" ? "2026-11-05" : "2024-12-31"; // hard cutoff: nothing after this is loaded (2026-11-05 = last bar)
const SLOTS = 4;
const CAP_PER_SLOT = 75_000;
const BOOK = SLOTS * CAP_PER_SLOT;
const SLIP = 0.0005;
const BREADTH_MIN = 0.55;
const RS_LOOKBACK = 126;
const BREAKOUT_LOOKBACK = 20;
const A_STOP_ATR = 3.5;
const A_TRAIL_ATR = 3.5;
const A_MAX_HOLD = 60;
const B_STOP_ATR = 2.5;
const B_MAX_HOLD = 7;
const B_RSI_MAX = 10;
const B_DELIV_MULT = 1.2;
const DELIV_LOOKBACK = 20;
const DELIV_MIN_HIST = 15;

// ── Data ─────────────────────────────────────────────────────────────────────
type RawRow = [string, number, number, number, number, number];
interface Prep {
  bars: DailyBar[]; byDate: Map<string, number>; closes: number[];
  e5: (number | null)[]; e10: (number | null)[]; e20: (number | null)[]; e50: (number | null)[]; e200: (number | null)[];
  atr14: (number | null)[]; rsi2: (number | null)[];
}
function smaOf(values: number[], period: number): (number | null)[] {
  const out: (number | null)[] = new Array(values.length).fill(null);
  for (let i = period - 1; i < values.length; i++) {
    let s = 0;
    for (let k = i - period + 1; k <= i; k++) s += values[k]!;
    out[i] = s / period;
  }
  return out;
}
// Wilder RSI.
function rsiSeries(closes: number[], n: number): (number | null)[] {
  const out: (number | null)[] = new Array(closes.length).fill(null);
  let gain = 0, loss = 0;
  for (let i = 1; i < closes.length; i++) {
    const d = closes[i]! - closes[i - 1]!;
    const up = Math.max(d, 0), dn = Math.max(-d, 0);
    if (i <= n) {
      gain += up; loss += dn;
      if (i < n) continue;
      gain /= n; loss /= n;
    } else {
      gain = (gain * (n - 1) + up) / n;
      loss = (loss * (n - 1) + dn) / n;
    }
    out[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  }
  return out;
}
function prepare(bars: DailyBar[]): Prep {
  const closes = bars.map((b) => b.close);
  const tr = bars.map((b, i) => (i === 0 ? b.high - b.low : Math.max(b.high - b.low, Math.abs(b.high - closes[i - 1]!), Math.abs(b.low - closes[i - 1]!))));
  const byDate = new Map<string, number>();
  bars.forEach((b, i) => byDate.set(b.date, i));
  return {
    bars, byDate, closes,
    e5: emaSeries(closes, 5), e10: emaSeries(closes, 10), e20: emaSeries(closes, 20), e50: emaSeries(closes, 50), e200: emaSeries(closes, 200),
    atr14: smaOf(tr, 14), rsi2: rsiSeries(closes, 2),
  };
}
function loadUniverse(): Map<string, Prep> {
  const out = new Map<string, Prep>();
  for (const c of ALL_LIQUID_CONSTITUENTS) {
    const file = path.join(SERIES_DIR, `${c.instrumentKey.replace(/[^A-Za-z0-9]+/g, "_")}__1d.json`);
    if (!fs.existsSync(file)) continue;
    const doc = JSON.parse(fs.readFileSync(file, "utf8")) as { bars: RawRow[] };
    const bars: DailyBar[] = doc.bars
      .map((r) => ({ date: r[0].slice(0, 10), open: r[1], high: r[2], low: r[3], close: r[4], volume: r[5] }))
      .filter((b) => b.date >= WARM_FROM && b.date <= END)
      .sort((a, b) => a.date.localeCompare(b.date));
    if (bars.length >= 250) out.set(c.symbol, prepare(bars));
  }
  return out;
}
// NIFTY 126-session return by date.
function niftyRs(): Map<string, number> {
  const doc = JSON.parse(fs.readFileSync(NIFTY_FILE, "utf8")) as { bars: { t: string; c: number }[] };
  const bars = doc.bars.map((b) => ({ date: b.t.slice(0, 10), close: b.c })).filter((b) => b.date >= WARM_FROM && b.date <= END).sort((a, b) => a.date.localeCompare(b.date));
  const out = new Map<string, number>();
  for (let i = RS_LOOKBACK; i < bars.length; i++) out.set(bars[i]!.date, bars[i]!.close / bars[i - RS_LOOKBACK]!.close - 1);
  return out;
}
function sessions(): string[] {
  const cal = JSON.parse(fs.readFileSync(CAL_FILE, "utf8")) as { sessions: string[] };
  return cal.sessions.filter((s) => s >= WARM_FROM && s <= END);
}
type DelivMap = Map<string, Map<string, number>>; // symbol -> date -> delivery qty
function loadDelivery(): DelivMap {
  const raw = JSON.parse(fs.readFileSync(DELIV_FILE, "utf8")) as Record<string, Record<string, { delivQty: number }>>;
  const out: DelivMap = new Map();
  for (const [date, bySym] of Object.entries(raw)) {
    if (date < WARM_FROM || date > END) continue;
    for (const [sym, r] of Object.entries(bySym)) {
      let m = out.get(sym);
      if (!m) { m = new Map(); out.set(sym, m); }
      m.set(date, r.delivQty);
    }
  }
  return out;
}
// Delivery qty on `sig` over its prior-20 average. Null without a record or with fewer than 15 prior records.
function delivSurge(deliv: DelivMap, symbol: string, sig: string, sigIdx: number, cal: string[]): number | null {
  const m = deliv.get(symbol);
  const qty = m?.get(sig);
  if (!m || qty === undefined) return null;
  let sum = 0, n = 0;
  for (let k = Math.max(0, sigIdx - DELIV_LOOKBACK); k < sigIdx; k++) {
    const r = m.get(cal[k]!);
    if (r !== undefined) { sum += r; n++; }
  }
  if (n < DELIV_MIN_HIST || sum <= 0) return null;
  return qty / (sum / n);
}
// Share of the universe closing above EMA50 on each date.
function breadthSeries(u: Map<string, Prep>, cal: string[]): Map<string, { pct: number; counted: number }> {
  const out = new Map<string, { pct: number; counted: number }>();
  for (const d of cal) {
    let above = 0, counted = 0;
    for (const st of u.values()) {
      const i = st.byDate.get(d);
      const e = i === undefined ? null : st.e50[i];
      if (i === undefined || e == null) continue;
      counted++;
      if (st.closes[i]! > e) above++;
    }
    if (counted > 0) out.set(d, { pct: above / counted, counted });
  }
  return out;
}

// ── Engine ───────────────────────────────────────────────────────────────────
type Arm = "A" | "B";
type Mode = "A" | "B" | "C";
type Reason = "STOP" | "TRAIL_STOP" | "TREND" | "REVERT" | "TIME" | "DATA_END";
interface Trade {
  arm: Arm; symbol: string; entryDate: string; exitDate: string; entryFill: number; exitFill: number; reason: Reason; holdingDays: number;
  qty: number; plannedRisk: number; grossPnl: number; netPnl: number; grossR: number; netR: number;
}
interface Open {
  arm: Arm; symbol: string; entryDate: string; entryFill: number; stop0: number; currentStop: number; qty: number; plannedRisk: number;
  holdingDays: number; highSince: number; belowRun: number; lastClose: number;
}
interface Funnel { aSessions: number; aPaused: number; aCands: number; bCands: number; takenA: number; takenB: number; openSum: number; sessions: number }

// Percentile rank of each value inside `xs` (0..1, ties share the lower rank). Null values rank 0.
function pctRanks(xs: (number | null)[]): number[] {
  const vals = xs.filter((x): x is number => x !== null).sort((a, b) => a - b);
  return xs.map((x) => {
    if (x === null || vals.length < 2) return x === null ? 0 : 1;
    let lo = 0;
    while (lo < vals.length && vals[lo]! < x) lo++;
    return lo / (vals.length - 1);
  });
}

function run(mode: Mode, u: Map<string, Prep>, cal: string[], deliv: DelivMap, nrs: Map<string, number>, breadth: Map<string, { pct: number }>, large: Set<string>) {
  const done: Trade[] = [];
  const open: Open[] = [];
  const eq: number[] = [];
  let realizedNet = 0;
  const fun: Funnel = { aSessions: 0, aPaused: 0, aCands: 0, bCands: 0, takenA: 0, takenB: 0, openSum: 0, sessions: 0 };

  for (let di = 0; di < cal.length; di++) {
    const cur = cal[di]!;
    const prev = di > 0 ? cal[di - 1]! : null;
    const last = di === cal.length - 1;

    // 1. Entries: prior-session signal, filled at today's open. Nothing before START.
    if (prev && cur >= START && open.length < SLOTS) {
      interface Cand { arm: Arm; symbol: string; st: Prep; ci: number; atr: number; rank: number }
      const aCands: Cand[] = [];
      const bCands: Cand[] = [];
      const healthy = (breadth.get(prev)?.pct ?? 0) >= BREADTH_MIN;
      if (mode !== "B") { if (healthy) fun.aSessions++; else fun.aPaused++; }
      const nr = nrs.get(prev);
      const aRaw: { symbol: string; st: Prep; ci: number; atr: number; rs: number | null; surge: number | null }[] = [];
      for (const [symbol, st] of u) {
        if (open.some((p) => p.symbol === symbol)) continue;
        const pi = st.byDate.get(prev), ci = st.byDate.get(cur);
        if (pi === undefined || ci === undefined) continue;
        const close = st.closes[pi]!;
        const atr = st.atr14[pi];
        if (atr == null || atr <= 0) continue;
        if (mode !== "B" && healthy && pi >= BREAKOUT_LOOKBACK) {
          const e20 = st.e20[pi], e50 = st.e50[pi], e200 = st.e200[pi];
          const priorHigh = Math.max(...st.closes.slice(pi - BREAKOUT_LOOKBACK, pi));
          if (e20 != null && e50 != null && e200 != null && close > e20 && e20 > e50 && e50 > e200 && close > priorHigh) {
            const rs = nr !== undefined && pi >= RS_LOOKBACK ? close / st.closes[pi - RS_LOOKBACK]! - 1 - nr : null;
            aRaw.push({ symbol, st, ci, atr, rs, surge: delivSurge(deliv, symbol, prev, di - 1, cal) });
          }
        }
        if (mode !== "A" && large.has(symbol)) {
          const e200 = st.e200[pi], e10 = st.e10[pi], rsi = st.rsi2[pi];
          if (e200 != null && e10 != null && rsi != null && close > e200 && rsi < B_RSI_MAX && close < e10) {
            const surge = delivSurge(deliv, symbol, prev, di - 1, cal);
            if (surge !== null && surge >= B_DELIV_MULT) bCands.push({ arm: "B", symbol, st, ci, atr, rank: -rsi });
          }
        }
      }
      const rsRank = pctRanks(aRaw.map((c) => c.rs));
      const surgeRank = pctRanks(aRaw.map((c) => c.surge));
      aRaw.forEach((c, k) => aCands.push({ arm: "A", symbol: c.symbol, st: c.st, ci: c.ci, atr: c.atr, rank: rsRank[k]! + surgeRank[k]! }));
      aCands.sort((a, b) => b.rank - a.rank);
      bCands.sort((a, b) => b.rank - a.rank);
      fun.aCands += aCands.length;
      fun.bCands += bCands.length;
      for (const c of [...aCands, ...bCands]) {
        if (open.length >= SLOTS) break;
        if (open.some((p) => p.symbol === c.symbol)) continue;
        const openBar = c.st.bars[c.ci]!;
        const entryFill = openBar.open * (1 + SLIP);
        const qty = Math.floor(CAP_PER_SLOT / entryFill);
        if (qty <= 0) continue;
        const stopDist = (c.arm === "A" ? A_STOP_ATR : B_STOP_ATR) * c.atr;
        const stop0 = entryFill - stopDist;
        open.push({ arm: c.arm, symbol: c.symbol, entryDate: cur, entryFill, stop0, currentStop: stop0, qty, plannedRisk: stopDist * qty, holdingDays: 0, highSince: openBar.high, belowRun: 0, lastClose: openBar.close });
        if (c.arm === "A") fun.takenA++; else fun.takenB++;
      }
    }

    // 2. Exits, checked for every open position including today's entries.
    for (let k = open.length - 1; k >= 0; k--) {
      const p = open[k]!;
      const st = u.get(p.symbol)!;
      const bi = st.byDate.get(cur);
      if (bi === undefined) continue;
      const bar = st.bars[bi]!;
      p.holdingDays++;
      p.lastClose = bar.close;
      let reason: Reason | null = null;
      let raw = 0;
      if (bar.low <= p.currentStop) {
        raw = Math.min(bar.open, p.currentStop);
        reason = p.currentStop > p.stop0 ? "TRAIL_STOP" : "STOP";
      } else if (p.arm === "A") {
        const e20 = st.e20[bi];
        p.belowRun = e20 != null && bar.close < e20 ? p.belowRun + 1 : 0;
        if (p.holdingDays >= A_MAX_HOLD) { raw = bar.close; reason = "TIME"; }
        else if (p.belowRun >= 2) { raw = bar.close; reason = "TREND"; }
      } else {
        const e5 = st.e5[bi];
        if (e5 != null && bar.close > e5) { raw = bar.close; reason = "REVERT"; }
        else if (p.holdingDays >= B_MAX_HOLD) { raw = bar.close; reason = "TIME"; }
      }
      if (reason === null && last) { raw = bar.close; reason = "DATA_END"; }
      if (reason === null) {
        if (p.arm === "A") {
          p.highSince = Math.max(p.highSince, bar.high);
          const atr = st.atr14[bi];
          if (atr != null) p.currentStop = Math.max(p.currentStop, p.highSince - A_TRAIL_ATR * atr);
        }
        continue;
      }
      const fill = raw * (1 - SLIP);
      const grossPnl = (fill - p.entryFill) * p.qty;
      const netPnl = grossPnl - roundTripDeliveryCharges("LONG", p.entryFill, fill, p.qty, false).total;
      realizedNet += netPnl;
      done.push({
        arm: p.arm, symbol: p.symbol, entryDate: p.entryDate, exitDate: cur, entryFill: p.entryFill, exitFill: fill, reason, holdingDays: p.holdingDays,
        qty: p.qty, plannedRisk: p.plannedRisk, grossPnl, netPnl, grossR: grossPnl / p.plannedRisk, netR: netPnl / p.plannedRisk,
      });
      open.splice(k, 1);
    }

    // 3. Book state and self-checks. Warm-up sessions (before START) are excluded from every statistic.
    if (open.length > SLOTS) throw new Error(`slot overflow ${open.length} on ${cur}`);
    if (new Set(open.map((p) => p.symbol)).size !== open.length) throw new Error(`duplicate symbol on ${cur}`);
    if (cur > END) throw new Error(`session past END: ${cur}`);
    if (cur >= START) {
      eq.push(BOOK + realizedNet + open.reduce((a, p) => a + (p.lastClose - p.entryFill) * p.qty, 0));
      fun.openSum += open.length;
      fun.sessions++;
    }
  }
  if (open.length) throw new Error(`${open.length} positions left open after the last session`);
  for (const t of done) {
    if (t.exitDate > END || t.entryDate < START) throw new Error(`trade outside IS window: ${t.symbol} ${t.entryDate}..${t.exitDate}`);
    if (t.qty * t.entryFill > CAP_PER_SLOT * 1.0001) throw new Error(`notional over slot cap: ${t.symbol} ${t.entryDate}`);
  }
  if (eq.some((x) => !Number.isFinite(x))) throw new Error("non-finite equity");
  return { trades: done, fun, eq };
}

// ── Metrics ──────────────────────────────────────────────────────────────────
const pfOf = (list: Trade[], key: "netPnl" | "grossPnl") => {
  const w = list.filter((t) => t[key] > 0).reduce((a, t) => a + t[key], 0);
  const l = -list.filter((t) => t[key] < 0).reduce((a, t) => a + t[key], 0);
  return l > 0 ? w / l : null;
};
// Worst peak-to-trough of the MTM equity, with the peak it fell from (so the drop can be read against the book or the peak).
function mtmDd(eq: number[], dates: string[]): { dd: number; peakValue: number; peakDate: string; troughDate: string } {
  if (eq.length !== dates.length) throw new Error("equity/date length mismatch");
  let peak = BOOK, peakI = -1, dd = 0, ddPeak = BOOK, ddPeakDate = "start", ddTroughDate = "start";
  eq.forEach((x, i) => {
    if (x > peak) { peak = x; peakI = i; }
    if (peak - x > dd) { dd = peak - x; ddPeak = peak; ddPeakDate = peakI < 0 ? "start" : dates[peakI]!; ddTroughDate = dates[i]!; }
  });
  return { dd, peakValue: ddPeak, peakDate: ddPeakDate, troughDate: ddTroughDate };
}
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const f = (x: number | null, d = 2) => (x === null || !Number.isFinite(x) ? "n/a" : x.toFixed(d));
const pct = (x: number | null) => (x === null ? "n/a" : `${(x * 100).toFixed(1)}%`);
const inr = (x: number) => Math.round(x).toLocaleString("en-IN");
const winRate = (t: Trade[]) => (t.length ? t.filter((x) => x.netPnl > 0).length / t.length : null);
const net = (t: Trade[]) => t.reduce((a, x) => a + x.netPnl, 0);

// Hand-computed checks for the two new calculations. Wilder RSI(2) on 10, 11, 10.5, 11.5: gain/loss 0.5/0.25 -> 66.67,
// then 0.75/0.125 -> 85.71. Percentile ranks of [3, 1, null, 2]: 1, 0, 0 (missing), 0.5.
function selfCheck() {
  const r = rsiSeries([10, 11, 10.5, 11.5], 2);
  if (r[1] !== null || Math.abs(r[2]! - 66.6667) > 1e-3 || Math.abs(r[3]! - 85.7143) > 1e-3) throw new Error(`rsiSeries self-check failed: ${r}`);
  if (rsiSeries([1, 2, 3, 4], 2)[3] !== 100) throw new Error("rsiSeries: a rising series must read 100");
  const p = pctRanks([3, 1, null, 2]);
  if (p.join(",") !== "1,0,0,0.5") throw new Error(`pctRanks self-check failed: ${p}`);
}

function main() {
  selfCheck();
  if (RUN === "OOS" && fs.existsSync(path.join(OUT, "oos-summary.json"))) {
    console.error("equity-v5-dual-regime: the OOS read already ran. It is single-shot and will not run again.");
    process.exit(1);
  }
  fs.mkdirSync(OUT, { recursive: true });
  const u = loadUniverse();
  const cal = sessions();
  const deliv = loadDelivery();
  const nrs = niftyRs();
  const breadth = breadthSeries(u, cal);
  const large = new Set(NIFTY_50.map((c) => c.symbol).filter((s) => u.has(s)));
  const isDates = cal.filter((s) => s >= START);
  const years = ["2021", "2022", "2023", "2024"];
  const lastLoaded = Math.max(...[...u.values()].map((p) => Date.parse(p.bars[p.bars.length - 1]!.date)));
  if (new Date(lastLoaded).toISOString().slice(0, 10) > END) throw new Error("a bar after END was loaded");

  const LABELS: Record<Mode, string> = {
    A: "Arm A: breadth-gated trend breakout (breadth >= 55%)",
    B: "Arm B: quality large-cap RSI(2) pullback",
    C: "Arm C: combined dual-regime book (A first, then B)",
  };
  const results = ((RUN === "IS" ? ["A", "B", "C"] : ["A", "C"]) as Mode[]).map((m) => ({ m, ...run(m, u, cal, deliv, nrs, breadth, large) }));
  if (RUN !== "IS") return writeOos(results, isDates, LABELS);

  const out: string[] = [];
  out.push("# Equity-V5 dual-regime: IN-SAMPLE 2021–2024", "");
  out.push(`RESEARCH ONLY. IS entries ${START}..${END}; nothing after ${END} was loaded. Book ₹3,00,000 = 4 slots x ₹75,000. EQUITY_DELIVERY_COSTS, 0.05% slippage each side.`, "");
  out.push(`Universe: ${u.size} stocks with a verified daily series. Arm B large-caps: ${large.size} NIFTY 50 names. Delivery records: ${deliv.size} symbols (from 2021-01-01).`, "");

  out.push("## Breadth regime (share of IS sessions with breadthPct >= 55%)", "");
  out.push(`| Year | Sessions | Breadth >= 55% | Median breadth |`, "|---|---:|---:|---:|");
  for (const y of years) {
    const ds = isDates.filter((d) => d.startsWith(y));
    const vals = ds.map((d) => breadth.get(d)?.pct ?? null).filter((x): x is number => x !== null).sort((a, b) => a - b);
    out.push(`| ${y} | ${ds.length} | ${pct(vals.filter((x) => x >= BREADTH_MIN).length / Math.max(vals.length, 1))} | ${pct(vals[Math.floor(vals.length / 2)] ?? null)} |`);
  }
  out.push("");

  out.push("## Headline (IS 2021–2024)", "");
  out.push("| Variant | Trades | Win rate | Gross PF | Net PF | Expectancy R (net) | Net ₹ | Max MTM DD ₹ | Max MTM DD % of ₹3L book | Max MTM DD % of peak equity | DD window | Avg open slots |");
  out.push("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---:|");
  for (const { m, trades, eq, fun } of results) {
    const dd = mtmDd(eq, isDates);
    out.push(`| ${LABELS[m]} | ${trades.length} | ${pct(winRate(trades))} | ${f(pfOf(trades, "grossPnl"))} | ${f(pfOf(trades, "netPnl"))} | ${f(mean(trades.map((t) => t.netR)), 3)} | ${inr(net(trades))} | ${inr(dd.dd)} | ${pct(dd.dd / BOOK)} | ${pct(dd.dd / dd.peakValue)} | ${dd.peakDate} → ${dd.troughDate} | ${f(fun.openSum / fun.sessions)} |`);
  }
  out.push("");

  out.push("## Year by year (by exit year, realized): net PF / trades / net ₹", "");
  out.push(`| Variant | ${years.join(" | ")} |`, `|---|${years.map(() => "---:").join("|")}|`);
  const yearRow = (label: string, t: Trade[]) => `| ${label} | ${years.map((y) => {
    const ty = t.filter((x) => x.exitDate.startsWith(y));
    return ty.length ? `${f(pfOf(ty, "netPnl"))} / ${ty.length} / ${inr(net(ty))}` : "— / 0 / 0";
  }).join(" | ")} |`;
  for (const { m, trades } of results) out.push(yearRow(LABELS[m], trades));
  const combined = results.find((r) => r.m === "C")!.trades;
  out.push(yearRow("Arm C, its A trades", combined.filter((t) => t.arm === "A")));
  out.push(yearRow("Arm C, its B trades", combined.filter((t) => t.arm === "B")));
  out.push("");

  out.push("## Exit reasons", "");
  const reasons: Reason[] = ["STOP", "TRAIL_STOP", "TREND", "REVERT", "TIME", "DATA_END"];
  out.push(`| Variant | ${reasons.join(" | ")} | Avg hold (sessions) |`, `|---|${reasons.map(() => "---:").join("|")}|---:|`);
  for (const { m, trades } of results) {
    out.push(`| ${LABELS[m]} | ${reasons.map((r) => trades.filter((t) => t.reason === r).length).join(" | ")} | ${f(mean(trades.map((t) => t.holdingDays)), 1)} |`);
  }
  out.push("");

  out.push("## Month-end MTM equity (₹)", "");
  out.push(`| Month | ${results.map((r) => `Arm ${r.m}`).join(" | ")} |`, `|---|${results.map(() => "---:").join("|")}|`);
  isDates.forEach((d, i) => {
    if (i === isDates.length - 1 || isDates[i + 1]!.slice(0, 7) !== d.slice(0, 7)) out.push(`| ${d.slice(0, 7)} | ${results.map((r) => inr(r.eq[i]!)).join(" | ")} |`);
  });
  out.push("");

  out.push("## Five largest losing trades (net ₹)", "");
  out.push("| Variant | Arm | Symbol | Entry | Exit | Reason | Entry fill | Exit fill | Net ₹ | Net R |", "|---|---|---|---|---|---|---:|---:|---:|---:|");
  for (const { m, trades } of results) {
    for (const t of [...trades].sort((x, y) => x.netPnl - y.netPnl).slice(0, 5)) {
      out.push(`| ${m} | ${t.arm} | ${t.symbol} | ${t.entryDate} | ${t.exitDate} | ${t.reason} | ${f(t.entryFill)} | ${f(t.exitFill)} | ${inr(t.netPnl)} | ${f(t.netR)} |`);
    }
  }
  out.push("");

  out.push("## Funnel", "");
  out.push("| Variant | Sessions A allowed | Sessions A paused | A candidates | B candidates | Taken A | Taken B |", "|---|---:|---:|---:|---:|---:|---:|");
  for (const { m, fun } of results) out.push(`| ${LABELS[m]} | ${fun.aSessions} | ${fun.aPaused} | ${fun.aCands} | ${fun.bCands} | ${fun.takenA} | ${fun.takenB} |`);
  out.push("");
  out.push("Candidates are counted on sessions with at least one free slot. Bias: today's constituent lists (survivorship); no earnings blackout.");

  fs.writeFileSync(path.join(OUT, "is-report.md"), out.join("\n"));
  fs.writeFileSync(path.join(OUT, "is-summary.json"), JSON.stringify({
    window: [START, END], book: BOOK, slots: SLOTS, universe: u.size, largeCaps: large.size,
    variants: results.map(({ m, trades, eq, fun }) => {
      const dd = mtmDd(eq, isDates);
      return {
        mode: m, label: LABELS[m], trades: trades.length, winRate: winRate(trades), grossPf: pfOf(trades, "grossPnl"), netPf: pfOf(trades, "netPnl"),
        expectancyR: mean(trades.map((t) => t.netR)), netRupees: net(trades), maxMtmDd: dd.dd, maxMtmDdPctOfBook: dd.dd / BOOK, maxMtmDdPctOfPeak: dd.dd / dd.peakValue, funnel: fun,
        byYear: Object.fromEntries(years.map((y) => { const ty = trades.filter((t) => t.exitDate.startsWith(y)); return [y, { trades: ty.length, netPf: pfOf(ty, "netPnl"), netRupees: net(ty) }]; })),
      };
    }),
  }, null, 1));
  console.log(out.join("\n"));
}

main();

// The pre-registered OOS read (or its dry run on the IS window) for arms A and C.
function writeOos(results: { m: Mode; trades: Trade[]; eq: number[] }[], dates: string[], labels: Record<Mode, string>): void {
  const yrs = [...new Set(dates.map((d) => d.slice(0, 4)))];
  const out: string[] = [];
  const title = RUN === "OOS" ? `OOS read, entries ${START}..${END} (single shot)` : `DRY RUN of the OOS code path on the IN-SAMPLE window ${START}..${END} (NOT an OOS read)`;
  out.push(`# Equity-V5: ${title}`, "", "Book ₹3,00,000 = 4 x ₹75,000. EQUITY_DELIVERY_COSTS, 0.05% slippage. Adjusted = without the DATA_END forced closes on the last bar.", "");
  out.push("| Arm | Set | Trades | Win | Net PF | Expectancy R | Net ₹ |", "|---|---|---:|---:|---:|---:|---:|");
  const summary = results.map(({ m, trades, eq }) => {
    const adj = trades.filter((t) => t.reason !== "DATA_END");
    const best = [...adj].sort((a, b) => b.netPnl - a.netPnl)[0];
    const noBest = best ? adj.filter((t) => t !== best) : adj;
    const dd = mtmDd(eq, dates);
    for (const [set, t] of [["all OOS", trades], ["adjusted", adj], ["adjusted, largest winner removed", noBest]] as const) {
      out.push(`| ${labels[m]} | ${set} | ${t.length} | ${pct(winRate(t))} | ${f(pfOf(t, "netPnl"))} | ${f(mean(t.map((x) => x.netR)), 3)} | ${inr(net(t))} |`);
    }
    const checks = [
      { name: "adjusted net PF >= 1.35", ok: (pfOf(adj, "netPnl") ?? 0) >= 1.35, value: f(pfOf(adj, "netPnl")) },
      { name: ">= 40 adjusted trades", ok: adj.length >= 40, value: String(adj.length) },
      { name: "max MTM DD <= 30% of book", ok: dd.dd / BOOK <= 0.30, value: pct(dd.dd / BOOK) },
      { name: "net profitable without the largest winner", ok: net(noBest) > 0, value: inr(net(noBest)) },
    ];
    return { m, trades, adj, best, noBest, dd, checks, pass: checks.every((c) => c.ok) };
  });
  out.push("", "## Drawdown and largest winner", "", "| Arm | Max MTM DD ₹ | % of book | % of peak | DD window | Forced closes | Largest winner |", "|---|---:|---:|---:|---|---:|---|");
  for (const r of summary) {
    out.push(`| ${labels[r.m]} | ${inr(r.dd.dd)} | ${pct(r.dd.dd / BOOK)} | ${pct(r.dd.dd / r.dd.peakValue)} | ${r.dd.peakDate} → ${r.dd.troughDate} | ${r.trades.length - r.adj.length} | ${r.best ? `${r.best.symbol} ${r.best.entryDate} ₹${inr(r.best.netPnl)}` : "none"} |`);
  }
  out.push("", "## By exit year (all OOS trades): net PF / trades / net ₹", "", `| Arm | ${yrs.join(" | ")} |`, `|---|${yrs.map(() => "---:").join("|")}|`);
  for (const r of summary) out.push(`| ${labels[r.m]} | ${yrs.map((y) => { const t = r.trades.filter((x) => x.exitDate.startsWith(y)); return `${f(pfOf(t, "netPnl"))} / ${t.length} / ${inr(net(t))}`; }).join(" | ")} |`);
  for (const r of summary) {
    out.push("", `## Pre-registered bar: ${labels[r.m]}`, "", "| Criterion | Value | Met |", "|---|---:|---|", ...r.checks.map((c) => `| ${c.name} | ${c.value} | ${c.ok ? "yes" : "no"} |`));
    out.push("", `**Verdict: ${r.pass ? "PASSES the pre-set bar" : "HOLD / DO NOT PROMOTE"}**${RUN === "DRY_RUN" ? " (dry run on IS data: not a verdict)" : ""}`);
  }
  const prefix = RUN === "OOS" ? "oos" : "dry-run-oos";
  fs.writeFileSync(path.join(OUT, `${prefix}-report.md`), out.join("\n"));
  fs.writeFileSync(path.join(OUT, `${prefix}-summary.json`), JSON.stringify({
    mode: RUN, window: [START, END], ranAt: new Date().toISOString(),
    arms: summary.map((r) => ({ arm: r.m, trades: r.trades.length, adjustedTrades: r.adj.length, adjustedNetPf: pfOf(r.adj, "netPnl"), adjustedNet: net(r.adj), netWithoutLargest: net(r.noBest), maxMtmDdPctOfBook: r.dd.dd / BOOK, maxMtmDdPctOfPeak: r.dd.dd / r.dd.peakValue, checks: r.checks, pass: r.pass })),
  }, null, 1));
  console.log(out.join("\n"));
}
