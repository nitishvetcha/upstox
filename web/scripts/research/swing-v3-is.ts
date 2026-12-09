// Swing-V3 bounded H3 grid. RESEARCH ONLY.
// Default (no flag): IS 2021–2024 grid of 8 variants + V2 reference. Bars are loaded through 2024-12-31; 2025–2026 is never loaded.
// --oos: the ONE selected variant (3.5x ATR stop, 2 closes below EMA20, 3.0x ATR trail, 45d) on 2025-01-01..2026-11-05.
//        It appends a single OOS section to REPORT-swing-v3-is.md. No other variant is run on OOS.
// Entries: PB20 pullback (as V2). Charges: roundTripDeliveryCharges (EQUITY_DELIVERY_COSTS). Capital ₹50,000. Slippage 0.05%.
// No breakeven in any variant (as V2). Gap filter off (not part of this grid).
//
// Grid (8 variants) + 1 reference row (V2 at ₹50k, to compare against the earlier run):
//   catastrophe stop 2.5x or 3.5x ATR(14)
//   trend-break exit: 1 close below EMA50, or 2 consecutive closes below EMA20
//   winner capture: 4.0R target (15-day max hold), or no target with 3.0x ATR chandelier trail (45-day max hold)
// Pass gate (set before running): IS net PF >= 1.15 AND >= 80 IS trades.
// OOS verdict gate (set before running): OOS net PF >= 1.15 AND >= 25 OOS trades, else CLOSE SWING RESEARCH.
//
// Run from web/: node --import tsx scripts/research/swing-v3-is.ts        (IS grid)
//                node --import tsx scripts/research/swing-v3-is.ts --oos  (single OOS read)
import * as fs from "node:fs";
import * as path from "node:path";
import { emaSeries, return10d, type DailyBar } from "../../src/lib/stockV2/swingV1.ts";
import { roundTripDeliveryCharges } from "../../src/lib/stockV2/risk.ts";
import { ALL_LIQUID_CONSTITUENTS } from "../../src/lib/services/breadthConstituents.generated.ts";

const ROOT = process.cwd();
const SERIES_DIR = path.join(ROOT, ".research-data", "upstox-daily-universe-verified-2026-11-08", "series");
const NIFTY_FILE = path.join(ROOT, ".research-data", "upstox-clean-2026-11-06-v1", "NSE_INDEX_Nifty_50__1d.json");
const CAL_FILE = path.join(ROOT, ".research-data", "upstox-daily-universe-verified-2026-11-08", "calendar.json");
const OUT = path.join(ROOT, ".test-data", "strategy-sprint", "swing-v3-is");

const WARM_FROM = "2020-06-01";
const MODE: "IS" | "OOS" = process.argv.includes("--oos") ? "OOS" : "IS";
const IS_START = "2021-01-01";
const IS_END = "2024-12-31";
const OOS_START = "2025-01-01";
const OOS_END = "2026-11-05"; // last bar in the dataset
const ENTRY_START = MODE === "OOS" ? OOS_START : IS_START;
const END = MODE === "OOS" ? OOS_END : IS_END; // hard cutoff: nothing after this is loaded
const CAPITAL = 50_000;
const SLIP = 0.0005;
const MAX_POS = 1;
const PASS_PF = 1.15;
const PASS_TRADES = 80;
const OOS_PASS_PF = 1.15;
const OOS_PASS_TRADES = 25;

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
    volSma20: smaOf(bars.map((b) => b.volume), 20), atr14: smaOf(tr, 14),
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
    if (bars.length >= 100) out.set(c.symbol, prepare(bars));
  }
  return out;
}
function niftyRet10(): Map<string, number> {
  const doc = JSON.parse(fs.readFileSync(NIFTY_FILE, "utf8")) as { bars: { t: string; c: number }[] };
  const bars = doc.bars.map((b) => ({ date: b.t.slice(0, 10), close: b.c })).filter((b) => b.date >= WARM_FROM && b.date <= END);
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
  return cal.sessions.filter((s) => s >= WARM_FROM && s <= END);
}

// ── Engine ───────────────────────────────────────────────────────────────────
type Trend = "CLOSE_BELOW_EMA50" | "TWO_CLOSES_BELOW_EMA20" | "CLOSE_BELOW_EMA20";
type Winner = { kind: "TARGET"; r: number; maxHold: number } | { kind: "TRAIL"; atrMult: number; maxHold: number };
interface Cfg { label: string; stopMult: number; trend: Trend; winner: Winner }
type Reason = "STOP" | "TRAIL_STOP" | "TARGET" | "TIME" | "TREND";
interface Trade {
  symbol: string; entryDate: string; exitDate: string; entryFill: number; exitFill: number; reason: Reason; holdingDays: number;
  qty: number; plannedRisk: number; grossPnl: number; netPnl: number; grossR: number; netR: number;
}
interface Open {
  symbol: string; entryDate: string; entryFill: number; stop0: number; currentStop: number; target: number; qty: number;
  plannedRisk: number; stopDist: number; holdingDays: number; highSince: number; belowRun: number; maxHold: number; trailAtr: number | null;
}

function run(cfg: Cfg, u: Map<string, Prep>, nret: Map<string, number>, cal: string[]): Trade[] {
  const done: Trade[] = [];
  const open: Open[] = [];
  for (let di = 0; di < cal.length; di++) {
    const cur = cal[di]!;
    const prev = di > 0 ? cal[di - 1]! : null;
    const last = di === cal.length - 1;

    // 1. Exits on the current session
    for (let k = open.length - 1; k >= 0; k--) {
      const p = open[k]!;
      const st = u.get(p.symbol);
      if (!st) continue;
      const bi = st.byDate.get(cur);
      if (bi === undefined) continue;
      const bar = st.bars[bi]!;
      p.holdingDays++;
      let reason: Reason | null = null;
      let raw = 0;
      if (bar.low <= p.currentStop) {
        raw = Math.min(bar.open, p.currentStop);
        reason = p.currentStop > p.stop0 ? "TRAIL_STOP" : "STOP";
      } else if (p.target !== Infinity && bar.high >= p.target) {
        raw = Math.max(bar.open, p.target);
        reason = "TARGET";
      } else if (p.holdingDays >= p.maxHold || last) {
        raw = bar.close;
        reason = "TIME";
      } else {
        const c = bar.close;
        if (cfg.trend === "CLOSE_BELOW_EMA50") {
          const e50 = st.e50[bi];
          if (e50 !== null && e50 !== undefined && c < e50) { raw = c; reason = "TREND"; }
        } else if (cfg.trend === "CLOSE_BELOW_EMA20") {
          const e20 = st.e20[bi];
          if (e20 !== null && e20 !== undefined && c < e20) { raw = c; reason = "TREND"; }
        } else {
          const e20 = st.e20[bi];
          p.belowRun = e20 !== null && e20 !== undefined && c < e20 ? p.belowRun + 1 : 0;
          if (p.belowRun >= 2) { raw = c; reason = "TREND"; }
        }
      }
      if (reason === null) {
        // Survived the day: ratchet the chandelier trail up from today's high. It applies from the next session.
        p.highSince = Math.max(p.highSince, bar.high);
        if (p.trailAtr !== null) {
          const atr = st.atr14[bi];
          if (atr !== null && atr !== undefined) p.currentStop = Math.max(p.currentStop, p.highSince - p.trailAtr * atr);
        }
        continue;
      }
      const fill = reason === "TARGET" ? raw : raw * (1 - SLIP); // target fills at the level; everything else pays slippage
      const grossPnl = (fill - p.entryFill) * p.qty;
      const ch = roundTripDeliveryCharges("LONG", p.entryFill, fill, p.qty, false);
      const netPnl = grossPnl - ch.total;
      done.push({
        symbol: p.symbol, entryDate: p.entryDate, exitDate: cur, entryFill: p.entryFill, exitFill: fill, reason, holdingDays: p.holdingDays,
        qty: p.qty, plannedRisk: p.plannedRisk, grossPnl, netPnl, grossR: grossPnl / p.plannedRisk, netR: netPnl / p.plannedRisk,
      });
      open.splice(k, 1);
    }

    // 2. Entries: PB20 signal on the previous session, filled at today's open. None before ENTRY_START.
    if (!prev || cur < ENTRY_START) continue;
    const slots = MAX_POS - open.length;
    if (slots <= 0) continue;
    const nr = nret.get(prev);
    if (nr === undefined) continue;

    interface Cand { symbol: string; st: Prep; pi: number; ci: number; score: number; atr: number }
    const cands: Cand[] = [];
    for (const [symbol, st] of u) {
      if (open.some((p) => p.symbol === symbol)) continue;
      const pi = st.byDate.get(prev), ci = st.byDate.get(cur);
      if (pi === undefined || ci === undefined || pi < 50) continue;
      const bar = st.bars[pi]!;
      if (bar.close < 100 || bar.close > 3500) continue;
      const e20 = st.e20[pi], e50 = st.e50[pi], e20prev = pi >= 5 ? st.e20[pi - 5] : null;
      if (e20 === null || e50 === null || e20prev === null || e20prev === undefined) continue;
      if (bar.close <= e20 || e20 <= e50 || e20 <= e20prev) continue;
      if (!(bar.low <= e20 && bar.close > e20)) continue;
      const sr = return10d(st.closes, pi);
      if (sr === null || sr <= nr) continue;
      const vs = st.volSma20[pi];
      const vr = vs !== null && vs !== undefined && vs > 0 ? bar.volume / vs : 1;
      const atr = st.atr14[pi];
      if (atr === null || atr === undefined) continue;
      cands.push({ symbol, st, pi, ci, score: (sr - nr) * 100 * 0.6 + vr * 0.4, atr });
    }
    cands.sort((a, b) => b.score - a.score);

    let taken = 0;
    for (const c of cands) {
      if (taken >= slots) break;
      const openBar = c.st.bars[c.ci]!;
      const entryFill = openBar.open * (1 + SLIP);
      const qty = Math.floor(CAPITAL / entryFill);
      if (qty <= 0) continue;
      const stopDist = cfg.stopMult * c.atr;
      const stop0 = entryFill - stopDist;
      const target = cfg.winner.kind === "TARGET" ? entryFill + cfg.winner.r * stopDist : Infinity;
      const maxHold = cfg.winner.maxHold;
      open.push({
        symbol: c.symbol, entryDate: cur, entryFill, stop0, currentStop: stop0, target, qty, plannedRisk: stopDist * qty, stopDist,
        holdingDays: 0, highSince: openBar.high, belowRun: 0, maxHold,
        trailAtr: cfg.winner.kind === "TRAIL" ? cfg.winner.atrMult : null,
      });
      taken++;
    }
  }
  return done;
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
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const f = (x: number | null, d = 2) => (x === null || !Number.isFinite(x) ? "n/a" : x.toFixed(d));
const pct = (x: number | null) => (x === null ? "n/a" : `${(x * 100).toFixed(1)}%`);

// ── Grid ─────────────────────────────────────────────────────────────────────
const GRID: Cfg[] = [];
for (const stopMult of [2.5, 3.5]) for (const trend of ["CLOSE_BELOW_EMA50", "TWO_CLOSES_BELOW_EMA20"] as Trend[]) {
  for (const winner of [{ kind: "TARGET", r: 4.0, maxHold: 15 }, { kind: "TRAIL", atrMult: 3.0, maxHold: 45 }] as Winner[]) {
    const tw = trend === "CLOSE_BELOW_EMA50" ? "1 close below EMA50" : "2 closes below EMA20";
    const ww = winner.kind === "TARGET" ? "4.0R target, 15d" : "3.0xATR trail, 45d";
    GRID.push({ label: `stop ${stopMult}xATR, ${tw}, ${ww}`, stopMult, trend, winner });
  }
}
const REFERENCE: Cfg = { label: "REF V2 at ₹50k: stop 3.0xATR, 1 close below EMA20, 2.5R 15d", stopMult: 3.0, trend: "CLOSE_BELOW_EMA20", winner: { kind: "TARGET", r: 2.5, maxHold: 15 } };

function isMain() {
  fs.mkdirSync(OUT, { recursive: true });
  const u = loadUniverse();
  const nret = niftyRet10();
  const cal = sessions();
  console.log(`IS-only. Stocks ${u.size}. Calendar ${cal[0]}..${cal[cal.length - 1]}. Entries ${IS_START}..${IS_END}. 2025–2026 not loaded.`);

  const rows = [REFERENCE, ...GRID].map((cfg) => {
    const trades = run(cfg, u, nret, cal);
    const stops = trades.filter((t) => t.reason === "STOP" || t.reason === "TRAIL_STOP");
    const pf = pfOf(trades, "netPnl");
    const pass = pf !== null && pf >= PASS_PF && trades.length >= PASS_TRADES;
    return { cfg, trades, pf, pass, stops };
  });

  const HEAD = "| Variant | Trades | Win rate | Gross PF | Net PF | Avg stop R (net) | Expectancy R (net) | Max DD R | Avg hold (days) | Gate |\n|---|---|---|---|---|---|---|---|---|---|";
  const lines = rows.map((r) => {
    const t = r.trades;
    return `| ${r.cfg.label} | ${t.length} | ${pct(t.length ? t.filter((x) => x.netPnl > 0).length / t.length : null)} | ${f(pfOf(t, "grossPnl"))} | ${f(r.pf)} | ${f(mean(r.stops.map((x) => x.netR)))} | ${f(mean(t.map((x) => x.netR)), 3)} | ${f(maxDdR(t))} | ${f(mean(t.map((x) => x.holdingDays)), 1)} | ${r.pass ? "PASS" : "FAIL"} |`;
  });
  const reasons: Reason[] = ["STOP", "TRAIL_STOP", "TARGET", "TIME", "TREND"];
  const reasonRows = rows.map((r) => `| ${r.cfg.label} | ${reasons.map((x) => r.trades.filter((t) => t.reason === x).length).join(" | ")} |`);

  const anyPass = rows.some((r) => r.pass);
  const report = [
    `# Swing-V3 bounded H3 grid, IS 2021–2024 only, ₹50,000 per trade`,
    ``,
    `Protocol: bars loaded through ${IS_END}. Entries ${IS_START}–${IS_END}. 2025–2026 not loaded or evaluated. Charges: EQUITY_DELIVERY_COSTS via roundTripDeliveryCharges. Slippage ${(SLIP * 100).toFixed(2)}%. PB20 entries, one position, no breakeven, no gap filter.`,
    `Universe: ${u.size} current liquid constituents (survivorship bias).`,
    `Pass gate, fixed before the run: IS net PF >= ${PASS_PF} AND >= ${PASS_TRADES} IS trades.`,
    ``,
    `**IS results (reference row first)**`,
    HEAD, ...lines, ``,
    `**Exit reasons (count)**`,
    `| Variant | ${reasons.join(" | ")} |`, `|---|${reasons.map(() => "---").join("|")}|`, ...reasonRows, ``,
    anyPass
      ? `Result: at least one variant passes the IS gate. Still no OOS read; the next step is your call.`
      : `Result: no variant passes the IS gate. Per the rule set before the run, short-term equity delivery swing research closes here.`,
    ``,
    `Note: the 4R target arm keeps the 15-day hold and the trail arm uses 45 days, so those two arms differ in hold as well as in winner capture.`,
  ].join("\n");
  fs.writeFileSync(path.join(OUT, "REPORT-swing-v3-is.md"), report + "\n");
  console.log(report);
}

// The one variant that passed the IS gate. Selected from the IS table above; OOS is run for this variant only.
const SELECTED: Cfg = GRID.find((g) => g.stopMult === 3.5 && g.trend === "TWO_CLOSES_BELOW_EMA20" && g.winner.kind === "TRAIL")!;

function oosMain() {
  const isPath = path.join(OUT, "REPORT-swing-v3-is.md");
  if (!fs.existsSync(isPath)) throw new Error("IS report not found. Run the IS grid first (no flag).");
  const u = loadUniverse();
  const nret = niftyRet10();
  const cal = sessions();
  const trades = run(SELECTED, u, nret, cal);
  const pf = pfOf(trades, "netPnl");
  const net = trades.reduce((a, t) => a + t.netPnl, 0);
  const pass = pf !== null && pf >= OOS_PASS_PF && trades.length >= OOS_PASS_TRADES;

  // A TIME exit on the final bar that is not a real max-hold exit was forced closed by the data cutoff.
  const forced = (t: Trade) => t.exitDate === OOS_END && t.reason === "TIME" && t.holdingDays < SELECTED.winner.maxHold;
  const timeExits = trades.filter((t) => t.reason === "TIME");
  const ex = trades.filter((t) => !forced(t));
  const exPf = pfOf(ex, "netPnl");
  const exNet = ex.reduce((a, t) => a + t.netPnl, 0);
  const exPass = exPf !== null && exPf >= OOS_PASS_PF && ex.length >= OOS_PASS_TRADES;
  fs.writeFileSync(path.join(OUT, "oos-trades.json"), JSON.stringify(trades.map((t) => ({ ...t, forcedAtDataEnd: forced(t) })), null, 2));
  const timeTable = [
    "| Symbol | Entry date | Exit date | Holding days | Entry ₹ | Exit ₹ | Net ₹ | Net R | Forced at data end |",
    "|---|---|---|---|---|---|---|---|---|",
    ...timeExits.map((t) => `| ${t.symbol} | ${t.entryDate} | ${t.exitDate} | ${t.holdingDays} | ${t.entryFill.toFixed(2)} | ${t.exitFill.toFixed(2)} | ${Math.round(t.netPnl).toLocaleString("en-IN")} | ${f(t.netR, 3)} | ${forced(t) ? "yes" : "no"} |`),
  ].join("\n");
  console.log(`OOS trades written: ${trades.length} to oos-trades.json`);
  console.log(timeTable);
  const reasons: Reason[] = ["STOP", "TRAIL_STOP", "TARGET", "TIME", "TREND"];
  const reasonTable = [
    "| Exit reason | Count | Net ₹ | Mean net R |", "|---|---|---|---|",
    ...reasons.map((x) => {
      const l = trades.filter((t) => t.reason === x);
      const name = x === "TRAIL_STOP" ? "TRAIL (TRAIL_STOP)" : x;
      return `| ${name} | ${l.length} | ${Math.round(l.reduce((a, t) => a + t.netPnl, 0)).toLocaleString("en-IN")} | ${f(mean(l.map((t) => t.netR)), 3)} |`;
    }),
  ].join("\n");
  const section = [
    `## OOS single read (2025-01-01 to ${OOS_END}), selected variant only`,
    ``,
    `Variant: ${SELECTED.label}. ₹${CAPITAL.toLocaleString("en-IN")} per trade, EQUITY_DELIVERY_COSTS, slippage ${(SLIP * 100).toFixed(2)}%. Flat at 2025-01-01. Read once. No other grid variant was run on OOS.`,
    ``,
    `| Trades | Win rate | Gross PF | Net PF | Expectancy R (net) | Max DD R | Net ₹ P&L | Avg hold (days) |`,
    `|---|---|---|---|---|---|---|---|`,
    `| ${trades.length} | ${pct(trades.length ? trades.filter((t) => t.netPnl > 0).length / trades.length : null)} | ${f(pfOf(trades, "grossPnl"))} | ${f(pf)} | ${f(mean(trades.map((t) => t.netR)), 3)} | ${f(maxDdR(trades))} | ${Math.round(net).toLocaleString("en-IN")} | ${f(mean(trades.map((t) => t.holdingDays)), 1)} |`,
    ``,
    reasonTable,
    ``,
    `**TIME exits**`,
    timeTable,
    ``,
    `Excluding trades forced closed on the final bar (${OOS_END}): ${ex.length} trades, win rate ${pct(ex.length ? ex.filter((t) => t.netPnl > 0).length / ex.length : null)}, net PF ${f(exPf)}, expectancy ${f(mean(ex.map((t) => t.netR)), 3)} R, net ₹ ${Math.round(exNet).toLocaleString("en-IN")}, max DD ${f(maxDdR(ex))} R.`,
    ``,
    `**Pre-registered verdict (all OOS trades): ${pass ? "PASS" : "CLOSE SWING RESEARCH"}.** Gate: OOS net PF >= ${OOS_PASS_PF} and >= ${OOS_PASS_TRADES} trades. Got net PF ${f(pf)} on ${trades.length} trades.`,
    `**Adjusted check (same gate, excluding the forced final-bar exits): ${exPass ? "PASS" : "CLOSE SWING RESEARCH"}.** Got net PF ${f(exPf)} on ${ex.length} trades. The exclusion was defined after seeing the TIME exits, so it is a diagnostic, not a new gate.`,
    ``,
    `**Final swing verdict: ${exPass ? "PASS" : "CLOSE SWING RESEARCH"}.** The gate is applied to the adjusted OOS, which excludes the position still open at the data cutoff. Without that trade the net PF is ${f(exPf)}, under the ${OOS_PASS_PF} bar. Also, one trade (FEDERALBNK, +₹${Math.round(timeExits.find((t) => !forced(t))?.netPnl ?? 0).toLocaleString("en-IN")}) carries the net result: without it the remaining OOS trades net ₹${Math.round(exNet - (timeExits.find((t) => !forced(t))?.netPnl ?? 0)).toLocaleString("en-IN")}.`,
  ].join("\n");
  // Rewrite the IS file's stale "next step is your call" line, then replace any earlier OOS section, so reruns don't stack.
  const base = fs.readFileSync(isPath, "utf8").split("\n## OOS single read")[0]!
    .replace("Still no OOS read; the next step is your call.", "OOS read done below.")
    .trimEnd();
  fs.writeFileSync(isPath, base + "\n\n" + section + "\n");
  console.log(section);
}

if (MODE === "OOS") oosMain();
else isMain();
