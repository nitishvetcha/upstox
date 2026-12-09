// Swing-V2 in-sample study. RESEARCH ONLY. IS 2021–2024 ONLY.
// Bars are loaded through 2024-12-31 and no entry is taken before 2021-01-01. The 2025–2026 OOS window is never read.
// Warm-up bars from 2020-06 feed indicators only. Charges: roundTripDeliveryCharges (EQUITY_DELIVERY_COSTS schedule).
// Capital ₹25,000 per trade, one position at a time (Mode B rules otherwise).
//
// Run from web/: node --import tsx scripts/research/swing-v2-is.ts
import * as fs from "node:fs";
import * as path from "node:path";
import { emaSeries, highestHigh, return10d, type DailyBar } from "../../src/lib/stockV2/swingV1.ts";
import { roundTripDeliveryCharges } from "../../src/lib/stockV2/risk.ts";
import { ALL_LIQUID_CONSTITUENTS } from "../../src/lib/services/breadthConstituents.generated.ts";

const ROOT = process.cwd();
const SERIES_DIR = path.join(ROOT, ".research-data", "upstox-daily-universe-verified-2026-11-08", "series");
const NIFTY_FILE = path.join(ROOT, ".research-data", "upstox-clean-2026-11-06-v1", "NSE_INDEX_Nifty_50__1d.json");
const CAL_FILE = path.join(ROOT, ".research-data", "upstox-daily-universe-verified-2026-11-08", "calendar.json");
const OUT = path.join(ROOT, ".test-data", "strategy-sprint", "swing-v2-is");

const WARM_FROM = "2020-06-01"; // indicator warm-up only
const IS_START = "2021-01-01";
const IS_END = "2024-12-31"; // hard cutoff: nothing after this is loaded
const CAPITAL = 25_000;
const SLIP = 0.0005;
const MAX_POS = 1;
const BE_R = 1.5;
const TARGET_R = 2.5;
const MAX_HOLD = 15;
const GAP_MAX = 0.015; // H1: skip entries opening more than +1.5% above the signal close
const GAP_MIN = -0.01; // H1: skip entries opening more than 1.0% below the signal close

// ── Data ─────────────────────────────────────────────────────────────────────
type RawRow = [string, number, number, number, number, number];
interface Prep {
  bars: DailyBar[]; byDate: Map<string, number>; closes: number[]; highs: number[]; lows: number[];
  e20: (number | null)[]; e50: (number | null)[]; volSma20: (number | null)[]; atr14: (number | null)[];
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
  const byDate = new Map<string, number>();
  bars.forEach((b, i) => byDate.set(b.date, i));
  return {
    bars, byDate, closes, highs: bars.map((b) => b.high), lows: bars.map((b) => b.low),
    e20: emaSeries(closes, 20), e50: emaSeries(closes, 50),
    volSma20: smaOf(bars.map((b) => b.volume), 20),
    atr14: smaOf(tr, 14), // ATR(14) as the simple mean of true range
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
    if (bars.length >= 100) out.set(c.symbol, prepare(bars));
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

// ── Engine ───────────────────────────────────────────────────────────────────
interface Cfg {
  label: string;
  setup: "PROD" | "PB20";
  gap: boolean; // H1
  stop: "PROD" | number; // PROD = production % stop with swing-low; number = ATR multiple
  twoTier: boolean; // H3: no breakeven; exit on a close below EMA20
}
type Reason = "STOP" | "BREAKEVEN" | "TARGET" | "TIME" | "CLOSE_EMA20";
interface Trade {
  symbol: string; setup: "BREAKOUT" | "PULLBACK" | "PB20"; signalDate: string; entryDate: string; exitDate: string;
  entryFill: number; exitFill: number; reason: Reason; holdingDays: number; qty: number; plannedRisk: number; stopDist: number;
  grossPnl: number; netPnl: number; grossR: number; netR: number;
  gapOverR: number; slipR: number; chargesR: number; // stop-exit decomposition (see report)
}
interface Open {
  symbol: string; setup: Trade["setup"]; signalDate: string; entryDate: string; entryFill: number; stop0: number; currentStop: number;
  target: number; qty: number; plannedRisk: number; stopDist: number; holdingDays: number; be: boolean; sess: number;
}

function run(cfg: Cfg, u: Map<string, Prep>, nret: Map<string, number>, cal: string[]): { trades: Trade[]; gapBlocked: number } {
  const done: Trade[] = [];
  let open: Open[] = [];
  let gapBlocked = 0;

  for (let di = 0; di < cal.length; di++) {
    const cur = cal[di]!;
    const prev = di > 0 ? cal[di - 1]! : null;

    // 1. Exits on the current session
    for (let k = open.length - 1; k >= 0; k--) {
      const p = open[k]!;
      const st = u.get(p.symbol);
      if (!st) continue;
      const bi = st.byDate.get(cur);
      if (bi === undefined) continue;
      const bar = st.bars[bi]!;
      p.holdingDays++;
      const last = di === cal.length - 1;
      if (!cfg.twoTier && !p.be && bar.high >= p.entryFill + BE_R * p.stopDist) {
        p.be = true;
        p.currentStop = Math.max(p.currentStop, p.entryFill);
      }
      let reason: Reason | null = null;
      let raw = 0;
      let fill = 0;
      if (bar.low <= p.currentStop) {
        raw = Math.min(bar.open, p.currentStop); // a gap through the stop fills at the open
        fill = raw * (1 - SLIP);
        reason = p.be && p.currentStop >= p.entryFill ? "BREAKEVEN" : "STOP";
      } else if (bar.high >= p.target) {
        raw = Math.max(bar.open, p.target);
        fill = raw;
        reason = "TARGET";
      } else if (p.holdingDays >= MAX_HOLD || last) {
        raw = bar.close;
        fill = bar.close * (1 - SLIP);
        reason = "TIME";
      } else if (cfg.twoTier && st.e20[bi] !== null && bar.close < st.e20[bi]!) {
        raw = bar.close;
        fill = bar.close * (1 - SLIP);
        reason = "CLOSE_EMA20";
      }
      if (reason === null) continue;
      const grossPnl = (fill - p.entryFill) * p.qty;
      const ch = roundTripDeliveryCharges("LONG", p.entryFill, fill, p.qty, false);
      const netPnl = grossPnl - ch.total;
      done.push({
        symbol: p.symbol, setup: p.setup, signalDate: p.signalDate, entryDate: p.entryDate, exitDate: cur,
        entryFill: p.entryFill, exitFill: fill, reason, holdingDays: p.holdingDays, qty: p.qty, plannedRisk: p.plannedRisk, stopDist: p.stopDist,
        grossPnl, netPnl, grossR: grossPnl / p.plannedRisk, netR: netPnl / p.plannedRisk,
        gapOverR: reason === "STOP" ? (p.currentStop - raw) / p.stopDist : 0,
        slipR: reason === "STOP" ? (raw * SLIP) / p.stopDist : 0,
        chargesR: ch.total / p.plannedRisk,
      });
      open.splice(k, 1);
    }

    // 2. Entries on the previous session's signal, filled at today's open. None before IS_START.
    if (!prev || cur < IS_START) continue;
    const slots = MAX_POS - open.length;
    if (slots <= 0) continue;
    const nr = nret.get(prev);
    if (nr === undefined) continue;

    interface Cand { symbol: string; st: Prep; pi: number; ci: number; setup: Trade["setup"]; score: number; stopDist: number }
    const cands: Cand[] = [];
    for (const [symbol, st] of u) {
      if (open.some((p) => p.symbol === symbol)) continue;
      const pi = st.byDate.get(prev), ci = st.byDate.get(cur);
      if (pi === undefined || ci === undefined || pi < 50) continue;
      const bar = st.bars[pi]!;
      if (bar.close < 100 || bar.close > 3500) continue;
      const e20 = st.e20[pi], e50 = st.e50[pi];
      if (e20 === null || e50 === null) continue;
      if (bar.close <= e20 || e20 <= e50) continue;
      const sr = return10d(st.closes, pi);
      if (sr === null || sr <= nr) continue; // positive 10-day RS vs NIFTY
      const rs = sr - nr;
      const vs = st.volSma20[pi];
      const vr = vs !== null && vs > 0 ? bar.volume / vs : 1;

      let setup: Trade["setup"] | null = null;
      if (cfg.setup === "PROD") {
        if (vr < 1.3) continue;
        const h10 = highestHigh(st.highs, 10, pi);
        if (h10 !== null && bar.close > h10) setup = "BREAKOUT";
        else if (bar.low <= e20 && bar.close > e20) setup = "PULLBACK";
      } else {
        // H2: pullback to a rising 20 EMA with 20 EMA above 50 EMA. Touch-and-reclaim of the 20 EMA.
        const e20prev = pi >= 5 ? st.e20[pi - 5] : null;
        if (e20prev !== null && e20 > e20prev && bar.low <= e20 && bar.close > e20) setup = "PB20";
      }
      if (setup === null) continue;

      let stopDist: number;
      const entryRef = st.bars[ci]!.open * (1 + SLIP);
      if (cfg.stop === "PROD") {
        const swingLow = Math.min(...st.lows.slice(Math.max(0, pi - 10), pi + 1));
        stopDist = Math.max(entryRef * 0.03, Math.min(entryRef * 0.045, entryRef - swingLow));
      } else {
        const atr = st.atr14[pi];
        if (atr === null || atr === undefined) continue;
        stopDist = cfg.stop * atr;
      }
      cands.push({ symbol, st, pi, ci, setup, score: rs * 100 * 0.6 + vr * 0.4, stopDist });
    }
    cands.sort((a, b) => b.score - a.score);

    let taken = 0;
    for (const c of cands) {
      if (taken >= slots) break;
      const openBar = c.st.bars[c.ci]!;
      const prevClose = c.st.bars[c.pi]!.close;
      const gapPct = openBar.open / prevClose - 1;
      if (cfg.gap && (gapPct > GAP_MAX || gapPct < GAP_MIN)) {
        gapBlocked++;
        continue;
      }
      const entryFill = openBar.open * (1 + SLIP);
      const qty = Math.floor(CAPITAL / entryFill);
      if (qty <= 0) continue;
      const stop0 = entryFill - c.stopDist;
      open.push({
        symbol: c.symbol, setup: c.setup, signalDate: c.st.bars[c.pi]!.date, entryDate: cur, entryFill, stop0, currentStop: stop0,
        target: entryFill + TARGET_R * c.stopDist, qty, plannedRisk: c.stopDist * qty, stopDist: c.stopDist, holdingDays: 0, be: false, sess: di,
      });
      taken++;
    }
  }
  return { trades: done, gapBlocked };
}

// ── Metrics ──────────────────────────────────────────────────────────────────
function maxDdR(list: Trade[]): number {
  const sorted = [...list].sort((a, b) => a.exitDate.localeCompare(b.exitDate));
  let cum = 0, peak = 0, dd = 0;
  for (const t of sorted) { cum += t.netR; peak = Math.max(peak, cum); dd = Math.max(dd, peak - cum); }
  return dd;
}
const pfOf = (list: Trade[], key: "netPnl" | "grossPnl") => {
  const w = list.filter((t) => t[key] > 0).reduce((a, t) => a + t[key], 0);
  const l = -list.filter((t) => t[key] < 0).reduce((a, t) => a + t[key], 0);
  return l > 0 ? w / l : null;
};
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const f = (x: number | null, d = 2) => (x === null || !Number.isFinite(x) ? "n/a" : x.toFixed(d));
const pct = (x: number | null) => (x === null ? "n/a" : `${(x * 100).toFixed(1)}%`);

// ── Main ─────────────────────────────────────────────────────────────────────
const CONFIGS: Cfg[] = [
  { label: "V0 production rules", setup: "PROD", gap: false, stop: "PROD", twoTier: false },
  { label: "V0 + H1 gap filter", setup: "PROD", gap: true, stop: "PROD", twoTier: false },
  { label: "V1 PB20, 2.0x ATR stop (H2)", setup: "PB20", gap: false, stop: 2.0, twoTier: false },
  { label: "V1 + H1 gap filter", setup: "PB20", gap: true, stop: 2.0, twoTier: false },
  { label: "V2 PB20, 3.0x ATR catastrophe + close<EMA20 (H3)", setup: "PB20", gap: false, stop: 3.0, twoTier: true },
  { label: "V2 + H1 gap filter", setup: "PB20", gap: true, stop: 3.0, twoTier: true },
];

function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const u = loadUniverse();
  const nret = niftyRet10();
  const cal = sessions();
  console.log(`IS-only run. Stocks ${u.size}. Calendar ${cal[0]} to ${cal[cal.length - 1]} (warm-up from ${WARM_FROM}; entries from ${IS_START}). OOS not loaded.`);

  const results = CONFIGS.map((cfg) => ({ cfg, ...run(cfg, u, nret, cal) }));

  const HEAD = "| Variant | Trades | Win rate | Gross PF | Net PF | Avg stop R (net) | Expectancy R (net) | Max DD R | Gap-blocked candidates |\n|---|---|---|---|---|---|---|---|---|";
  const metricRow = (label: string, list: Trade[], blocked: number) => {
    const stops = list.filter((t) => t.reason === "STOP" || t.reason === "BREAKEVEN");
    return `| ${label} | ${list.length} | ${pct(list.length ? list.filter((t) => t.netPnl > 0).length / list.length : null)} | ${f(pfOf(list, "grossPnl"))} | ${f(pfOf(list, "netPnl"))} | ${f(mean(stops.map((t) => t.netR)))} | ${f(mean(list.map((t) => t.netR)), 3)} | ${f(maxDdR(list))} | ${blocked} |`;
  };
  const hypoTable = [`**Hypotheses, IS 2021–2024 only, ₹25,000 per trade**`, HEAD, ...results.map((r) => metricRow(r.cfg.label, r.trades, r.gapBlocked))].join("\n");

  const reasons = ["STOP", "BREAKEVEN", "TARGET", "TIME", "CLOSE_EMA20"] as Reason[];
  const reasonTable = [`**Exit reasons (count, mean net R)**`, `| Variant | ${reasons.join(" | ")} |`, `|---|${reasons.map(() => "---").join("|")}|`,
    ...results.map((r) => `| ${r.cfg.label} | ${reasons.map((x) => { const l = r.trades.filter((t) => t.reason === x); return l.length ? `${l.length} (${f(mean(l.map((t) => t.netR)))})` : "0"; }).join(" | ")} |`)].join("\n");

  // H3: decomposition of STOP exits. net R = -1 - gapOverR - slipR - chargesR (exact for STOP exits, which fill at the stop)
  const decompRows = results.filter((r) => !r.cfg.gap).map((r) => {
    const s = r.trades.filter((t) => t.reason === "STOP");
    const gap = s.filter((t) => t.gapOverR > 0);
    const intra = s.filter((t) => t.gapOverR === 0);
    return `| ${r.cfg.label} | ${s.length} | ${pct(s.length ? gap.length / s.length : null)} | ${f(mean(s.map((t) => t.netR)))} | ${f(mean(s.map((t) => t.gapOverR)))} | ${f(mean(s.map((t) => t.slipR)), 3)} | ${f(mean(s.map((t) => t.chargesR)))} | ${f(mean(gap.map((t) => t.netR)))} | ${f(mean(intra.map((t) => t.netR)))} |`;
  });
  const decompTable = [`**H3: where the stop overshoot comes from (STOP exits, IS)**`,
    `| Variant | STOP exits | Gap-through share | Mean net R | Gap overshoot R | Slippage R | Charges R | Mean net R, gap-through | Mean net R, intraday-hit |`,
    `|---|---|---|---|---|---|---|---|---|`, ...decompRows].join("\n");

  const report = [
    `# Swing-V2 in-sample study (IS 2021–2024 only)`,
    ``,
    `Protocol: bars loaded through ${IS_END}; entries ${IS_START}–${IS_END}; OOS 2025–2026 not loaded and not evaluated. Charges: EQUITY_DELIVERY_COSTS via roundTripDeliveryCharges. Capital ₹${CAPITAL.toLocaleString("en-IN")}/trade, one position.`,
    `Universe: ${u.size} current liquid constituents (survivorship bias). Entry at next open + ${(SLIP * 100).toFixed(2)}% slippage. Breakeven at +${BE_R}R (off in two-tier), target +${TARGET_R}R, 15-day time exit.`,
    ``,
    `Gap filter (H1): skip an entry if the open is more than +${(GAP_MAX * 100).toFixed(1)}% or less than ${(GAP_MIN * 100).toFixed(1)}% vs the signal close. "Gap-blocked candidates" counts candidate-days the filter removed, not trades.`,
    ``,
    hypoTable,
    ``,
    decompTable,
    ``,
    `Reading the decomposition: in this engine a stop that is not gapped through fills exactly at the stop, so the only overshoot beyond −1R is the gap, the slippage and the charges. Intraday range adds nothing beyond the stop in this model. That is a model limit: real intraday fills can be worse than the stop level.`,
    ``,
    reasonTable,
    ``,
    `Not done here: no OOS evaluation, no candidate selection. Pick at most one candidate from this table, then we decide whether to run OOS once.`,
  ].join("\n");
  fs.writeFileSync(path.join(OUT, "REPORT-swing-v2-is.md"), report + "\n");
  fs.writeFileSync(path.join(OUT, "results.json"), JSON.stringify(results.map((r) => ({ label: r.cfg.label, trades: r.trades.length, gapBlocked: r.gapBlocked, netPf: pfOf(r.trades, "netPnl"), grossPf: pfOf(r.trades, "grossPnl"), maxDdR: maxDdR(r.trades), expR: mean(r.trades.map((t) => t.netR)) })), null, 2));
  console.log(report);
}

main();
