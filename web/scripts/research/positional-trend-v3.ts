// Multi-month positional trend following, IS only. RESEARCH ONLY: nothing here touches the engine or the live book.
// IS 2021–2024 only. Bars and sessions are cut at 2024-12-31 when they are parsed, so 2025–2026 is never evaluated.
// The OOS read waits for review.
//
// Why: the 10–45 day swing variants failed OOS after delivery charges (0.10% STT each way, ₹20 DP, GST). This tests whether a
// low-turnover positional book overcomes that fee drag.
//
// Book: 5 slots, ₹40,000 notional per slot (₹2.0L), one position per symbol, EQUITY_DELIVERY_COSTS, 0.05% slippage per fill.
// Entry (signal on the prior session's close, fill at the next session's open + slippage):
//   - close is the highest close of the last 252 sessions (a 52-week closing high)
//   - EMA50 > EMA200 on daily closes
//   - 126-session (about 6-month) return minus NIFTY 50's 126-session return > 0
//   - NIFTY 50 close > NIFTY 50 EMA200 on the signal day, otherwise no new entries
//   - more candidates than free slots: highest 126-session relative strength first
// Stop: initial catastrophe stop 4.0 × ATR(14) below the fill. The trail is a 4.0 × ATR(14) chandelier from the highest high
//   since entry. A stop only ratchets up, and a gap fills at min(open, stop).
// Trend exit: on a week's last session, if the position has reached +1.5R (R = the initial stop distance) and the weekly
//   close is below the weekly EMA50 (on Monday-to-Friday weekly closes), exit at that close.
// Time exit: 180 sessions held, exit at the close. Still open at IS end: marked at the last IS close.
// ATR(14) is the 14-session simple average of true range, as in Swing-V4.
//
// Run from web/: node --import tsx scripts/research/positional-trend-v3.ts
import * as fs from "node:fs";
import * as path from "node:path";
import { emaSeries, type DailyBar } from "../../src/lib/stockV2/swingV1.ts";
import { roundTripDeliveryCharges } from "../../src/lib/stockV2/risk.ts";
import { ALL_LIQUID_CONSTITUENTS } from "../../src/lib/services/breadthConstituents.generated.ts";

const ROOT = process.cwd();
const SERIES_DIR = path.join(ROOT, ".research-data", "upstox-daily-universe-verified-2026-11-08", "series");
const NIFTY_FILE = path.join(ROOT, ".research-data", "upstox-clean-2026-11-06-v1", "NSE_INDEX_Nifty_50__1d.json");
const CAL_FILE = path.join(ROOT, ".research-data", "upstox-daily-universe-verified-2026-11-08", "calendar.json");
const OUT = path.join(ROOT, ".test-data", "strategy-sprint", "positional-trend-v3");

const WARM_FROM = "2019-06-01"; // EMA200 and the 252-session high need history before 2021; weekly EMA50 needs about 50 weeks
const IS_START = "2021-01-01";
const IS_END = "2024-12-31"; // hard cutoff: bars and sessions after this are dropped at parse time
// --oos runs the single 2025–2026 read with the same parameters. Flat at 2025-01-01; no parameter is tuned between runs.
const OOS = process.argv.includes("--oos");
const WINDOW_START = OOS ? "2025-01-01" : IS_START;
const WINDOW_END = OOS ? "2026-11-05" : IS_END; // last bar in the dataset for OOS
const LABEL = OOS ? "OOS" : "IS";
const SLOTS = 5;
const CAP_PER_SLOT = 40_000;
const BOOK = SLOTS * CAP_PER_SLOT;
const SLIP = 0.0005;
const HI_LOOKBACK = 252;
const RS_LOOKBACK = 126;
const ATR_PERIOD = 14;
const STOP_ATR = 4.0;
const TRAIL_ATR = 4.0;
const ARM_R = 1.5;
const MAX_HOLD = 180;

type Reason = "STOP" | "TRAIL_STOP" | "WEEK_TREND" | "TIME" | "DATA_END";
interface Prep {
  bars: DailyBar[];
  byDate: Map<string, number>;
  closes: number[];
  e50: (number | null)[];
  e200: (number | null)[];
  hiClose: (number | null)[]; // highest close over the last 252 sessions, today included
  atr: (number | null)[];
  weekEnd: Map<string, number | null>; // for a week's last session: the weekly EMA50 on that weekly close
}
interface Open {
  symbol: string; entryDate: string; entryFill: number; stop0: number; currentStop: number; qty: number; stopDist: number;
  highSince: number; holdingDays: number; lastClose: number;
}
interface Trade {
  symbol: string; entryDate: string; exitDate: string; entryFill: number; exitFill: number; reason: Reason; holdingDays: number;
  qty: number; plannedRisk: number; grossPnl: number; netPnl: number;
}

// Monday's date of the ISO week containing `date`, used as the week key.
function weekKey(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  const mondayOffset = (d.getUTCDay() + 6) % 7;
  return new Date(d.getTime() - mondayOffset * 86_400_000).toISOString().slice(0, 10);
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

function prepare(bars: DailyBar[]): Prep {
  const closes = bars.map((b) => b.close);
  const tr = bars.map((b, i) => (i === 0 ? b.high - b.low : Math.max(b.high - b.low, Math.abs(b.high - closes[i - 1]!), Math.abs(b.low - closes[i - 1]!))));
  const hiClose: (number | null)[] = new Array(closes.length).fill(null);
  for (let i = HI_LOOKBACK - 1; i < closes.length; i++) {
    let m = -Infinity;
    for (let k = i - HI_LOOKBACK + 1; k <= i; k++) m = Math.max(m, closes[k]!);
    hiClose[i] = m;
  }
  // Weekly closes: the last session of each week, and the EMA50 of those closes.
  const weekEnd = new Map<string, number | null>();
  const weekIdx: number[] = [];
  const weekCloses: number[] = [];
  bars.forEach((b, i) => {
    const last = i === bars.length - 1 || weekKey(bars[i + 1]!.date) !== weekKey(b.date);
    if (last) { weekIdx.push(i); weekCloses.push(b.close); }
  });
  const wEma = emaSeries(weekCloses, 50);
  weekIdx.forEach((i, w) => weekEnd.set(bars[i]!.date, wEma[w] ?? null));
  return {
    bars,
    byDate: new Map(bars.map((b, i) => [b.date, i])),
    closes,
    e50: emaSeries(closes, 50),
    e200: emaSeries(closes, 200),
    hiClose,
    atr: smaOf(tr, ATR_PERIOD),
    weekEnd,
  };
}

// Reads an instrument's daily bars and keeps only WARM_FROM..WINDOW_END. Rows after WINDOW_END are dropped before anything uses them.
function loadBars(file: string): DailyBar[] | null {
  if (!fs.existsSync(file)) return null;
  const doc = JSON.parse(fs.readFileSync(file, "utf8")) as { bars: [string, number, number, number, number, number][] };
  return doc.bars
    .map((r) => ({ date: r[0].slice(0, 10), open: r[1], high: r[2], low: r[3], close: r[4], volume: r[5] }))
    .filter((b) => b.date >= WARM_FROM && b.date <= WINDOW_END)
    .sort((a, b) => a.date.localeCompare(b.date));
}

function loadUniverse(): Map<string, Prep> {
  const out = new Map<string, Prep>();
  for (const c of ALL_LIQUID_CONSTITUENTS) {
    const bars = loadBars(path.join(SERIES_DIR, `${c.instrumentKey.replace(/[^A-Za-z0-9]+/g, "_")}__1d.json`));
    if (bars && bars.length >= HI_LOOKBACK + 50) out.set(c.symbol, prepare(bars));
  }
  return out;
}

// NIFTY 50 as its own series: the 126-session return and the EMA200 regime gate, both keyed by date. Its file stores bars as objects.
function loadNifty() {
  if (!fs.existsSync(NIFTY_FILE)) throw new Error(`NIFTY 50 series missing: ${NIFTY_FILE}`);
  const doc = JSON.parse(fs.readFileSync(NIFTY_FILE, "utf8")) as { bars: { t: string; c: number }[] };
  const bars = doc.bars
    .map((r) => ({ date: r.t.slice(0, 10), close: r.c }))
    .filter((b) => b.date >= WARM_FROM && b.date <= WINDOW_END)
    .sort((a, b) => a.date.localeCompare(b.date));
  const closes = bars.map((b) => b.close);
  const e200 = emaSeries(closes, 200);
  const ret126 = new Map<string, number>();
  const belowEma200 = new Map<string, boolean>();
  bars.forEach((b, i) => {
    if (i >= RS_LOOKBACK) ret126.set(b.date, closes[i]! / closes[i - RS_LOOKBACK]! - 1);
    const e = e200[i];
    if (e != null) belowEma200.set(b.date, closes[i]! < e);
  });
  return { ret126, belowEma200 };
}

function sessions(): string[] {
  const cal = JSON.parse(fs.readFileSync(CAL_FILE, "utf8")) as { sessions: string[] };
  return cal.sessions.filter((s) => s >= WARM_FROM && s <= WINDOW_END);
}

function run(u: Map<string, Prep>, nifty: ReturnType<typeof loadNifty>, cal: string[]) {
  const done: Trade[] = [];
  const open: Open[] = [];
  const eq: { date: string; value: number }[] = [];
  let realizedNet = 0;
  let entries = 0;
  let regimeOffSessions = 0;
  const diag = { weekEnds: 0, weekEndsArmed: 0, weekEndsArmedBelow: 0 }; // week-end checks while a position is past +1.5R

  for (let di = 0; di < cal.length; di++) {
    const cur = cal[di]!;
    const prev = di > 0 ? cal[di - 1]! : null;
    const isLast = di === cal.length - 1;
    if (cur > WINDOW_END) throw new Error(`session past WINDOW_END: ${cur}`); // guard: never evaluate beyond the window

    // 1. Entries on the prior session's signal, filled at today's open.
    if (prev && cur >= WINDOW_START) {
      if (nifty.belowEma200.get(prev) === true) regimeOffSessions++;
      const slotsFree = SLOTS - open.length;
      if (slotsFree > 0 && nifty.belowEma200.get(prev) !== true && nifty.ret126.has(prev)) {
        const nret = nifty.ret126.get(prev)!;
        const cands: { symbol: string; st: Prep; ci: number; rs: number; atr: number }[] = [];
        for (const [symbol, st] of u) {
          if (open.some((p) => p.symbol === symbol)) continue;
          const pi = st.byDate.get(prev), ci = st.byDate.get(cur);
          if (pi === undefined || ci === undefined || pi < RS_LOOKBACK) continue;
          const close = st.closes[pi]!, hi = st.hiClose[pi], e50 = st.e50[pi], e200 = st.e200[pi], atr = st.atr[pi];
          if (hi == null || e50 == null || e200 == null || atr == null || atr <= 0) continue;
          if (close < hi || !(e50 > e200)) continue; // 52-week closing high, with EMA50 above EMA200
          const rs = close / st.closes[pi - RS_LOOKBACK]! - 1 - nret;
          if (rs <= 0) continue;
          cands.push({ symbol, st, ci, rs, atr });
        }
        cands.sort((a, b) => b.rs - a.rs);
        for (const c of cands.slice(0, slotsFree)) {
          const entryFill = c.st.bars[c.ci]!.open * (1 + SLIP);
          const stopDist = STOP_ATR * c.atr;
          const stop0 = entryFill - stopDist;
          const qty = Math.floor(CAP_PER_SLOT / entryFill);
          if (stop0 <= 0 || qty <= 0) continue;
          open.push({ symbol: c.symbol, entryDate: cur, entryFill, stop0, currentStop: stop0, qty, stopDist, highSince: c.st.bars[c.ci]!.high, holdingDays: 0, lastClose: c.st.bars[c.ci]!.close });
          entries++;
        }
      }
    }

    // 2. Exits and stop updates for every open position, including today's entries.
    for (let k = open.length - 1; k >= 0; k--) {
      const p = open[k]!;
      const st = u.get(p.symbol)!;
      const bi = st.byDate.get(cur);
      if (bi === undefined) continue; // no bar today: carried unchanged
      const bar = st.bars[bi]!;
      p.holdingDays++;
      p.lastClose = bar.close;
      let reason: Reason | null = null;
      let raw = 0;
      if (bar.low <= p.currentStop) {
        raw = Math.min(bar.open, p.currentStop);
        reason = p.currentStop > p.stop0 ? "TRAIL_STOP" : "STOP";
      } else {
        p.highSince = Math.max(p.highSince, bar.high);
        const weekly = st.weekEnd.has(cur) ? st.weekEnd.get(cur) : undefined;
        const armed = p.highSince - p.entryFill >= ARM_R * p.stopDist;
        if (st.weekEnd.has(cur)) {
          diag.weekEnds++;
          if (armed) diag.weekEndsArmed++;
          if (armed && weekly != null && bar.close < weekly) diag.weekEndsArmedBelow++;
        }
        if (p.holdingDays >= MAX_HOLD) { raw = bar.close; reason = "TIME"; }
        else if (weekly != null && armed && bar.close < weekly) { raw = bar.close; reason = "WEEK_TREND"; }
        else if (isLast) { raw = bar.close; reason = "DATA_END"; }
      }
      if (reason === null) {
        const atr = st.atr[bi];
        if (atr != null) p.currentStop = Math.max(p.currentStop, p.highSince - TRAIL_ATR * atr);
        continue;
      }
      const exitFill = raw * (1 - SLIP);
      const grossPnl = (exitFill - p.entryFill) * p.qty;
      const charges = roundTripDeliveryCharges("LONG", p.entryFill, exitFill, p.qty, false).total;
      const netPnl = grossPnl - charges;
      realizedNet += netPnl;
      done.push({
        symbol: p.symbol, entryDate: p.entryDate, exitDate: cur, entryFill: p.entryFill, exitFill, reason, holdingDays: p.holdingDays,
        qty: p.qty, plannedRisk: p.stopDist * p.qty, grossPnl, netPnl,
      });
      open.splice(k, 1);
    }

    // 3. Mark to market at this session's close: book plus closed net P&L plus open positions at close.
    if (cur >= WINDOW_START) {
      const mtm = open.reduce((a, p) => a + (p.lastClose - p.entryFill) * p.qty, 0);
      eq.push({ date: cur, value: BOOK + realizedNet + mtm });
    }
    if (open.length > SLOTS) throw new Error(`slot overflow on ${cur}`);
  }
  return { done, eq, entries, regimeOffSessions, openAtEnd: open.length, diag };
}

function metrics(done: Trade[], eq: { date: string; value: number }[]) {
  const n = done.length;
  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
  const pf = (xs: number[]) => {
    const w = sum(xs.filter((x) => x > 0));
    const l = Math.abs(sum(xs.filter((x) => x < 0)));
    return l > 0 ? w / l : null;
  };
  let peak = BOOK, maxDd = 0, maxDdPct = 0;
  for (const p of eq) {
    peak = Math.max(peak, p.value);
    maxDd = Math.max(maxDd, peak - p.value);
    maxDdPct = Math.max(maxDdPct, (peak - p.value) / peak);
  }
  const reasons = done.reduce<Record<string, number>>((a, t) => ({ ...a, [t.reason]: (a[t.reason] ?? 0) + 1 }), {});
  return {
    trades: n,
    avgHoldDays: n ? sum(done.map((t) => t.holdingDays)) / n : null,
    winRate: n ? done.filter((t) => t.netPnl > 0).length / n : null,
    grossPf: pf(done.map((t) => t.grossPnl)),
    netPf: pf(done.map((t) => t.netPnl)),
    expectancyR: n ? sum(done.map((t) => t.netPnl / t.plannedRisk)) / n : null,
    netPnl: sum(done.map((t) => t.netPnl)),
    chargesTotal: sum(done.map((t) => t.grossPnl - t.netPnl)),
    maxMtmDdRs: maxDd,
    maxMtmDdPct: maxDdPct,
    exitReasons: reasons,
  };
}

function pfOf(xs: number[]): number | null {
  const w = xs.filter((x) => x > 0).reduce((a, b) => a + b, 0);
  const l = Math.abs(xs.filter((x) => x < 0).reduce((a, b) => a + b, 0));
  return l > 0 ? w / l : null;
}

// One trade set summarised: the metrics above, PF by exit year, and the result with the single largest winner removed.
function summarize(name: string, list: Trade[], eq: { date: string; value: number }[]) {
  const winner = list.reduce<Trade | null>((a, t) => (a === null || t.netPnl > a.netPnl ? t : a), null);
  const rest = winner ? list.filter((t) => t !== winner) : list;
  return {
    name,
    ...metrics(list, eq),
    netPfByExitYear: { 2025: pfOf(list.filter((t) => t.exitDate.startsWith("2025")).map((t) => t.netPnl)), 2026: pfOf(list.filter((t) => t.exitDate.startsWith("2026")).map((t) => t.netPnl)) },
    largestWinner: winner ? { symbol: winner.symbol, entryDate: winner.entryDate, exitDate: winner.exitDate, netPnl: winner.netPnl } : null,
    netPnlWithoutLargestWinner: rest.reduce((a, t) => a + t.netPnl, 0),
    netPfWithoutLargestWinner: pfOf(rest.map((t) => t.netPnl)),
  };
}

type Summary = ReturnType<typeof summarize>;
const f = (x: number | null, d = 2) => (x === null || !Number.isFinite(x) ? "n/a" : x.toFixed(d));
const pct = (x: number | null) => (x === null ? "n/a" : `${(x * 100).toFixed(1)}%`);
const inr = (x: number) => Math.round(x).toLocaleString("en-IN");

function printSet(s: Summary) {
  console.log(`\n[${s.name}] trades ${s.trades} | avg hold ${f(s.avgHoldDays, 1)} sessions | win rate ${pct(s.winRate)}`);
  console.log(`  gross PF ${f(s.grossPf)} | net PF ${f(s.netPf)} | expectancy ${f(s.expectancyR, 3)} R | net P&L ₹${inr(s.netPnl)}`);
  console.log(`  max MTM drawdown ₹${inr(s.maxMtmDdRs)} (${pct(s.maxMtmDdPct)}) | charges ₹${inr(s.chargesTotal)}`);
  console.log(`  net PF by exit year: 2025 ${f(s.netPfByExitYear[2025])} | 2026 ${f(s.netPfByExitYear[2026])}`);
  console.log(`  exit reasons: ${JSON.stringify(s.exitReasons)}`);
  if (s.largestWinner) {
    console.log(`  largest winner: ${s.largestWinner.symbol} ${s.largestWinner.entryDate}→${s.largestWinner.exitDate} net ₹${inr(s.largestWinner.netPnl)}`);
    console.log(`  without largest winner: net P&L ₹${inr(s.netPnlWithoutLargestWinner)} | net PF ${f(s.netPfWithoutLargestWinner)}`);
  }
}

function main() {
  const u = loadUniverse();
  const nifty = loadNifty();
  const cal = sessions();
  const result = run(u, nifty, cal);

  // Guards: nothing entered or exited outside the window.
  for (const t of result.done) {
    if (t.entryDate < WINDOW_START || t.entryDate > WINDOW_END || t.exitDate > WINDOW_END) {
      throw new Error(`trade outside ${LABEL} window: ${t.symbol} ${t.entryDate}→${t.exitDate}`);
    }
  }
  const all = summarize("ALL TRADES", result.done, result.eq);
  console.log(`Positional trend V3 (${LABEL} ${WINDOW_START}..${WINDOW_END}). Universe ${u.size} symbols. Book ₹${inr(BOOK)}, ${SLOTS} slots.`);
  console.log(`Entries ${result.entries}, NIFTY regime-off sessions ${result.regimeOffSessions}, open at window end ${result.openAtEnd}.`);
  printSet(all);
  console.log(`  week-end checks ${result.diag.weekEnds}, while past +1.5R ${result.diag.weekEndsArmed}, of which weekly close below EMA50 ${result.diag.weekEndsArmedBelow}`);

  if (!OOS) {
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(path.join(OUT, "is-summary.json"), JSON.stringify({ window: [WINDOW_START, WINDOW_END], universe: u.size, book: BOOK, slots: SLOTS, metrics: all, entries: result.entries }, null, 1));
    fs.writeFileSync(path.join(OUT, "is-trades.json"), JSON.stringify(result.done, null, 1));
    console.log(`wrote ${path.join(OUT, "is-summary.json")} and is-trades.json`);
    return;
  }

  // Pre-set gate, applied to the set that excludes positions forced closed on the final bar.
  const adj = summarize("EXCLUDING FINAL-BAR FORCED CLOSES", result.done.filter((t) => t.reason !== "DATA_END"), result.eq);
  printSet(adj);
  const pass = adj.netPf !== null && adj.netPf >= 1.3 && adj.trades >= 30 && adj.netPnlWithoutLargestWinner > 0;
  const verdict = pass ? "PASS (SHADOW CANDIDATE)" : "HOLD / DO NOT PROMOTE";
  console.log(`\nGate on adjusted set: net PF ≥ 1.30 [${adj.netPf !== null && adj.netPf >= 1.3}], trades ≥ 30 [${adj.trades >= 30}], net profitable without largest winner [${adj.netPnlWithoutLargestWinner > 0}]`);
  console.log(`VERDICT: ${verdict}`);

  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, "oos-summary.json"), JSON.stringify({ window: [WINDOW_START, WINDOW_END], verdict, all, adjusted: adj, entries: result.entries }, null, 1));
  fs.writeFileSync(path.join(OUT, "oos-trades.json"), JSON.stringify(result.done, null, 1));
  console.log(`wrote ${path.join(OUT, "oos-summary.json")} and oos-trades.json`);
}

main();
