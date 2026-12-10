// Swing-V4 multi-slot portfolio, IS refinement grid. RESEARCH ONLY.
// IS 2021–2024 only. Bars, delivery and NIFTY load through 2024-12-31; 2025–2026 is never read. The OOS read waits for review.
//
// Fixed across variants:
//   Entry: signal on the prior session's close, fill at the next open + 0.05% slippage.
//     Stage-2 trend: close >= 88% of the 252-session high; close > EMA20 > EMA50 > EMA200.
//     RS: stock 10-session return minus NIFTY 10-session return > 0.
//     Earnings blackout: NOT applied (nse-earnings-calendar.json = UNAVAILABLE).
//   Book: 4 slots, ₹40,000 notional cap per slot, one position per symbol.
//   Initial stop: 3.5x ATR(14) below entry. It is the floor in every variant. Fills at min(open, stop).
//   Exits: 2 consecutive closes below EMA20 (TREND); 60-session max hold (TIME); still open at the last IS session (DATA_END).
//   Charges: roundTripDeliveryCharges (EQUITY_DELIVERY_COSTS). ATR = 14-session simple average of true range.
//   Corporate actions: none applied (0 verified factors; series already adjusted).
//
// Variants (IS only, four rows):
//   BASE: no delivery, 3.0x ATR chandelier from entry, no regime gate, fixed ₹40k per slot.
//   COMB: A1+B1+C2. Trail 3.5x ATR chandelier from entry. Pause new entries while NIFTY's prior close < its 200 EMA.
//         Candidates ranked by DELIV_QTY / prior-20 average (no DELIV_PER filter). Fixed ₹40k per slot.
//   D1:   COMB + risk sizing: qty = min(₹3,200 / (3.5x ATR), ₹40k / price). Skip if round-trip charges at the stop exceed 12% of planned risk.
//   D2:   D1 + while NIFTY closes below its 200 EMA, the trail multiplier drops 3.5x -> 2.0x (the stop still only ratchets up).
// Other trail/regime/delivery modes (T3_AFTER_1R, CAP2, QTY_ONLY, PER_AND_QTY) remain in the engine for the earlier grid.
// Ranking: candidates are sorted by the rank key and filled in order until the free slots are used. A candidate skipped
//          for sizing or charges does not use a slot.
//
// Drawdown: mark-to-market equity at each session's close = book + closed net P&L + open positions valued at close.
// Entry charges are booked at exit, so open positions show slightly high equity during their holds. Realized-only DD is also reported.
//
// Run from web/: node --import tsx scripts/research/swing-v4-portfolio.ts
import * as fs from "node:fs";
import * as path from "node:path";
import { emaSeries, return10d, type DailyBar } from "../../src/lib/stockV2/swingV1.ts";
import { roundTripDeliveryCharges } from "../../src/lib/stockV2/risk.ts";
import { ALL_LIQUID_CONSTITUENTS } from "../../src/lib/services/breadthConstituents.generated.ts";

const ROOT = process.cwd();
const SERIES_DIR = path.join(ROOT, ".research-data", "upstox-daily-universe-verified-2026-11-08", "series");
const NIFTY_FILE = path.join(ROOT, ".research-data", "upstox-clean-2026-11-06-v1", "NSE_INDEX_Nifty_50__1d.json");
const CAL_FILE = path.join(ROOT, ".research-data", "upstox-daily-universe-verified-2026-11-08", "calendar.json");
const DELIV_FILE = path.join(ROOT, ".research-data", "nse-delivery-daily.json");
const OUT = path.join(ROOT, ".test-data", "strategy-sprint", "swing-v4-portfolio");

const WARM_FROM = "2019-06-01"; // 252-session high and EMA200 need about 450 bars before 2021
const IS_START = "2021-01-01";
const IS_END = "2024-12-31";
const OOS_START = "2025-01-01";
const OOS_END = "2026-11-05"; // last bar in the dataset
// --oos runs D2 only, on OOS_START..OOS_END. Without it, the IS grid runs and nothing after IS_END is loaded.
const MODE: "IS" | "OOS" = process.argv.includes("--oos") ? "OOS" : "IS";
const START = MODE === "OOS" ? OOS_START : IS_START; // first entry session; the book is flat before it
const END = MODE === "OOS" ? OOS_END : IS_END; // hard cutoff: nothing after this is loaded
const SLOTS = 4;
const CAP2_SLOTS = 2;
const CAP_PER_SLOT = 40_000;
const BOOK = SLOTS * CAP_PER_SLOT;
const DD_CAP_PCT = 0.25;
const SLIP = 0.0005;
const HI_LOOKBACK = 252;
const NEAR_HIGH = 0.88;
const STOP_ATR = 3.5;
const MAX_HOLD = 60;
const DELIV_PER_MIN = 50;
const DELIV_MULT = 1.5;
const DELIV_LOOKBACK = 20;
const DELIV_MIN_HIST = 15;
const RISK_PER_TRADE = 0.02 * BOOK; // ₹3,200: planned 3.5x ATR stop loss per trade under risk sizing
const CHARGE_CAP_PCT = 0.12; // risk sizing: skip if round-trip charges at the stop exceed 12% of planned risk
const BEAR_TRAIL_MULT = 2.0; // D2: trail multiplier while NIFTY closes below its 200 EMA

// ── Variants ─────────────────────────────────────────────────────────────────
type Deliv = "NONE" | "PER_AND_QTY" | "QTY_ONLY" | "RANK_QTY";
type Trail = "T3_NOW" | "T35_NOW" | "T3_AFTER_1R";
type Regime = "OFF" | "PAUSE" | "CAP2";
type Size = "FIXED" | "RISK2PCT";
interface V4 { id: string; label: string; deliv: Deliv; trail: Trail; regime: Regime; size: Size; bearTrail: boolean }
const VARIANTS: V4[] = [
  { id: "BASE", label: "BASE unfiltered (no delivery, 3.0x chandelier from entry, no regime gate)", deliv: "NONE", trail: "T3_NOW", regime: "OFF", size: "FIXED", bearTrail: false },
  { id: "COMB", label: "A1+B1+C2 (3.5x trail, NIFTY<EMA200 pause, qty-surge ranking, fixed ₹40k)", deliv: "RANK_QTY", trail: "T35_NOW", regime: "PAUSE", size: "FIXED", bearTrail: false },
  { id: "D1", label: "D1 = A1+B1+C2 + 2% book risk sizing, charges cap 12% of risk", deliv: "RANK_QTY", trail: "T35_NOW", regime: "PAUSE", size: "RISK2PCT", bearTrail: false },
  { id: "D2", label: "D2 = D1 + trail tightens 3.5x -> 2.0x while NIFTY < EMA200", deliv: "RANK_QTY", trail: "T35_NOW", regime: "PAUSE", size: "RISK2PCT", bearTrail: true },
];

// ── Data ─────────────────────────────────────────────────────────────────────
type RawRow = [string, number, number, number, number, number];
interface Prep {
  bars: DailyBar[]; byDate: Map<string, number>; closes: number[];
  e20: (number | null)[]; e50: (number | null)[]; e200: (number | null)[];
  hi252: (number | null)[]; atr14: (number | null)[];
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
function rollingHigh(highs: number[], n: number): (number | null)[] {
  const out: (number | null)[] = new Array(highs.length).fill(null);
  for (let i = n - 1; i < highs.length; i++) {
    let m = -Infinity;
    for (let k = i - n + 1; k <= i; k++) m = Math.max(m, highs[k]!);
    out[i] = m;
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
    e20: emaSeries(closes, 20), e50: emaSeries(closes, 50), e200: emaSeries(closes, 200),
    hi252: rollingHigh(bars.map((b) => b.high), HI_LOOKBACK), atr14: smaOf(tr, 14),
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
    if (bars.length >= HI_LOOKBACK + 50) out.set(c.symbol, prepare(bars));
  }
  return out;
}
function niftyBars(): { date: string; close: number }[] {
  const doc = JSON.parse(fs.readFileSync(NIFTY_FILE, "utf8")) as { bars: { t: string; c: number }[] };
  return doc.bars.map((b) => ({ date: b.t.slice(0, 10), close: b.c })).filter((b) => b.date >= WARM_FROM && b.date <= END).sort((a, b) => a.date.localeCompare(b.date));
}
function niftyRet10(): Map<string, number> {
  const bars = niftyBars();
  const closes = bars.map((b) => b.close);
  const out = new Map<string, number>();
  for (let i = 10; i < bars.length; i++) {
    const r = return10d(closes, i);
    if (r !== null) out.set(bars[i]!.date, r);
  }
  return out;
}
// true where NIFTY's close is below its 200 EMA on that date
function niftyBelowEma200(): Map<string, boolean> {
  const bars = niftyBars();
  const closes = bars.map((b) => b.close);
  const e200 = emaSeries(closes, 200);
  const out = new Map<string, boolean>();
  bars.forEach((b, i) => { const e = e200[i]; if (e != null) out.set(b.date, closes[i]! < e); });
  return out;
}
function sessions(): string[] {
  const cal = JSON.parse(fs.readFileSync(CAL_FILE, "utf8")) as { sessions: string[] };
  return cal.sessions.filter((s) => s >= WARM_FROM && s <= END);
}
// symbol -> date -> delivery record. The bhavcopy history starts in 2021, so 2019–2020 has no delivery check.
interface DelivRec { qty: number; per: number }
type DelivMap = Map<string, Map<string, DelivRec>>;
function loadDelivery(): DelivMap {
  const raw = JSON.parse(fs.readFileSync(DELIV_FILE, "utf8")) as Record<string, Record<string, { delivQty: number; delivPer: number }>>;
  const out: DelivMap = new Map();
  for (const [date, bySym] of Object.entries(raw)) {
    if (date < WARM_FROM || date > END) continue;
    for (const [sym, r] of Object.entries(bySym)) {
      let m = out.get(sym);
      if (!m) { m = new Map(); out.set(sym, m); }
      m.set(date, { qty: r.delivQty, per: r.delivPer });
    }
  }
  return out;
}
// null = no record, or fewer than DELIV_MIN_HIST prior records. Otherwise today's DELIV_PER and qty / prior-20 average.
function delivInfo(deliv: DelivMap, symbol: string, sig: string, sigIdx: number, cal: string[]): { per: number; ratio: number } | null {
  const m = deliv.get(symbol);
  const rec = m?.get(sig);
  if (!m || !rec) return null;
  let sum = 0, n = 0;
  for (let k = Math.max(0, sigIdx - DELIV_LOOKBACK); k < sigIdx; k++) {
    const r = m.get(cal[k]!);
    if (r) { sum += r.qty; n++; }
  }
  if (n < DELIV_MIN_HIST || sum <= 0) return null;
  return { per: rec.per, ratio: rec.qty / (sum / n) };
}

// ── Engine ───────────────────────────────────────────────────────────────────
type Reason = "STOP" | "TRAIL_STOP" | "TIME" | "TREND" | "DATA_END";
interface Trade {
  symbol: string; entryDate: string; exitDate: string; entryFill: number; exitFill: number; reason: Reason; holdingDays: number;
  qty: number; plannedRisk: number; grossPnl: number; netPnl: number; grossR: number; netR: number;
}
interface Open {
  symbol: string; entryDate: string; entryFill: number; stop0: number; currentStop: number; qty: number; plannedRisk: number;
  stopDist: number; holdingDays: number; highSince: number; belowRun: number; armed: boolean; lastClose: number;
}
interface Funnel {
  stage2: number; rsPass: number; delivPass: number; delivFail: number; delivNoData: number;
  taken: number; slotFullSessions: number; regimeSessions: number; chargeSkips: number; openSum: number; sessions: number;
}

function run(v: V4, u: Map<string, Prep>, nret: Map<string, number>, cal: string[], deliv: DelivMap, below: Map<string, boolean>) {
  const done: Trade[] = [];
  const open: Open[] = [];
  const eq: number[] = [];
  let realizedNet = 0;
  const fun: Funnel = { stage2: 0, rsPass: 0, delivPass: 0, delivFail: 0, delivNoData: 0, taken: 0, slotFullSessions: 0, regimeSessions: 0, chargeSkips: 0, openSum: 0, sessions: 0 };
  const trailMult = v.trail === "T35_NOW" ? 3.5 : 3.0;
  const armR = v.trail === "T3_AFTER_1R" ? 1 : 0;

  for (let di = 0; di < cal.length; di++) {
    const cur = cal[di]!;
    const prev = di > 0 ? cal[di - 1]! : null;
    const last = di === cal.length - 1;

    // 1. Entries: prior-session signal, filled at today's open. Nothing before START.
    if (prev && cur >= START) {
      const regimeOff = below.get(prev) === true;
      if (regimeOff) fun.regimeSessions++;
      const cap = !regimeOff || v.regime === "OFF" ? SLOTS : v.regime === "CAP2" ? CAP2_SLOTS : 0;
      if (open.length >= SLOTS) fun.slotFullSessions++;
      const slots = cap - open.length;
      const nr = nret.get(prev);
      if (nr !== undefined && slots > 0) {
        interface Cand { symbol: string; st: Prep; ci: number; rsx: number; rank: number; atr: number }
        const cands: Cand[] = [];
        for (const [symbol, st] of u) {
          if (open.some((p) => p.symbol === symbol)) continue;
          const pi = st.byDate.get(prev), ci = st.byDate.get(cur);
          if (pi === undefined || ci === undefined) continue;
          const bar = st.bars[pi]!;
          const e20 = st.e20[pi], e50 = st.e50[pi], e200 = st.e200[pi], hi = st.hi252[pi], atr = st.atr14[pi];
          if (e20 == null || e50 == null || e200 == null || hi == null || atr == null || atr <= 0) continue;
          if (!(bar.close >= NEAR_HIGH * hi && bar.close > e20 && e20 > e50 && e50 > e200)) continue;
          fun.stage2++;
          const sr = return10d(st.closes, pi);
          if (sr === null) continue;
          const rsx = sr - nr;
          if (rsx <= 0) continue;
          fun.rsPass++;
          let rank = rsx;
          if (v.deliv !== "NONE") {
            const info = delivInfo(deliv, symbol, prev, di - 1, cal);
            if (info === null) fun.delivNoData++;
            else if ((v.deliv === "PER_AND_QTY" && !(info.per >= DELIV_PER_MIN && info.ratio >= DELIV_MULT)) || (v.deliv === "QTY_ONLY" && info.ratio < DELIV_MULT)) {
              fun.delivFail++;
              continue;
            } else fun.delivPass++;
            if (v.deliv === "RANK_QTY") rank = info?.ratio ?? 1;
          }
          cands.push({ symbol, st, ci, rsx, rank, atr });
        }
        cands.sort((a, b) => b.rank - a.rank);
        let taken = 0;
        for (const c of cands) {
          if (taken >= slots) break;
          const openBar = c.st.bars[c.ci]!;
          const entryFill = openBar.open * (1 + SLIP);
          const stopDist = STOP_ATR * c.atr;
          const stop0 = entryFill - stopDist;
          const byCap = Math.floor(CAP_PER_SLOT / entryFill);
          const qty = v.size === "RISK2PCT" ? Math.min(Math.floor(RISK_PER_TRADE / stopDist), byCap) : byCap;
          if (qty <= 0) continue;
          if (v.size === "RISK2PCT") {
            const charges = roundTripDeliveryCharges("LONG", entryFill, stop0, qty, false).total;
            if (charges > CHARGE_CAP_PCT * stopDist * qty) { fun.chargeSkips++; continue; }
          }
          taken++;
          open.push({
            symbol: c.symbol, entryDate: cur, entryFill, stop0, currentStop: stop0, qty, plannedRisk: stopDist * qty, stopDist,
            holdingDays: 0, highSince: openBar.high, belowRun: 0, armed: armR === 0, lastClose: openBar.close,
          });
          fun.taken++;
        }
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
      } else if (p.holdingDays >= MAX_HOLD) {
        raw = bar.close; reason = "TIME";
      } else {
        const e20 = st.e20[bi];
        p.belowRun = e20 != null && bar.close < e20 ? p.belowRun + 1 : 0;
        if (p.belowRun >= 2) { raw = bar.close; reason = "TREND"; }
        else if (last) { raw = bar.close; reason = "DATA_END"; }
      }
      if (reason === null) {
        p.highSince = Math.max(p.highSince, bar.high);
        if (!p.armed && p.highSince >= p.entryFill + armR * p.stopDist) p.armed = true;
        const atr = st.atr14[bi];
        // bearTrail: the NIFTY state on this close (known at the close) picks the multiplier; the stop still only ratchets up.
        const mult = v.bearTrail && below.get(cur) === true ? BEAR_TRAIL_MULT : trailMult;
        if (p.armed && atr != null) p.currentStop = Math.max(p.currentStop, p.highSince - mult * atr);
        continue;
      }
      const fill = raw * (1 - SLIP);
      const grossPnl = (fill - p.entryFill) * p.qty;
      const ch = roundTripDeliveryCharges("LONG", p.entryFill, fill, p.qty, false);
      const netPnl = grossPnl - ch.total;
      realizedNet += netPnl;
      done.push({
        symbol: p.symbol, entryDate: p.entryDate, exitDate: cur, entryFill: p.entryFill, exitFill: fill, reason, holdingDays: p.holdingDays,
        qty: p.qty, plannedRisk: p.plannedRisk, grossPnl, netPnl, grossR: grossPnl / p.plannedRisk, netR: netPnl / p.plannedRisk,
      });
      open.splice(k, 1);
    }

    // 3. Book state and self-checks. Warm-up sessions (before START) are excluded from every statistic.
    if (open.length > SLOTS) throw new Error(`slot overflow ${open.length} on ${cur}`);
    if (new Set(open.map((p) => p.symbol)).size !== open.length) throw new Error(`duplicate symbol on ${cur}`);
    if (cur > END) throw new Error(`session past END: ${cur}`);
    if (cur >= START) {
      const mtm = open.reduce((a, p) => a + (p.lastClose - p.entryFill) * p.qty, 0);
      eq.push(BOOK + realizedNet + mtm);
      fun.openSum += open.length;
      fun.sessions++;
    }
  }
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
function maxDdRupees(list: Trade[]): number {
  const sorted = [...list].sort((a, b) => a.exitDate.localeCompare(b.exitDate));
  let cum = 0, peak = 0, dd = 0;
  for (const t of sorted) { cum += t.netPnl; peak = Math.max(peak, cum); dd = Math.max(dd, peak - cum); }
  return dd;
}
// eq[i] is the equity at the close of the i-th IS session. Returns the worst peak-to-trough, with its dates.
function mtmDd(eq: number[], dates: string[]): { dd: number; peak: number; peakDate: string; trough: number; troughDate: string } {
  if (eq.length !== dates.length) throw new Error("equity/date length mismatch");
  let peak = BOOK, peakI = -1, dd = 0, ddPeak = BOOK, ddPeakDate = "start", ddTrough = BOOK, ddTroughDate = "start";
  eq.forEach((x, i) => {
    if (x > peak) { peak = x; peakI = i; }
    if (peak - x > dd) { dd = peak - x; ddPeak = peak; ddPeakDate = peakI < 0 ? "start" : dates[peakI]!; ddTrough = x; ddTroughDate = dates[i]!; }
  });
  return { dd, peak: ddPeak, peakDate: ddPeakDate, trough: ddTrough, troughDate: ddTroughDate };
}
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const f = (x: number | null, d = 2) => (x === null || !Number.isFinite(x) ? "n/a" : x.toFixed(d));
const pct = (x: number | null) => (x === null ? "n/a" : `${(x * 100).toFixed(1)}%`);
const inr = (x: number) => Math.round(x).toLocaleString("en-IN");

function isMain() {
  fs.mkdirSync(OUT, { recursive: true });
  const u = loadUniverse();
  const nret = niftyRet10();
  const cal = sessions();
  const deliv = loadDelivery();
  const below = niftyBelowEma200();
  const delivUniverse = [...u.keys()].filter((s) => deliv.has(s)).length;
  console.log(`IS-only. Stocks ${u.size}. Calendar ${cal[0]}..${cal[cal.length - 1]}. Entries ${START}..${END}. 2025–2026 not loaded.`);
  console.log(`Delivery: ${deliv.size} symbols with records, ${delivUniverse} of ${u.size} universe symbols matched.`);

  const results = VARIANTS.map((v) => ({ v, ...run(v, u, nret, cal, deliv, below) }));
  const yrs = ["2021", "2022", "2023", "2024"];
  const isDates = cal.filter((s) => s >= START);
  const bd = mtmDd(results[0]!.eq, isDates);

  const headline = [
    "| Variant | Trades | Win rate | Gross PF | Net PF | Expectancy R (net) | Net ₹ | Max DD ₹ (MTM) | Max DD % of ₹1.6L (MTM) | Max DD ₹ (realized) | Avg open slots | Slot use | DD ≤ 25%? |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|---|",
    ...results.map(({ v, trades, fun, eq }) => {
      const net = trades.reduce((a, t) => a + t.netPnl, 0);
      const ddM = mtmDd(eq, isDates).dd;
      const avgOpen = fun.openSum / fun.sessions;
      return `| ${v.label} | ${trades.length} | ${pct(trades.length ? trades.filter((t) => t.netPnl > 0).length / trades.length : null)} | ${f(pfOf(trades, "grossPnl"))} | ${f(pfOf(trades, "netPnl"))} | ${f(mean(trades.map((t) => t.netR)), 3)} | ${inr(net)} | ${inr(ddM)} | ${pct(ddM / BOOK)} | ${inr(maxDdRupees(trades))} | ${f(avgOpen)} | ${pct(avgOpen / SLOTS)} | ${ddM / BOOK <= DD_CAP_PCT ? "yes" : "no"} |`;
    }),
  ];

  const yearPf = [
    "| Variant (exit year, realized) | 2021 PF | 2022 PF | 2023 PF | 2024 PF | 2021 ₹ | 2022 ₹ | 2023 ₹ | 2024 ₹ |",
    "|---|---|---|---|---|---|---|---|---|",
    ...results.map(({ v, trades }) => {
      const by = yrs.map((y) => trades.filter((t) => t.exitDate.startsWith(y)));
      return `| ${v.id} | ${by.map((l) => f(pfOf(l, "netPnl"))).join(" | ")} | ${by.map((l) => inr(l.reduce((a, t) => a + t.netPnl, 0))).join(" | ")} |`;
    }),
  ];

  const reasons: Reason[] = ["STOP", "TRAIL_STOP", "TIME", "TREND", "DATA_END"];
  const reasonTable = [
    `| Variant | ${reasons.join(" | ")} |`, `|---|${reasons.map(() => "---").join("|")}|`,
    ...results.map(({ v, trades }) => `| ${v.id} | ${reasons.map((x) => trades.filter((t) => t.reason === x).length).join(" | ")} |`),
  ];

  const base = results[0]!;
  const funnel = [
    "| Variant | Stage-2 passes | RS > 0 | Delivery blocked | Delivery NO_DATA (not blocked) | Entries taken | Charge skips | Sessions at 4 open slots |",
    "|---|---|---|---|---|---|---|---|",
    ...results.map(({ v, fun }) => `| ${v.id} | ${fun.stage2} | ${fun.rsPass} | ${fun.delivFail} | ${fun.delivNoData} | ${fun.taken} | ${fun.chargeSkips} | ${fun.slotFullSessions} of ${fun.sessions} |`),
  ];

  const report = [
    `# Swing-V4 multi-slot portfolio, IS 2021–2024 only (refinement grid)`,
    ``,
    `Protocol: bars, delivery and NIFTY loaded through ${END}. Entries ${START}–${END}. 2025–2026 not loaded or evaluated. Stop for review before any OOS read.`,
    `Book: ${SLOTS} slots × ₹${inr(CAP_PER_SLOT)} = ₹${inr(BOOK)}. Charges: EQUITY_DELIVERY_COSTS. Slippage ${(SLIP * 100).toFixed(2)}% per side.`,
    `Universe: ${u.size} current liquid constituents (survivorship bias: today's list, back-tested).`,
    `Initial stop: ${STOP_ATR}x ATR(14) in every variant. Exits: 2 closes below EMA20; ${MAX_HOLD}-session max hold. Earnings blackout NOT applied. Corporate actions none applied.`,
    `Delivery history starts 2021-01-01, so NO_DATA covers the first weeks of 2021.`,
    `MTM drawdown = peak-to-trough of book + closed net P&L + open positions at close. Entry charges land at exit, so open-trade equity is slightly high during holds.`,
    `Sessions counted: IS 2021–2024 only. The previous run counted 2019–2020 warm-up sessions (no positions) in average open slots and slot-full sessions; that is corrected here.`,
    `Drawdown cap (from the request): MTM DD ≤ ${pct(DD_CAP_PCT)} of ₹${inr(BOOK)} = ₹${inr(BOOK * DD_CAP_PCT)}.`,
    `NIFTY closed below its 200 EMA on ${results[0]!.fun.regimeSessions} of ${base.fun.sessions} IS sessions (pause/cap states).`,
    ``,
    `**IS results**`,
    ...headline, ``,
    `**Year-by-year (exit year)**`,
    ...yearPf, ``,
    `**Exit reasons (count)**`,
    ...reasonTable, ``,
    `**Funnel**`,
    ...funnel, ``,
    `BASE worst MTM drawdown: ₹${inr(bd.dd)} (${pct(bd.dd / BOOK)} of book), from peak ₹${inr(bd.peak)} on ${bd.peakDate} to trough ₹${inr(bd.trough)} on ${bd.troughDate}.`,
    ``,
    `No pass gate was set for these refinements. The numbers are for review, not a verdict.`,
  ].join("\n");
  // Keep an OOS section that was already appended, so rerunning the IS grid does not erase the single OOS read.
  const repPath = path.join(OUT, "REPORT-swing-v4-is.md");
  const prior = fs.existsSync(repPath) ? fs.readFileSync(repPath, "utf8") : "";
  const oosAt = prior.indexOf("\n## OOS single read");
  fs.writeFileSync(repPath, report + "\n" + (oosAt >= 0 ? prior.slice(oosAt).trimEnd() + "\n" : ""));
  fs.writeFileSync(path.join(OUT, "trades-is.json"), JSON.stringify(Object.fromEntries(results.map((r) => [r.v.id, r.trades])), null, 2));
  console.log(report);
}

// ── OOS: one read, D2 only ───────────────────────────────────────────────────
function oosMain() {
  const repPath = path.join(OUT, "REPORT-swing-v4-is.md");
  if (!fs.existsSync(repPath)) throw new Error("IS report not found. Run the IS grid first (no flag).");
  const isReport = fs.readFileSync(repPath, "utf8");
  if (isReport.includes("## OOS single read")) throw new Error("The OOS read is already in the report. It is a single read; do not rerun.");
  const v = VARIANTS.find((x) => x.id === "D2")!;
  const u = loadUniverse();
  const nret = niftyRet10();
  const cal = sessions();
  const deliv = loadDelivery();
  const below = niftyBelowEma200();
  const { trades, fun, eq } = run(v, u, nret, cal, deliv, below);
  const dates = cal.filter((s) => s >= START);
  const dd = mtmDd(eq, dates);

  const forced = (t: Trade) => t.reason === "DATA_END"; // still open at the final bar, closed by the data cutoff
  if (trades.some((t) => forced(t) && t.exitDate !== OOS_END)) throw new Error("DATA_END exit before the final bar");
  const adj = trades.filter((t) => !forced(t));
  const top = (l: Trade[]) => l.reduce<Trade | undefined>((b, t) => (b === undefined || t.netPnl > b.netPnl ? t : b), undefined);
  const topAll = top(trades), topAdj = top(adj);
  const label = (t: Trade | undefined) => (t ? `${t.symbol} ${t.entryDate}→${t.exitDate} ₹${inr(t.netPnl)}` : "none");
  const netOf = (l: Trade[]) => l.reduce((a, t) => a + t.netPnl, 0);
  const winOf = (l: Trade[]) => (l.length ? l.filter((t) => t.netPnl > 0).length / l.length : null);
  const rowOf = (name: string, l: Trade[]) => `| ${name} | ${l.length} | ${pct(winOf(l))} | ${f(pfOf(l, "grossPnl"))} | ${f(pfOf(l, "netPnl"))} | ${f(mean(l.map((t) => t.netR)), 3)} | ${inr(netOf(l))} | ${inr(maxDdRupees(l))} |`;

  const adjPf = pfOf(adj, "netPnl");
  const exTopAdj = adj.filter((t) => t !== topAdj);
  const exTopAll = trades.filter((t) => t !== topAll);
  const netExTop = netOf(exTopAdj);
  const pfOk = adjPf !== null && adjPf >= 1.35;
  const nOk = adj.length >= 40;
  const netOk = netExTop > 0;
  const pass = pfOk && nOk && netOk;

  const reasons: Reason[] = ["STOP", "TRAIL_STOP", "TIME", "TREND", "DATA_END"];
  const section = [
    `## OOS single read (${OOS_START} to ${OOS_END}), D2 only`,
    ``,
    `D2 = A1 (3.5x ATR stop and trail from entry) + B1 (no new entries while NIFTY < EMA200) + C2 (candidates ranked by delivery qty surge) + 2% book risk sizing (₹3,200 risk, ₹40k notional cap, skip if charges > 12% of risk) + 2.0x ATR trail while NIFTY < EMA200.`,
    `Flat on ${OOS_START}. Read once. No other variant was run on OOS. Delivery covers 2026 (209 dates). Earnings blackout NOT applied. Survivorship bias (today's constituent list).`,
    `Funnel: stage-2 ${fun.stage2}, RS > 0 ${fun.rsPass}, delivery blocked ${fun.delivFail}, delivery NO_DATA ${fun.delivNoData}, entries ${fun.taken}, charge skips ${fun.chargeSkips}, sessions at 4 open slots ${fun.slotFullSessions} of ${fun.sessions}.`,
    ``,
    `| Set | Trades | Win rate | Gross PF | Net PF | Expectancy R (net) | Net ₹ | Realized max DD ₹ |`,
    `|---|---|---|---|---|---|---|---|`,
    rowOf("All OOS trades", trades),
    rowOf(`Excluding final-bar forced closes (DATA_END on ${OOS_END})`, adj),
    ``,
    `MTM max drawdown, all OOS trades: ₹${inr(dd.dd)} (${pct(dd.dd / BOOK)} of ₹1.6L book), peak ₹${inr(dd.peak)} on ${dd.peakDate} to trough ₹${inr(dd.trough)} on ${dd.troughDate}.`,
    ``,
    `**Year-by-year (exit year)**`,
    `| Year | Adjusted trades | Adjusted net PF | Adjusted net ₹ | All trades | All net PF | All net ₹ |`,
    `|---|---|---|---|---|---|---|`,
    ...["2025", "2026"].map((y) => {
      const a = adj.filter((t) => t.exitDate.startsWith(y));
      const l = trades.filter((t) => t.exitDate.startsWith(y));
      return `| ${y} | ${a.length} | ${f(pfOf(a, "netPnl"))} | ${inr(netOf(a))} | ${l.length} | ${f(pfOf(l, "netPnl"))} | ${inr(netOf(l))} |`;
    }),
    ``,
    `**Exit reasons (all OOS trades)**`,
    `| Reason | Count | Net ₹ | Mean net R |`,
    `|---|---|---|---|`,
    ...reasons.map((x) => {
      const l = trades.filter((t) => t.reason === x);
      return `| ${x} | ${l.length} | ${inr(netOf(l))} | ${f(mean(l.map((t) => t.netR)), 3)} |`;
    }),
    ``,
    `**Largest winning trade removed**`,
    `| Set | Trades | Net PF | Net ₹ |`,
    `|---|---|---|---|`,
    `| Adjusted, without ${label(topAdj)} | ${exTopAdj.length} | ${f(pfOf(exTopAdj, "netPnl"))} | ${inr(netExTop)} |`,
    `| All, without ${label(topAll)} | ${exTopAll.length} | ${f(pfOf(exTopAll, "netPnl"))} | ${inr(netOf(exTopAll))} |`,
    ``,
    `**Verdict gate (adjusted set, pre-set)**`,
    `- Net PF >= 1.35: got ${f(adjPf)} → ${pfOk ? "met" : "not met"}`,
    `- Trades >= 40: got ${adj.length} → ${nOk ? "met" : "not met"}`,
    `- Net profitable without the largest winning trade: got ₹${inr(netExTop)} → ${netOk ? "met" : "not met"}`,
    ``,
    `**Verdict: ${pass ? "PASS (SHADOW CANDIDATE)" : "HOLD / DO NOT PROMOTE"}.**`,
  ].join("\n");
  fs.writeFileSync(repPath, isReport.trimEnd() + "\n\n" + section + "\n");
  fs.writeFileSync(path.join(OUT, "oos-trades.json"), JSON.stringify(trades.map((t) => ({ ...t, forcedAtDataEnd: forced(t) })), null, 2));
  console.log(section);
}

if (MODE === "OOS") oosMain();
else isMain();
