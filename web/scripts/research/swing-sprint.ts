// Strategy sprint, part 1: Swing-V1 Mode B diagnostics and hypotheses. RESEARCH ONLY: reads .research-data, writes .test-data.
// Does not change src/lib/stockV2/swingV1.ts or any frozen hash.
//
// Protocol: IS = entries 2021-01-01..2024-12-31; OOS = entries 2025-01-01..2026-11-05 (the last bar in the dataset).
// Each period is a separate simulation that starts flat, so no IS trade can close with OOS prices.
// Bars before the period are used only as indicator warm-up. Every parameter is chosen on IS; OOS is read once per candidate.
//
// Run: node --import tsx scripts/research/swing-sprint.ts
import * as fs from "node:fs";
import * as path from "node:path";
import {
  emaSeries,
  highestHigh,
  return10d,
  simulateSwingV1,
  SWING_CONFIG_DEFAULTS,
  type DailyBar,
} from "../../src/lib/stockV2/swingV1.ts";
import { roundTripDeliveryCharges } from "../../src/lib/stockV2/risk.ts";
import { ALL_LIQUID_CONSTITUENTS } from "../../src/lib/services/breadthConstituents.generated.ts";

const ROOT = process.cwd();
const SERIES_DIR = path.join(ROOT, ".research-data", "upstox-daily-universe-verified-2026-11-08", "series");
const NIFTY_FILE = path.join(ROOT, ".research-data", "upstox-clean-2026-11-06-v1", "NSE_INDEX_Nifty_50__1d.json");
const CAL_FILE = path.join(ROOT, ".research-data", "upstox-daily-universe-verified-2026-11-08", "calendar.json");
const OUT = path.join(ROOT, ".test-data", "strategy-sprint", "swing");
const LAST_BAR = "2026-11-05";
const SLIP = 0.0005; // production's base slippage
const MAX_POS = 1; // Mode B: one position at a time

const IS_START = "2021-01-01", IS_END = "2024-12-31";
const OOS_START = "2025-01-01", OOS_END = LAST_BAR;

// ── Data ─────────────────────────────────────────────────────────────────────
type RawRow = [string, number, number, number, number, number];
interface Prep {
  bars: DailyBar[];
  byDate: Map<string, number>;
  closes: number[];
  highs: number[];
  lows: number[];
  e20: (number | null)[];
  e50: (number | null)[];
  volSma20: (number | null)[];
  atr14: (number | null)[];
}

function smaOf(values: number[], period: number): (number | null)[] {
  const out: (number | null)[] = new Array(values.length).fill(null);
  for (let i = period - 1; i < values.length; i++) {
    let s = 0;
    for (let k = i - period + 1; k <= i; k++) s += values[k];
    out[i] = s / period;
  }
  return out;
}

function prepare(bars: DailyBar[]): Prep {
  const closes = bars.map((b) => b.close);
  const highs = bars.map((b) => b.high);
  const lows = bars.map((b) => b.low);
  const tr = bars.map((b, i) => (i === 0 ? b.high - b.low : Math.max(b.high - b.low, Math.abs(b.high - closes[i - 1]), Math.abs(b.low - closes[i - 1]))));
  const byDate = new Map<string, number>();
  bars.forEach((b, i) => byDate.set(b.date, i));
  return {
    bars, byDate, closes, highs, lows,
    e20: emaSeries(closes, 20),
    e50: emaSeries(closes, 50),
    volSma20: smaOf(bars.map((b) => b.volume), 20),
    atr14: smaOf(tr, 14),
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
      .filter((b) => b.date <= LAST_BAR)
      .sort((a, b) => a.date.localeCompare(b.date));
    if (bars.length >= 100) out.set(c.symbol, prepare(bars));
  }
  return out;
}

function loadNifty(): DailyBar[] {
  const doc = JSON.parse(fs.readFileSync(NIFTY_FILE, "utf8")) as { bars: { t: string; o: number; h: number; l: number; c: number; v: number }[] };
  return doc.bars
    .map((b) => ({ date: b.t.slice(0, 10), open: b.o, high: b.h, low: b.l, close: b.c, volume: b.v }))
    .filter((b) => b.date <= LAST_BAR);
}

function sessionsBetween(from: string, to: string): string[] {
  const cal = JSON.parse(fs.readFileSync(CAL_FILE, "utf8")) as { sessions: string[] };
  return cal.sessions.filter((s) => s >= from && s <= to);
}

// ── Market regime (NIFTY 50) ─────────────────────────────────────────────────
interface Regime {
  bars: DailyBar[];
  idx: Map<string, number>;
  ema50: (number | null)[];
  ema200: (number | null)[];
  ret10: Map<string, number>;
}
function buildRegime(nifty: DailyBar[]): Regime {
  const closes = nifty.map((b) => b.close);
  const idx = new Map<string, number>();
  nifty.forEach((b, i) => idx.set(b.date, i));
  const ret10 = new Map<string, number>();
  for (let i = 10; i < nifty.length; i++) {
    const r = return10d(closes, i);
    if (r !== null) ret10.set(nifty[i].date, r);
  }
  return { bars: nifty, idx, ema50: emaSeries(closes, 50), ema200: emaSeries(closes, 200), ret10 };
}

// Regime tags on a signal date: close vs EMA50 and EMA200, and whether the 50 EMA is rising over 5 sessions.
interface RegimeTag { above50: boolean; above200: boolean; slope50Up: boolean }
function regimeTag(reg: Regime, date: string): RegimeTag | null {
  const i = reg.idx.get(date);
  if (i === undefined) return null;
  const c = reg.bars[i].close;
  const e50 = reg.ema50[i], e200 = reg.ema200[i], e50b = i >= 5 ? reg.ema50[i - 5] : null;
  if (e50 == null || e200 == null || e50b == null) return null;
  return { above50: c > e50, above200: c > e200, slope50Up: e50 > e50b };
}
function gatePasses(reg: Regime, date: string, gate: Gate): boolean {
  if (gate === "NONE") return true;
  const t = regimeTag(reg, date);
  if (!t) return false;
  return gate === "EMA50_SLOPE" ? t.above50 && t.slope50Up : t.above200;
}

// ── Engine ───────────────────────────────────────────────────────────────────
type Gate = "NONE" | "EMA50_SLOPE" | "EMA200";
type ExitRule = "PROD" | { initMult: number; trailMult: number; maxHold: number };
interface Variant {
  label: string;
  setup: "PROD" | "DON";
  donLookback: number; // DON only: breakout above the prior N highs
  gate: Gate;
  exit: ExitRule;
  capital: number;
  zeroBrokerage: boolean;
}

interface RTrade {
  symbol: string;
  setup: "BREAKOUT" | "PULLBACK";
  signalDate: string;
  entryDate: string;
  exitDate: string;
  entryFill: number;
  exitFill: number;
  exitReason: "STOP" | "BREAKEVEN" | "TARGET" | "TIME" | "TRAIL";
  holdingDays: number;
  qty: number;
  plannedRisk: number;
  grossPnl: number;
  netPnl: number;
  charges: number;
  brokerage: number;
  dpCharge: number;
  netR: number;
  grossR: number;
  regime: RegimeTag | null;
}

interface Open {
  symbol: string;
  setup: "BREAKOUT" | "PULLBACK";
  signalDate: string;
  entryDate: string;
  entryFill: number;
  stop0: number;
  currentStop: number;
  target: number;
  qty: number;
  plannedRisk: number;
  holdingDays: number;
  be: boolean;
  highSince: number;
  regime: RegimeTag | null;
}

function run(v: Variant, universe: Map<string, Prep>, reg: Regime, cal: string[]): RTrade[] {
  const done: RTrade[] = [];
  const open: Open[] = [];

  for (let di = 0; di < cal.length; di++) {
    const cur = cal[di];
    const prev = di > 0 ? cal[di - 1] : null;

    // 1. Exits on the current session.
    for (let k = open.length - 1; k >= 0; k--) {
      const p = open[k];
      const st = universe.get(p.symbol);
      if (!st) continue;
      const bi = st.byDate.get(cur);
      if (bi === undefined) continue;
      const bar = st.bars[bi];
      p.holdingDays++;
      let exitFill = 0;
      let reason: Done["reason"] | null = null;
      const last = di === cal.length - 1;

      if (v.exit === "PROD") {
        const stopDist = p.entryFill - p.stop0;
        if (!p.be && bar.high >= p.entryFill + 1.5 * stopDist) {
          p.be = true;
          p.currentStop = Math.max(p.currentStop, p.entryFill);
        }
        const stopHit = bar.low <= p.currentStop;
        const targetHit = bar.high >= p.target;
        if (stopHit) {
          reason = p.be && p.currentStop >= p.entryFill ? "BREAKEVEN" : "STOP";
          exitFill = Math.min(bar.open, p.currentStop) * (1 - SLIP);
        } else if (targetHit) {
          reason = "TARGET";
          exitFill = Math.max(bar.open, p.target);
        } else if (p.holdingDays >= 15 || last) {
          reason = "TIME";
          exitFill = bar.close * (1 - SLIP);
        }
      } else {
        const x = v.exit;
        const stopHit = bar.low <= p.currentStop;
        if (stopHit) {
          reason = p.currentStop > p.stop0 ? "TRAIL" : "STOP";
          exitFill = Math.min(bar.open, p.currentStop) * (1 - SLIP);
        } else if (p.holdingDays >= x.maxHold || last) {
          reason = "TIME";
          exitFill = bar.close * (1 - SLIP);
        } else {
          // Trail after the session closes: never lower the stop, and use today's high for the chandelier level.
          p.highSince = Math.max(p.highSince, bar.high);
          const atr = st.atr14[bi];
          if (atr !== null) p.currentStop = Math.max(p.currentStop, p.highSince - x.trailMult * atr);
        }
      }

      if (reason !== null) {
        const grossPnl = (exitFill - p.entryFill) * p.qty;
        const ch = roundTripDeliveryCharges("LONG", p.entryFill, exitFill, p.qty, v.zeroBrokerage);
        const netPnl = grossPnl - ch.total;
        done.push({
          symbol: p.symbol, setup: p.setup, signalDate: p.signalDate, entryDate: p.entryDate, exitDate: cur,
          entryFill: p.entryFill, exitFill, exitReason: reason, holdingDays: p.holdingDays, qty: p.qty,
          plannedRisk: p.plannedRisk, grossPnl, netPnl, charges: ch.total, brokerage: ch.brokerage, dpCharge: ch.dpCharge,
          netR: netPnl / p.plannedRisk, grossR: grossPnl / p.plannedRisk, regime: p.regime,
        });
        open.splice(k, 1);
      }
    }

    // 2. Entries: signals on the previous session, filled at the current session's open.
    if (!prev) continue;
    if (open.length >= MAX_POS) continue;
    const slots = MAX_POS - open.length;
    const nret = reg.ret10.get(prev);
    if (nret === undefined) continue;
    if (!gatePasses(reg, prev, v.gate)) continue;

    interface Cand { symbol: string; st: Prep; pi: number; ci: number; setup: "BREAKOUT" | "PULLBACK"; score: number; swingLow: number; atr: number | null; regime: RegimeTag | null }
    const cands: Cand[] = [];
    for (const [symbol, st] of universe) {
      if (open.some((p) => p.symbol === symbol)) continue;
      const pi = st.byDate.get(prev), ci = st.byDate.get(cur);
      if (pi === undefined || ci === undefined) continue;
      if (pi < 50) continue;
      const bar = st.bars[pi];
      if (bar.close < 100 || bar.close > 3500) continue;
      const e20 = st.e20[pi], e50 = st.e50[pi];
      if (e20 === null || e50 === null) continue;
      if (bar.close <= e20 || e20 <= e50) continue;
      const vs = st.volSma20[pi];
      if (vs === null || vs <= 0) continue;
      const vr = bar.volume / vs;
      if (vr < 1.3) continue;
      const sr = return10d(st.closes, pi);
      if (sr === null || sr <= nret) continue;
      const rs = sr - nret;

      let setup: "BREAKOUT" | "PULLBACK" | null = null;
      if (v.setup === "PROD") {
        const h10 = highestHigh(st.highs, 10, pi);
        if (h10 !== null && bar.close > h10) setup = "BREAKOUT";
        else if (bar.low <= e20 && bar.close > e20) setup = "PULLBACK";
      } else {
        const hl = highestHigh(st.highs, v.donLookback, pi);
        if (hl !== null && bar.close > hl) setup = "BREAKOUT";
      }
      if (setup === null) continue;

      const swingLow = Math.min(...st.lows.slice(Math.max(0, pi - 10), pi + 1));
      cands.push({ symbol, st, pi, ci, setup, score: rs * 100 * 0.6 + vr * 0.4, swingLow, atr: st.atr14[pi], regime: regimeTag(reg, prev) });
    }

    cands.sort((a, b) => b.score - a.score);
    for (const c of cands.slice(0, slots)) {
      const entryBar = c.st.bars[c.ci];
      const entryFill = entryBar.open * (1 + SLIP);
      let stop0: number, target: number, stopDist: number;
      if (v.exit === "PROD") {
        stopDist = Math.max(entryFill * 0.03, Math.min(entryFill * 0.045, entryFill - c.swingLow));
        stop0 = entryFill - stopDist;
        target = entryFill + 2.5 * stopDist;
      } else {
        if (c.atr === null) continue;
        stopDist = v.exit.initMult * c.atr;
        stop0 = entryFill - stopDist;
        target = Infinity;
      }
      const qty = Math.floor(v.capital / entryFill);
      if (qty <= 0) continue;
      open.push({
        symbol: c.symbol, setup: c.setup, signalDate: c.st.bars[c.pi].date, entryDate: cur, entryFill, stop0,
        currentStop: stop0, target, qty, plannedRisk: stopDist * qty, holdingDays: 0, be: false, highSince: entryBar.high, regime: c.regime,
      });
    }
  }
  return done;
}
type Done = { reason: RTrade["exitReason"] };

// ── Metrics ──────────────────────────────────────────────────────────────────
interface Metrics {
  trades: number; winRate: number | null; pf: number | null; grossPf: number | null; expectancyR: number | null;
  netInr: number; maxDdR: number; avgHold: number | null; chargesPerTrade: number | null; chargesPctRisk: number | null;
}
function metrics(list: RTrade[]): Metrics {
  const n = list.length;
  if (n === 0) return { trades: 0, winRate: null, pf: null, grossPf: null, expectancyR: null, netInr: 0, maxDdR: 0, avgHold: null, chargesPerTrade: null, chargesPctRisk: null };
  const pf = (key: "netPnl" | "grossPnl") => {
    const w = list.filter((t) => t[key] > 0).reduce((a, t) => a + t[key], 0);
    const l = -list.filter((t) => t[key] < 0).reduce((a, t) => a + t[key], 0);
    return l > 0 ? w / l : null;
  };
  const sorted = [...list].sort((a, b) => a.exitDate.localeCompare(b.exitDate));
  let cum = 0, peak = 0, dd = 0;
  for (const t of sorted) { cum += t.netR; peak = Math.max(peak, cum); dd = Math.max(dd, peak - cum); }
  return {
    trades: n,
    winRate: list.filter((t) => t.netPnl > 0).length / n,
    pf: pf("netPnl"),
    grossPf: pf("grossPnl"),
    expectancyR: list.reduce((a, t) => a + t.netR, 0) / n,
    netInr: list.reduce((a, t) => a + t.netPnl, 0),
    maxDdR: dd,
    avgHold: list.reduce((a, t) => a + t.holdingDays, 0) / n,
    chargesPerTrade: list.reduce((a, t) => a + t.charges, 0) / n,
    chargesPctRisk: list.reduce((a, t) => a + t.charges / t.plannedRisk, 0) / n,
  };
}

const f = (n: number | null | undefined, d = 2) => (n === null || n === undefined || !Number.isFinite(n) ? "n/a" : n.toFixed(d));
const pct = (n: number | null) => (n === null ? "n/a" : `${(n * 100).toFixed(1)}%`);
const row = (label: string, m: Metrics) =>
  `| ${label} | ${m.trades} | ${pct(m.winRate)} | ${f(m.pf)} | ${f(m.expectancyR, 3)} | ${f(m.maxDdR, 2)} | ${Math.round(m.netInr).toLocaleString("en-IN")} |`;
const HEAD = "| Run | Trades | Win rate | PF (net) | Expectancy R | Max DD (R) | Net ₹ |\n|---|---|---|---|---|---|---|";

// ── Main ─────────────────────────────────────────────────────────────────────
function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const universe = loadUniverse();
  const reg = buildRegime(loadNifty());
  const isCal = sessionsBetween(IS_START, IS_END);
  const oosCal = sessionsBetween(OOS_START, OOS_END);
  // Warm-up: the first session of each period has no previous signal session, so the first trade is the second session.
  console.log(`Universe: ${universe.size} stocks. IS sessions ${isCal.length}, OOS sessions ${oosCal.length}.`);

  const base: Omit<Variant, "label"> = { setup: "PROD", donLookback: 0, gate: "NONE", exit: "PROD", capital: 10_000, zeroBrokerage: false };

  // Parity: the research engine must reproduce production simulateSwingV1 on the same inputs before anything is read from it.
  const parityCal = sessionsBetween("2020-06-01", LAST_BAR);
  const prodOut = simulateSwingV1(new Map([...universe].map(([s, p]) => [s, p.bars])), reg.bars, parityCal, SWING_CONFIG_DEFAULTS.MODE_B_10K);
  const mine = run({ ...base, label: "parity" }, universe, reg, parityCal);
  const prodNet = prodOut.trades.reduce((a, t) => a + t.netPnl, 0);
  const mineNet = mine.reduce((a, t) => a + t.netPnl, 0);
  const parity = { production: prodOut.trades.length, research: mine.length, prodNet: Math.round(prodNet), researchNet: Math.round(mineNet) };
  const parityOk = parity.production === parity.research && Math.abs(prodNet - mineNet) < 1;
  console.log(`PARITY ${parityOk ? "OK" : "FAILED"}: ${JSON.stringify(parity)}`);
  if (!parityOk) throw new Error("research engine does not match production simulateSwingV1; stop");

  const runBoth = (v: Variant) => ({ is: run(v, universe, reg, isCal), oos: run(v, universe, reg, oosCal) });
  const results: Record<string, { is: RTrade[]; oos: RTrade[] }> = {};

  // A. Failure breakdown on IS only (baseline production rules).
  const v0: Variant = { ...base, label: "V0 production (no gate)" };
  results[v0.label] = runBoth(v0);
  const b = results[v0.label].is;

  const byRegime = (name: string, keyOf: (t: RTrade) => string) => {
    const groups = new Map<string, RTrade[]>();
    for (const t of b) groups.set(keyOf(t), [...(groups.get(keyOf(t)) ?? []), t]);
    return [`**${name}**`, HEAD, ...[...groups.entries()].sort().map(([k, list]) => row(k, metrics(list)))].join("\n");
  };
  const regimeKey = (t: RTrade) => (t.regime === null ? "warm-up" : `${t.regime.above50 ? "above" : "below"} EMA50, 50 EMA ${t.regime.slope50Up ? "rising" : "falling"}`);
  const regime200Key = (t: RTrade) => (t.regime === null ? "warm-up" : t.regime.above200 ? "above EMA200" : "below EMA200");
  const exitKey = (t: RTrade) => t.exitReason;
  const feeTable = (() => {
    const rows: string[] = ["| Capital per trade | Trades | Gross PF | Net PF | Charges ₹/trade | Charges as % of planned risk | Net ₹ |", "|---|---|---|---|---|---|---|"];
    for (const cap of [10_000, 25_000, 50_000]) {
      const v: Variant = { ...base, capital: cap, label: `fee ${cap}` };
      const list = run(v, universe, reg, isCal);
      const m = metrics(list);
      rows.push(`| ₹${cap.toLocaleString("en-IN")} | ${m.trades} | ${f(m.grossPf)} | ${f(m.pf)} | ${f(m.chargesPerTrade, 0)} | ${pct(m.chargesPctRisk)} | ${Math.round(m.netInr).toLocaleString("en-IN")} |`);
    }
    const zb: Variant = { ...base, zeroBrokerage: true, label: "zero brokerage" };
    const m0 = metrics(run(zb, universe, reg, isCal));
    rows.push(`| ₹10,000, zero brokerage (diagnostic) | ${m0.trades} | ${f(m0.grossPf)} | ${f(m0.pf)} | ${f(m0.chargesPerTrade, 0)} | ${pct(m0.chargesPctRisk)} | ${Math.round(m0.netInr).toLocaleString("en-IN")} |`);
    return rows.join("\n");
  })();

  const exitTable = [`**By exit reason (IS, V0)**`, HEAD, ...["STOP", "BREAKEVEN", "TARGET", "TIME", "TRAIL"].map((r) => {
    const list = b.filter((t) => exitKey(t) === r);
    return row(`${r} (avg R ${f(list.length ? list.reduce((a, t) => a + t.netR, 0) / list.length : null, 2)})`, metrics(list));
  })].join("\n");
  const setupTable = [`**By setup (IS, V0)**`, HEAD, ...["BREAKOUT", "PULLBACK"].map((s) => row(s, metrics(b.filter((t) => t.setup === s))))].join("\n");

  // B. Hypothesis 1, the pre-declared regime gate (NIFTY > EMA50 and 50 EMA rising). Applied to both periods.
  const v1: Variant = { ...base, gate: "EMA50_SLOPE", label: "V1 production + EMA50 regime gate" };
  results[v1.label] = runBoth(v1);

  // C. Hypothesis 2: Donchian breakout with ATR trailing stop. IS grid only, then one OOS read of the selected row.
  const grid: { lookback: number; trailMult: number; gate: Gate }[] = [];
  for (const lookback of [20, 55]) for (const trailMult of [2, 3]) for (const gate of ["NONE", "EMA50_SLOPE"] as Gate[]) grid.push({ lookback, trailMult, gate });
  const gridRows = grid.map((g) => {
    const v: Variant = { ...base, setup: "DON", donLookback: g.lookback, gate: g.gate, exit: { initMult: 2, trailMult: g.trailMult, maxHold: 30 }, label: `DON${g.lookback} trail ${g.trailMult}x ATR, gate ${g.gate}` };
    const is = run(v, universe, reg, isCal);
    return { v, g, m: metrics(is), is };
  });
  // Selection rule fixed before reading OOS: best IS PF among rows with at least 60 IS trades.
  const eligible = gridRows.filter((r) => r.m.trades >= 60 && r.m.pf !== null);
  const picked = eligible.sort((a, b) => (b.m.pf ?? 0) - (a.m.pf ?? 0))[0];
  const gridTable = [`**Donchian / ATR grid (IS only, 8 configs; selection = best IS PF with ≥ 60 trades)**`, HEAD,
    ...gridRows.map((r) => row(r.v.label, r.m))].join("\n");

  const oosOfPicked = run(picked.v, universe, reg, oosCal);
  const tables = {
    parity,
    fee: feeTable,
    regime50: byRegime("Regime at signal: NIFTY vs EMA50 and 50 EMA slope (IS, V0)", regimeKey),
    regime200: byRegime("Regime at signal: NIFTY vs EMA200 (IS, V0)", regime200Key),
    exits: exitTable,
    setups: setupTable,
    grid: gridTable,
  };

  // D. The final comparison, OOS read once for each pre-registered candidate.
  const cmp = [
    `**IS vs OOS (one read each)**`,
    HEAD,
    row("IS · V0 production", metrics(results[v0.label].is)),
    row("OOS · V0 production", metrics(results[v0.label].oos)),
    row("IS · V1 + EMA50 gate", metrics(results[v1.label].is)),
    row("OOS · V1 + EMA50 gate", metrics(results[v1.label].oos)),
    row(`IS · selected ${picked.v.label}`, picked.m),
    row(`OOS · selected ${picked.v.label}`, metrics(oosOfPicked)),
  ].join("\n");

  const report = [
    `# Swing-V1 sprint: IS 2021–2024, OOS 2025–2026 (data ends ${LAST_BAR})`,
    ``,
    `Parity check: the research engine reproduces production \`simulateSwingV1\` (trades ${parity.production}/${parity.research}, net ₹${parity.prodNet}/${parity.researchNet}).`,
    ``,
    tables.fee.length ? `## 1a. Fee drag (IS)\n\n${tables.fee}` : "",
    `## 1b. Breakdown (IS, production rules)\n\n${tables.regime50}\n\n${tables.regime200}\n\n${tables.exits}\n\n${tables.setups}`,
    `## 2. Hypotheses\n\n${tables.grid}`,
    `## 3. IS vs OOS\n\n${cmp}`,
    ``,
    `Selected Donchian config: ${picked.v.label}. Every parameter was chosen on IS. OOS was read once per listed candidate.`,
    `Universe: ${universe.size} current liquid constituents (survivorship bias: names that left the index are absent in both periods).`,
  ].join("\n");
  fs.writeFileSync(path.join(OUT, "REPORT-swing.md"), report + "\n");
  fs.writeFileSync(path.join(OUT, "results.json"), JSON.stringify({ parity, pickedLabel: picked.v.label, is: metrics(results[v0.label].is), v0Oos: metrics(results[v0.label].oos), v1Is: metrics(results[v1.label].is), v1Oos: metrics(results[v1.label].oos), pickedIs: picked.m, pickedOos: metrics(oosOfPicked), gridIs: gridRows.map((r) => ({ label: r.v.label, ...r.m })) }, null, 2));
  console.log(report);
}

main();
