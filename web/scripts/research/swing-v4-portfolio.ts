// Swing-V4 multi-slot portfolio. RESEARCH ONLY.
// IS 2021–2024 only. Bars load through 2024-12-31; 2025–2026 is never read. The OOS read waits for review.
//
// Entry: signal on the prior session's close, fill at the next open + 0.05% slippage.
//   Stage-2 trend: close >= 88% of the 252-session high; close > EMA20 > EMA50 > EMA200.
//   RS: stock 10-session return minus NIFTY 10-session return > 0. Candidates ranked by this excess, highest first.
//   Delivery (only where a bhavcopy record exists for the symbol and signal day): DELIV_PER >= 50 AND DELIV_QTY >= 1.5x its prior-20-session average.
//     No record, or fewer than 15 prior records, means not blocked, and the case is counted.
//   Earnings blackout: NOT applied. nse-earnings-calendar.json status is UNAVAILABLE.
// Book: 4 slots, ₹40,000 notional cap per slot, one position per symbol. Free slots fill at the open.
// Exits (checked each session, including the entry session):
//   STOP: initial catastrophe stop at 3.5x ATR(14) below entry. Fills at min(open, stop).
//   TRAIL_STOP: after a survived bar, trail = highest high since entry - 3.0x ATR(14). Ratchets up only; it applies from the next session.
//   TIME: 60-session max hold, exit at close.
//   TREND: 2 consecutive closes below EMA20, exit at the 2nd close.
//   DATA_END: still open at the last IS session, exit at close.
// Charges: roundTripDeliveryCharges (EQUITY_DELIVERY_COSTS). ATR is a 14-session simple average of true range, as in swing-v3.
// Corporate actions: none applied. The verifier found 0 VERIFIED events, and the daily series is already adjusted.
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
const IS_END = "2024-12-31"; // hard cutoff: nothing after this is loaded
const SLOTS = 4;
const CAP_PER_SLOT = 40_000;
const BOOK = SLOTS * CAP_PER_SLOT;
const SLIP = 0.0005;
const HI_LOOKBACK = 252;
const NEAR_HIGH = 0.88;
const STOP_ATR = 3.5;
const TRAIL_ATR = 3.0;
const MAX_HOLD = 60;
const DELIV_PER_MIN = 50;
const DELIV_MULT = 1.5;
const DELIV_LOOKBACK = 20;
const DELIV_MIN_HIST = 15;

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
      .filter((b) => b.date >= WARM_FROM && b.date <= IS_END)
      .sort((a, b) => a.date.localeCompare(b.date));
    if (bars.length >= HI_LOOKBACK + 50) out.set(c.symbol, prepare(bars));
  }
  return out;
}
function niftyRet10(): Map<string, number> {
  const doc = JSON.parse(fs.readFileSync(NIFTY_FILE, "utf8")) as { bars: { t: string; c: number }[] };
  const bars = doc.bars.map((b) => ({ date: b.t.slice(0, 10), close: b.c })).filter((b) => b.date >= WARM_FROM && b.date <= IS_END);
  const closes = bars.map((b) => b.close);
  const out = new Map<string, number>();
  for (let i = 10; i < bars.length; i++) {
    const r = return10d(closes, i);
    if (r !== null) out.set(bars[i]!.date, r);
  }
  return out;
}
function sessions(): string[] {
  const cal = JSON.parse(fs.readFileSync(CAL_FILE, "utf8")) as { sessions: string[] };
  return cal.sessions.filter((s) => s >= WARM_FROM && s <= IS_END);
}
// symbol -> date -> delivery record. The bhavcopy history starts in 2021, so 2019–2020 has no delivery check.
interface DelivRec { qty: number; per: number }
type DelivMap = Map<string, Map<string, DelivRec>>;
function loadDelivery(): DelivMap {
  const raw = JSON.parse(fs.readFileSync(DELIV_FILE, "utf8")) as Record<string, Record<string, { delivQty: number; delivPer: number }>>;
  const out: DelivMap = new Map();
  for (const [date, bySym] of Object.entries(raw)) {
    if (date < WARM_FROM || date > IS_END) continue;
    for (const [sym, r] of Object.entries(bySym)) {
      let m = out.get(sym);
      if (!m) { m = new Map(); out.set(sym, m); }
      m.set(date, { qty: r.delivQty, per: r.delivPer });
    }
  }
  return out;
}

// ── Engine ───────────────────────────────────────────────────────────────────
type Reason = "STOP" | "TRAIL_STOP" | "TIME" | "TREND" | "DATA_END";
interface Trade {
  symbol: string; entryDate: string; exitDate: string; entryFill: number; exitFill: number; reason: Reason; holdingDays: number;
  qty: number; plannedRisk: number; grossPnl: number; netPnl: number; grossR: number; netR: number;
}
interface Open {
  symbol: string; entryDate: string; entryFill: number; stop0: number; currentStop: number; qty: number;
  plannedRisk: number; holdingDays: number; highSince: number; belowRun: number;
}
interface Funnel {
  stage2: number; rsPass: number; delivPass: number; delivFail: number; delivNoData: number;
  taken: number; slotFullSessions: number; openSum: number; sessions: number;
}

function delivGate(deliv: DelivMap, symbol: string, sig: string, sigIdx: number, cal: string[]): "PASS" | "FAIL" | "NO_DATA" {
  const m = deliv.get(symbol);
  const rec = m?.get(sig);
  if (!m || !rec) return "NO_DATA";
  let sum = 0, n = 0;
  for (let k = Math.max(0, sigIdx - DELIV_LOOKBACK); k < sigIdx; k++) {
    const r = m.get(cal[k]!);
    if (r) { sum += r.qty; n++; }
  }
  if (n < DELIV_MIN_HIST) return "NO_DATA";
  const avg = sum / n;
  return rec.per >= DELIV_PER_MIN && rec.qty >= DELIV_MULT * avg ? "PASS" : "FAIL";
}

function run(useDeliv: boolean, u: Map<string, Prep>, nret: Map<string, number>, cal: string[], deliv: DelivMap): { trades: Trade[]; fun: Funnel } {
  const done: Trade[] = [];
  const open: Open[] = [];
  const fun: Funnel = { stage2: 0, rsPass: 0, delivPass: 0, delivFail: 0, delivNoData: 0, taken: 0, slotFullSessions: 0, openSum: 0, sessions: 0 };
  for (let di = 0; di < cal.length; di++) {
    const cur = cal[di]!;
    const prev = di > 0 ? cal[di - 1]! : null;
    const last = di === cal.length - 1;

    // 1. Entries: prior-session signal, filled at today's open. Nothing before IS_START.
    if (prev && cur >= IS_START) {
      const slots = SLOTS - open.length;
      const nr = nret.get(prev);
      if (slots <= 0) fun.slotFullSessions++;
      if (nr !== undefined && slots > 0) {
        interface Cand { symbol: string; st: Prep; ci: number; rsx: number; atr: number }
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
          if (useDeliv) {
            const g = delivGate(deliv, symbol, prev, di - 1, cal);
            if (g === "FAIL") { fun.delivFail++; continue; }
            if (g === "PASS") fun.delivPass++; else fun.delivNoData++;
          }
          cands.push({ symbol, st, ci, rsx, atr });
        }
        cands.sort((a, b) => b.rsx - a.rsx);
        for (const c of cands.slice(0, slots)) {
          const openBar = c.st.bars[c.ci]!;
          const entryFill = openBar.open * (1 + SLIP);
          const qty = Math.floor(CAP_PER_SLOT / entryFill);
          if (qty <= 0) continue;
          const stopDist = STOP_ATR * c.atr;
          const stop0 = entryFill - stopDist;
          open.push({
            symbol: c.symbol, entryDate: cur, entryFill, stop0, currentStop: stop0, qty, plannedRisk: stopDist * qty,
            holdingDays: 0, highSince: openBar.high, belowRun: 0,
          });
          fun.taken++;
        }
      }
    }

    // 2. Exits, checked for every open position including today's entries (their entry bar is a real bar).
    for (let k = open.length - 1; k >= 0; k--) {
      const p = open[k]!;
      const st = u.get(p.symbol)!;
      const bi = st.byDate.get(cur);
      if (bi === undefined) continue;
      const bar = st.bars[bi]!;
      p.holdingDays++;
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
        const atr = st.atr14[bi];
        if (atr != null) p.currentStop = Math.max(p.currentStop, p.highSince - TRAIL_ATR * atr);
        continue;
      }
      const fill = raw * (1 - SLIP);
      const grossPnl = (fill - p.entryFill) * p.qty;
      const ch = roundTripDeliveryCharges("LONG", p.entryFill, fill, p.qty, false);
      const netPnl = grossPnl - ch.total;
      done.push({
        symbol: p.symbol, entryDate: p.entryDate, exitDate: cur, entryFill: p.entryFill, exitFill: fill, reason, holdingDays: p.holdingDays,
        qty: p.qty, plannedRisk: p.plannedRisk, grossPnl, netPnl, grossR: grossPnl / p.plannedRisk, netR: netPnl / p.plannedRisk,
      });
      open.splice(k, 1);
    }

    // 3. Self-checks: the book never exceeds its slots, holds one row per symbol, and never reads past IS_END.
    if (open.length > SLOTS) throw new Error(`slot overflow ${open.length} on ${cur}`);
    if (new Set(open.map((p) => p.symbol)).size !== open.length) throw new Error(`duplicate symbol on ${cur}`);
    if (cur > IS_END) throw new Error(`session past IS_END: ${cur}`);
    fun.openSum += open.length;
    fun.sessions++;
  }
  for (const t of done) {
    if (t.exitDate > IS_END || t.entryDate < IS_START) throw new Error(`trade outside IS window: ${t.symbol} ${t.entryDate}..${t.exitDate}`);
    if (t.qty * t.entryFill > CAP_PER_SLOT * 1.0001) throw new Error(`notional over slot cap: ${t.symbol} ${t.entryDate}`);
  }
  return { trades: done, fun };
}

// ── Metrics ──────────────────────────────────────────────────────────────────
const pfOf = (list: Trade[], key: "netPnl" | "grossPnl") => {
  const w = list.filter((t) => t[key] > 0).reduce((a, t) => a + t[key], 0);
  const l = -list.filter((t) => t[key] < 0).reduce((a, t) => a + t[key], 0);
  return l > 0 ? w / l : null;
};
function maxDdR(list: Trade[]): number {
  const sorted = [...list].sort((a, b) => a.exitDate.localeCompare(b.exitDate));
  let cum = 0, peak = 0, dd = 0;
  for (const t of sorted) { cum += t.netR; peak = Math.max(peak, cum); dd = Math.max(dd, peak - cum); }
  return dd;
}
function maxDdRupees(list: Trade[]): number {
  const sorted = [...list].sort((a, b) => a.exitDate.localeCompare(b.exitDate));
  let cum = 0, peak = 0, dd = 0;
  for (const t of sorted) { cum += t.netPnl; peak = Math.max(peak, cum); dd = Math.max(dd, peak - cum); }
  return dd;
}
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const f = (x: number | null, d = 2) => (x === null || !Number.isFinite(x) ? "n/a" : x.toFixed(d));
const pct = (x: number | null) => (x === null ? "n/a" : `${(x * 100).toFixed(1)}%`);
const inr = (x: number) => Math.round(x).toLocaleString("en-IN");

function summaryRow(label: string, trades: Trade[], fun: Funnel): string {
  const net = trades.reduce((a, t) => a + t.netPnl, 0);
  const ddR = maxDdRupees(trades);
  return `| ${label} | ${trades.length} | ${pct(trades.length ? trades.filter((t) => t.netPnl > 0).length / trades.length : null)} | ${f(pfOf(trades, "grossPnl"))} | ${f(pfOf(trades, "netPnl"))} | ${f(mean(trades.map((t) => t.netR)), 3)} | ${f(maxDdR(trades))} | ${inr(net)} | ${pct(ddR / BOOK)} | ${f(mean(trades.map((t) => t.holdingDays)), 1)} | ${f(fun.openSum / fun.sessions, 2)} | ${pct(fun.openSum / fun.sessions / SLOTS)} |`;
}

function isMain() {
  fs.mkdirSync(OUT, { recursive: true });
  const u = loadUniverse();
  const nret = niftyRet10();
  const cal = sessions();
  const deliv = loadDelivery();
  const delivUniverse = [...u.keys()].filter((s) => deliv.has(s)).length;
  console.log(`IS-only. Stocks ${u.size}. Calendar ${cal[0]}..${cal[cal.length - 1]}. Entries ${IS_START}..${IS_END}. 2025–2026 not loaded.`);
  console.log(`Delivery: ${deliv.size} symbols with records, ${delivUniverse} of ${u.size} universe symbols matched.`);

  const main = run(true, u, nret, cal, deliv);
  const abl = run(false, u, nret, cal, deliv);

  const HEAD = "| Variant | Trades | Win rate | Gross PF | Net PF | Expectancy R (net) | Max DD R | Net ₹ | Max DD ₹ (% of ₹1.6L book) | Avg hold (sessions) | Avg open slots | Slot use |\n|---|---|---|---|---|---|---|---|---|---|---|---|";
  const rows = [
    summaryRow("MAIN (delivery on)", main.trades, main.fun),
    summaryRow("ABLATION (delivery off)", abl.trades, abl.fun),
  ];

  const f2 = main.fun;
  const funnel = [
    "| Step (MAIN) | Count |", "|---|---|",
    `| Stage-2 trend passes (close >= 88% of 252-session high, EMA20 > EMA50 > EMA200) | ${f2.stage2} |`,
    `| + RS vs NIFTY 10-session > 0 | ${f2.rsPass} |`,
    `| + delivery PASS | ${f2.delivPass} |`,
    `| delivery FAIL (blocked) | ${f2.delivFail} |`,
    `| delivery NO_DATA (not blocked, counted) | ${f2.delivNoData} |`,
    `| Entries taken | ${f2.taken} |`,
    `| Sessions with all 4 slots full at signal time | ${f2.slotFullSessions} of ${f2.sessions} |`,
  ];

  const reasons: Reason[] = ["STOP", "TRAIL_STOP", "TIME", "TREND", "DATA_END"];
  const reasonTable = [
    "| Exit reason | Count | Net ₹ | Mean net R |", "|---|---|---|---|",
    ...reasons.map((x) => {
      const l = main.trades.filter((t) => t.reason === x);
      return `| ${x} | ${l.length} | ${inr(l.reduce((a, t) => a + t.netPnl, 0))} | ${f(mean(l.map((t) => t.netR)), 3)} |`;
    }),
  ];

  const years = [...new Set(main.trades.map((t) => t.exitDate.slice(0, 4)))].sort();
  const yearTable = [
    "| Exit year | Trades | Win rate | Net PF | Net ₹ |", "|---|---|---|---|---|",
    ...years.map((y) => {
      const l = main.trades.filter((t) => t.exitDate.startsWith(y));
      return `| ${y} | ${l.length} | ${pct(l.length ? l.filter((t) => t.netPnl > 0).length / l.length : null)} | ${f(pfOf(l, "netPnl"))} | ${inr(l.reduce((a, t) => a + t.netPnl, 0))} |`;
    }),
  ];

  const net = main.trades.reduce((a, t) => a + t.netPnl, 0);
  const report = [
    `# Swing-V4 multi-slot portfolio, IS 2021–2024 only`,
    ``,
    `Protocol: bars and delivery loaded through ${IS_END}. Entries ${IS_START}–${IS_END}. 2025–2026 not loaded or evaluated. Stop for review before any OOS read.`,
    `Book: ${SLOTS} slots × ₹${inr(CAP_PER_SLOT)} = ₹${inr(BOOK)}. Charges: EQUITY_DELIVERY_COSTS. Slippage ${(SLIP * 100).toFixed(2)}% per side.`,
    `Universe: ${u.size} current liquid constituents (survivorship bias: today's list, back-tested).`,
    `Stops: initial ${STOP_ATR}x ATR(14); trail ${TRAIL_ATR}x ATR(14) from highest high since entry; exit on 2 closes below EMA20; ${MAX_HOLD}-session max hold.`,
    `Earnings blackout: NOT applied (no calendar source; nse-earnings-calendar.json = UNAVAILABLE). Corporate actions: none applied (0 verified factors; series already adjusted).`,
    `Delivery history starts 2021-01-01, so 2021's first ~3 weeks of signals may have NO_DATA; delivery is not checked for 2019–2020 warm-up.`,
    `No pass gate was set for V4 before the run. The numbers below are for review.`,
    ``,
    `**IS results**`,
    HEAD, ...rows, ``,
    `Avg open slots = mean open positions per session (of ${SLOTS}); Slot use = that mean ÷ ${SLOTS}. Max DD ₹ uses realized (closed-trade) equity only.`,
    ``,
    `**MAIN funnel**`,
    ...funnel, ``,
    `**MAIN exit reasons**`,
    ...reasonTable, ``,
    `**MAIN by exit year**`,
    ...yearTable, ``,
    `MAIN net ₹ ${inr(net)} on a ₹${inr(BOOK)} book (${pct(net / BOOK)}).`,
  ].join("\n");
  fs.writeFileSync(path.join(OUT, "REPORT-swing-v4-is.md"), report + "\n");
  fs.writeFileSync(path.join(OUT, "trades-is.json"), JSON.stringify({ main: main.trades, ablation: abl.trades }, null, 2));
  console.log(report);
}

isMain();
