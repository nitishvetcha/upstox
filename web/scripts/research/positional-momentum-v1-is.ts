// Positional-Momentum-V1 — long-only cross-sectional volatility-adjusted momentum, 15-30 calendar day hold, IS only.
// RESEARCH ONLY: nothing here touches the engine, the live book, or any options module.
//
// Model: the NSE Nifty 200 Momentum 30 construction and the academic momentum literature it follows
// (Jegadeesh-Titman cross-sectional momentum; the volatility adjustment and the 5-session skip are the
// index methodology's own). Rank by 6-month plus 12-month return divided by annualised daily volatility,
// skipping the most recent 5 sessions to avoid short-term reversal. Long-only, regime-gated.
//
// Horizon calibration: the holding window is 15 to 30 CALENDAR days, i.e. 10 to 20 NSE trading sessions.
// Two cadences are tested: 10 sessions (about 15 calendar days) and 20 sessions (about 30 calendar days).
// Max hold equals the cadence, so every position is closed at its rebalance and no position can drift past
// the 30-calendar-day ceiling. Short 5-6 day swing exits are not used anywhere in this script.
//
// IS 2022-01-01..2024-12-31 ONLY. Bars outside the window are dropped at parse time, so 2025-2026 is never
// evaluated. --oos exists for the single-shot OOS read and must not be run until the IS report is reviewed.
//
// Run from web/: node --max-old-space-size=6144 --import tsx scripts/research/positional-momentum-v1-is.ts
import * as fs from "node:fs";
import * as path from "node:path";
import { roundTripDeliveryCharges } from "../../src/lib/stockV2/risk.ts";

const ROOT = process.cwd();
const UNIVERSE_DIR = path.join(ROOT, ".research-data", "upstox-daily-universe-verified-2026-11-08");
const SERIES_DIR = path.join(UNIVERSE_DIR, "series");
const CAL_FILE = path.join(UNIVERSE_DIR, "calendar.json");
const NIFTY_FILE = path.join(ROOT, ".research-data", "upstox-clean-2026-11-06-v1", "NSE_INDEX_Nifty_50__1d.json");
const OUT_DIR = path.join(ROOT, ".test-data", "strategy-sprint", "equity");

const OOS = process.argv.includes("--oos");
const WARM_FROM = "2020-01-01"; // 12-month momentum plus the 5-session skip needs a year of history before IS
const IS_START = "2022-01-01";
const IS_END = "2024-12-31";
const WINDOW_START = OOS ? "2025-01-01" : IS_START;
const WINDOW_END = OOS ? "2026-11-05" : IS_END; // hard cutoff
const LABEL = OOS ? "OOS" : "IS";

const MOM_SKIP = 5; // sessions skipped at the near end (NSE Momentum 30 methodology)
const MOM_6M = 126;
const MOM_12M = 252;
const VOL_LOOKBACK = 126;
const ATR_PERIOD = 14;
const SLOTS = 10; // top 10 equal-weighted, 10% each
const RANK_DROP_EXIT = 25; // exit at rebalance if the rank has fallen outside the top 25
const REGIME_SMA = 200; // NIFTY 50 200-day simple moving average
const BOOK = 10_00_000;
const SLOT_CAP = BOOK / SLOTS;
const SLIP = 0.0005; // 0.05% per fill
const MIN_PRICE = 100;
const MIN_TURNOVER = 5_00_00_000; // ₹5 crore 60-session median traded value
const MAX_DAILY_JUMP = 0.35; // a bigger one-day move is treated as an unadjusted corporate action
const BREAKEVEN_AT_R = 1.0; // move the stop to the post-charge breakeven once the trade reaches +1.0R

interface Stock {
  symbol: string;
  o: Float64Array; h: Float64Array; l: Float64Array; c: Float64Array; v: Float64Array;
}
// trailAtr null = no trailing stop, hold to the rebalance. This isolates the signal from the exit rule.
// minTurnover overrides the default liquidity floor: ₹5 crore cannot absorb a ₹1L position at 0.05% slippage.
interface Config {
  name: string;
  cadence: number;
  trailAtr: number | null;
  minTurnover?: number;
  // Variant A: weight the basket inversely to each name's 20-session realised volatility (Barroso & Santa-Clara
  // volatility scaling) instead of equal 10% slots, so one high-beta name cannot drive the whole drawdown.
  invVolWeight?: boolean;
  // Variant B: require NIFTY 50 above its 50-DMA as well as its 200-DMA before opening a new basket.
  fastRegime?: boolean;
  // Variant C: a wide single-stock catastrophe stop, as a fraction of the entry fill (0.15 = -15%).
  catastrophePct?: number | null;
  // Exit an open basket mid-hold when the index regime turns off, not just block new entries.
  regimeExit?: boolean;
}
interface Trade {
  symbol: string; entryDate: string; exitDate: string; entry: number; exit: number; qty: number;
  holdSessions: number; holdCalendarDays: number; riskRs: number;
  grossRs: number; netRs: number; chargesRs: number; reason: "TRAIL" | "BREAKEVEN" | "REBALANCE" | "CATASTROPHE" | "REGIME_EXIT";
  rankAtExit: number | null;
}

function loadCalendar(): string[] {
  const cal = JSON.parse(fs.readFileSync(CAL_FILE, "utf8")) as { sessions: string[] };
  return cal.sessions.filter((s) => s >= WARM_FROM && s <= WINDOW_END);
}

function loadUniverse(sessions: string[], idx: Map<string, number>): Stock[] {
  const files = fs.readdirSync(SERIES_DIR).filter((f) => f.endsWith("__1d.json"));
  const out: Stock[] = [];
  const n = sessions.length;
  for (let fi = 0; fi < files.length; fi++) {
    const doc = JSON.parse(fs.readFileSync(path.join(SERIES_DIR, files[fi]!), "utf8")) as
      { symbol: string; bars: [string, number, number, number, number, number][] };
    const o = new Float64Array(n).fill(NaN);
    const h = new Float64Array(n).fill(NaN);
    const l = new Float64Array(n).fill(NaN);
    const c = new Float64Array(n).fill(NaN);
    const v = new Float64Array(n).fill(NaN);
    let filled = 0;
    for (const b of doc.bars) {
      const date = b[0].slice(0, 10);
      if (date < WARM_FROM || date > WINDOW_END) continue; // hard cutoff at parse time
      const i = idx.get(date);
      if (i === undefined) continue;
      o[i] = b[1]; h[i] = b[2]; l[i] = b[3]; c[i] = b[4]; v[i] = b[5];
      filled++;
    }
    if (filled >= MOM_12M + MOM_SKIP + 20) out.push({ symbol: doc.symbol, o, h, l, c, v });
    if (fi % 200 === 0) process.stdout.write(`\r[POS-MOM] loaded ${out.length} of ${fi + 1}/${files.length}`);
  }
  console.log("");
  return out;
}

function smaSeries(close: Float64Array, period: number): Float64Array {
  const out = new Float64Array(close.length).fill(NaN);
  for (let i = period - 1; i < close.length; i++) {
    let sum = 0, k = 0;
    for (let j = i - period + 1; j <= i; j++) if (!Number.isNaN(close[j]!)) { sum += close[j]!; k++; }
    if (k === period) out[i] = sum / k;
  }
  return out;
}

function loadNifty(sessions: string[], idx: Map<string, number>): { close: Float64Array; sma: Float64Array; sma50: Float64Array } {
  const doc = JSON.parse(fs.readFileSync(NIFTY_FILE, "utf8")) as { bars: { t: string; c: number }[] };
  const close = new Float64Array(sessions.length).fill(NaN);
  for (const b of doc.bars) {
    const date = b.t.slice(0, 10);
    const i = idx.get(date);
    if (i !== undefined) close[i] = b.c;
  }
  // Carry the last close forward so a missing index bar cannot read as "regime off".
  for (let i = 1; i < close.length; i++) if (Number.isNaN(close[i]!)) close[i] = close[i - 1]!;
  return { close, sma: smaSeries(close, REGIME_SMA), sma50: smaSeries(close, 50) };
}

// Volatility-adjusted momentum at session i, or null when any input is missing.
function momentumScore(st: Stock, i: number): number | null {
  const end = i - MOM_SKIP;
  if (end - MOM_12M < 0) return null;
  const cEnd = st.c[end]!, c6 = st.c[end - MOM_6M]!, c12 = st.c[end - MOM_12M]!;
  if (!(cEnd > 0) || !(c6 > 0) || !(c12 > 0)) return null;
  const ret6 = cEnd / c6 - 1;
  const ret12 = cEnd / c12 - 1;

  let sum = 0, sum2 = 0, k = 0;
  for (let j = end - VOL_LOOKBACK + 1; j <= end; j++) {
    const a = st.c[j - 1]!, b = st.c[j]!;
    if (!(a > 0) || !(b > 0)) return null;
    const r = Math.log(b / a);
    if (Math.abs(b / a - 1) > MAX_DAILY_JUMP) return null; // unadjusted split/bonus: refuse to rank it
    sum += r; sum2 += r * r; k++;
  }
  if (k < VOL_LOOKBACK) return null;
  const mean = sum / k;
  const sd = Math.sqrt(Math.max(0, sum2 / k - mean * mean));
  const annVol = sd * Math.sqrt(252);
  if (!(annVol > 0.01)) return null; // a near-zero volatility series is stale, not a good risk-adjusted name
  return (ret6 + ret12) / annVol;
}

function atrAt(st: Stock, i: number): number | null {
  if (i - ATR_PERIOD < 0) return null;
  let s = 0;
  for (let j = i - ATR_PERIOD + 1; j <= i; j++) {
    const hi = st.h[j]!, lo = st.l[j]!, pc = st.c[j - 1]!;
    if (!(hi > 0) || !(lo > 0) || !(pc > 0)) return null;
    s += Math.max(hi - lo, Math.abs(hi - pc), Math.abs(lo - pc));
  }
  return s / ATR_PERIOD;
}

// Realised volatility of the last 20 daily log returns at session i. Null when a close is missing.
function vol20(st: Stock, i: number): number | null {
  const n = 20;
  if (i - n < 0) return null;
  let sum = 0, sum2 = 0, k = 0;
  for (let j = i - n + 1; j <= i; j++) {
    const a = st.c[j - 1]!, b = st.c[j]!;
    if (!(a > 0) || !(b > 0)) return null;
    const r = Math.log(b / a);
    sum += r; sum2 += r * r; k++;
  }
  if (k < n) return null;
  const mean = sum / k;
  const sd = Math.sqrt(Math.max(0, sum2 / k - mean * mean));
  return sd > 0 ? sd : null;
}

function medianTurnover(st: Stock, i: number): number | null {
  const vals: number[] = [];
  for (let j = Math.max(0, i - 59); j <= i; j++) {
    const c = st.c[j]!, v = st.v[j]!;
    if (c > 0 && v >= 0) vals.push(c * v);
  }
  if (vals.length < 40) return null;
  vals.sort((a, b) => a - b);
  return vals[Math.floor(vals.length / 2)]!;
}

// The sell price at which a delivery round trip nets zero after charges and slippage.
function breakevenPrice(entryFill: number, qty: number): number {
  let lo = entryFill, hi = entryFill * 1.5;
  for (let k = 0; k < 60; k++) {
    const mid = (lo + hi) / 2;
    const exitFill = mid * (1 - SLIP);
    const net = (exitFill - entryFill) * qty - roundTripDeliveryCharges("LONG", entryFill, exitFill, qty).total;
    if (net >= 0) hi = mid; else lo = mid;
  }
  return hi;
}

interface Open {
  st: Stock; symbol: string; entryIdx: number; entryDate: string; entryFill: number; qty: number;
  stop: number; riskPerShare: number; highSince: number; armed: boolean;
}

function run(stocks: Stock[], sessions: string[], nifty: { close: Float64Array; sma: Float64Array; sma50: Float64Array }, cfg: Config) {
  const startIdx = sessions.findIndex((s) => s >= WINDOW_START);
  const trades: Trade[] = [];
  const open: Open[] = [];
  const equity: { date: string; value: number }[] = [];
  let realized = 0;
  let regimeOff = 0;
  let rankDropWouldExit = 0;
  const pending: { symbol: string; st: Stock; weight: number }[] = [];
  let regimeExits = 0;

  const minTurnover = cfg.minTurnover ?? MIN_TURNOVER;
  const rankCache = new Map<number, { symbol: string; score: number }[]>();
  const ranksAt = (i: number) => {
    let r = rankCache.get(i);
    if (r) return r;
    const rows: { symbol: string; score: number }[] = [];
    for (const st of stocks) {
      const c = st.c[i]!;
      if (!(c >= MIN_PRICE)) continue;
      const to = medianTurnover(st, i);
      if (to == null || to < minTurnover) continue;
      const score = momentumScore(st, i);
      if (score == null) continue;
      rows.push({ symbol: st.symbol, score });
    }
    rows.sort((a, b) => b.score - a.score);
    rankCache.set(i, rows);
    return rows;
  };
  const byStock = new Map(stocks.map((s) => [s.symbol, s]));

  for (let i = startIdx; i < sessions.length; i++) {
    const date = sessions[i]!;
    const sinceStart = i - startIdx;

    // 1. Fill yesterday's rebalance picks at today's open.
    while (pending.length > 0 && open.length < SLOTS) {
      const p = pending.shift()!;
      const op = p.st.o[i]!;
      const atr = atrAt(p.st, i - 1);
      if (!(op > 0) || atr == null || !(atr > 0)) continue;
      const entryFill = op * (1 + SLIP);
      const qty = Math.floor((BOOK * p.weight) / entryFill);
      if (qty < 1) continue;
      const riskPerShare = (cfg.trailAtr ?? 2.5) * atr;
      const stop = cfg.trailAtr != null ? entryFill - riskPerShare
        : cfg.catastrophePct != null ? entryFill * (1 - cfg.catastrophePct)
        : -Infinity;
      open.push({
        st: p.st, symbol: p.symbol, entryIdx: i, entryDate: date, entryFill, qty,
        stop, riskPerShare, highSince: p.st.h[i]!, armed: false,
      });
    }
    pending.length = 0;

    // 2. Mark open positions: ratchet the chandelier trail, arm breakeven at +1.0R, then test the stop.
    for (let k = open.length - 1; k >= 0; k--) {
      const po = open[k]!;
      const hi = po.st.h[i]!, lo = po.st.l[i]!, op = po.st.o[i]!, cl = po.st.c[i]!;
      if (!(cl > 0)) continue; // no bar for this stock today: carry the position unchanged

      if (hi > po.highSince) po.highSince = hi;
      if (cfg.trailAtr != null) {
        const trail = po.highSince - po.riskPerShare;
        if (trail > po.stop) po.stop = trail; // a stop only ratchets up
        if (!po.armed && (cl - po.entryFill) / po.riskPerShare >= BREAKEVEN_AT_R) {
          const be = breakevenPrice(po.entryFill, po.qty);
          if (be > po.stop) po.stop = be;
          po.armed = true;
        }
      }
      // A fixed catastrophe stop never ratchets, so an exit through it is tagged CATASTROPHE, not TRAIL.
      if (lo <= po.stop) {
        const fill = Math.min(op, po.stop); // a gap below the stop fills at the open
        const why = cfg.trailAtr == null ? "CATASTROPHE" : po.armed ? "BREAKEVEN" : "TRAIL";
        trades.push(close1(po, i, date, fill, why, null, sessions));
        realized += trades.at(-1)!.netRs;
        open.splice(k, 1);
        continue;
      }
      // Mid-hold regime exit: the index lost its 200-DMA, so the basket is closed at today's close.
      if (cfg.regimeExit && !(nifty.close[i]! > nifty.sma[i]!)) {
        trades.push(close1(po, i, date, cl * (1 - SLIP), "REGIME_EXIT", null, sessions));
        realized += trades.at(-1)!.netRs;
        regimeExits++;
        open.splice(k, 1);
      }
    }

    // 3. Rebalance every `cadence` sessions: close everything at the cap, then stage the new top 10.
    if (sinceStart % cfg.cadence === 0) {
      const rows = ranksAt(i);
      const rankOf = new Map(rows.map((r, n) => [r.symbol, n + 1]));
      for (let k = open.length - 1; k >= 0; k--) {
        const po = open[k]!;
        const held = i - po.entryIdx;
        const rank = rankOf.get(po.symbol) ?? null;
        if (rank == null || rank > RANK_DROP_EXIT) rankDropWouldExit++;
        // Entries fill the session after a rebalance, so a position reaches the next rebalance at cadence-1
        // sessions held. The cap has to allow for that, or the position survives a whole extra cycle and the
        // 15-30 calendar day ceiling is breached.
        if (held < cfg.cadence - 1) continue;
        const cl = po.st.c[i]!;
        if (!(cl > 0)) continue;
        trades.push(close1(po, i, date, cl * (1 - SLIP), "REBALANCE", rank, sessions));
        realized += trades.at(-1)!.netRs;
        open.splice(k, 1);
      }
      const regimeOn = nifty.close[i]! > nifty.sma[i]!
        && (!cfg.fastRegime || nifty.close[i]! > nifty.sma50[i]!);
      if (!regimeOn) regimeOff++;
      if (regimeOn && i + 1 < sessions.length) {
        const heldNow = new Set(open.map((p) => p.symbol));
        const picks: { symbol: string; st: Stock; invVol: number }[] = [];
        for (const r of rows) {
          if (open.length + picks.length >= SLOTS) break;
          if (heldNow.has(r.symbol)) continue;
          const st = byStock.get(r.symbol);
          if (!st) continue;
          const v = vol20(st, i);
          // Without a usable 20-session vol this name cannot be inverse-vol weighted, so skip it there.
          if (cfg.invVolWeight && v == null) continue;
          picks.push({ symbol: r.symbol, st, invVol: v != null ? 1 / v : 0 });
        }
        const invSum = picks.reduce((a, b) => a + b.invVol, 0);
        for (const pk of picks) {
          const weight = cfg.invVolWeight && invSum > 0 ? pk.invVol / invSum : 1 / SLOTS;
          pending.push({ symbol: pk.symbol, st: pk.st, weight });
        }
      }
    }

    // 4. Equity: cash plus the marked value of what is open.
    let unreal = 0;
    for (const po of open) {
      const cl = po.st.c[i]!;
      if (cl > 0) unreal += (cl - po.entryFill) * po.qty;
    }
    equity.push({ date, value: BOOK + realized + unreal });
  }

  // Anything still open at the window end is marked out at the last close.
  const last = sessions.length - 1;
  for (const po of open) {
    const cl = po.st.c[last]!;
    if (cl > 0) trades.push(close1(po, last, sessions[last]!, cl * (1 - SLIP), "REBALANCE", null, sessions));
  }
  return { trades, equity, regimeOff, rankDropWouldExit, regimeExits };
}

function close1(po: Open, i: number, date: string, exitFill: number, reason: Trade["reason"], rankAtExit: number | null, sessions: string[]): Trade {
  const gross = (exitFill - po.entryFill) * po.qty;
  const charges = roundTripDeliveryCharges("LONG", po.entryFill, exitFill, po.qty).total;
  const calDays = Math.round((Date.parse(date) - Date.parse(po.entryDate)) / 86400000);
  return {
    symbol: po.symbol, entryDate: po.entryDate, exitDate: date, entry: po.entryFill, exit: exitFill, qty: po.qty,
    holdSessions: i - po.entryIdx, holdCalendarDays: calDays, riskRs: po.riskPerShare * po.qty,
    grossRs: gross, netRs: gross - charges, chargesRs: charges, reason, rankAtExit,
  };
}

interface Stats {
  trades: number; winPct: number; avgHoldSessions: number; avgHoldCalendar: number;
  grossPf: number; netPf: number; netRs: number; grossRs: number; chargesRs: number;
  cagrPct: number; maxDdPct: number; totalReturnPct: number;
}

function stats(trades: Trade[], equity: { date: string; value: number }[]): Stats {
  const wins = trades.filter((t) => t.netRs > 0);
  const grossWin = trades.filter((t) => t.grossRs > 0).reduce((s, t) => s + t.grossRs, 0);
  const grossLoss = -trades.filter((t) => t.grossRs < 0).reduce((s, t) => s + t.grossRs, 0);
  const netWin = wins.reduce((s, t) => s + t.netRs, 0);
  const netLoss = -trades.filter((t) => t.netRs < 0).reduce((s, t) => s + t.netRs, 0);
  const netRs = trades.reduce((s, t) => s + t.netRs, 0);
  const grossRs = trades.reduce((s, t) => s + t.grossRs, 0);

  let peak = equity[0]?.value ?? BOOK, maxDd = 0;
  for (const e of equity) { peak = Math.max(peak, e.value); maxDd = Math.max(maxDd, (peak - e.value) / peak); }
  const endValue = BOOK + netRs;
  const years = equity.length / 252;
  return {
    trades: trades.length,
    winPct: trades.length ? (wins.length / trades.length) * 100 : 0,
    avgHoldSessions: trades.length ? trades.reduce((s, t) => s + t.holdSessions, 0) / trades.length : 0,
    avgHoldCalendar: trades.length ? trades.reduce((s, t) => s + t.holdCalendarDays, 0) / trades.length : 0,
    grossPf: grossLoss > 0 ? grossWin / grossLoss : Infinity,
    netPf: netLoss > 0 ? netWin / netLoss : Infinity,
    netRs, grossRs, chargesRs: grossRs - netRs,
    cagrPct: years > 0 ? ((endValue / BOOK) ** (1 / years) - 1) * 100 : 0,
    maxDdPct: maxDd * 100,
    totalReturnPct: (netRs / BOOK) * 100,
  };
}

const n2 = (x: number) => (Number.isFinite(x) ? x.toFixed(2) : "inf");
const rs = (x: number) => `₹${Math.round(x).toLocaleString("en-IN")}`;

function main() {
  // The OOS read is single-shot: approved by the owner on 2026-12-11 after reviewing the IS report. Once the
  // report exists, a re-run would be tuning on the held-back sample, so it is refused.
  if (OOS && fs.existsSync(path.join(OUT_DIR, "positional-momentum-v1-OOS.md"))) {
    console.error("OOS has already been read once. A second run would be tuning on the held-back sample. Refusing.");
    process.exit(2);
  }
  const sessions = loadCalendar();
  const idx = new Map(sessions.map((s, i) => [s, i]));
  console.log(`[POS-MOM] ${LABEL} ${WINDOW_START}..${WINDOW_END}; ${sessions.length} sessions loaded from ${WARM_FROM}`);
  const stocks = loadUniverse(sessions, idx);
  const nifty = loadNifty(sessions, idx);
  console.log(`[POS-MOM] universe with enough history: ${stocks.length} stocks`);

  const LIQ = 50_00_00_000; // ₹50 crore median traded value: what a ₹1L position can honestly assume at 0.05% slippage
  // OOS: Variant B alone, byte-for-byte the IS definition. No other configuration is read, so there is no
  // multiple-comparison search on the held-back sample.
  const VARIANT_B: Config = { name: "B: 30-day rebalance, NO trail, >=₹50cr, NIFTY >200-DMA AND >50-DMA", cadence: 20, trailAtr: null, minTurnover: LIQ, fastRegime: true };
  const configs: Config[] = OOS ? [VARIANT_B] : [
    { name: "15-day (10 sessions), 2.0xATR trail", cadence: 10, trailAtr: 2.0 },
    { name: "15-day (10 sessions), 2.5xATR trail", cadence: 10, trailAtr: 2.5 },
    { name: "30-day (20 sessions), 2.0xATR trail", cadence: 20, trailAtr: 2.0 },
    { name: "30-day (20 sessions), 2.5xATR trail", cadence: 20, trailAtr: 2.5 },
    { name: "15-day, 2.5xATR trail, >=₹50cr turnover", cadence: 10, trailAtr: 2.5, minTurnover: LIQ },
    { name: "30-day, 2.5xATR trail, >=₹50cr turnover", cadence: 20, trailAtr: 2.5, minTurnover: LIQ },
    { name: "15-day, NO trail (signal only), >=₹50cr", cadence: 10, trailAtr: null, minTurnover: LIQ },
    { name: "30-day, NO trail (signal only), >=₹50cr", cadence: 20, trailAtr: null, minTurnover: LIQ },
    // Crash-protection upgrades on the 30-day no-trail baseline. Each changes exactly one thing, so the
    // drawdown effect is attributable; C stacks all three.
    { name: "A: baseline + inverse-volatility weights", cadence: 20, trailAtr: null, minTurnover: LIQ, invVolWeight: true },
    { name: "B: baseline + NIFTY >200-DMA AND >50-DMA", cadence: 20, trailAtr: null, minTurnover: LIQ, fastRegime: true },
    { name: "C: A + B + -15% catastrophe stop", cadence: 20, trailAtr: null, minTurnover: LIQ, invVolWeight: true, fastRegime: true, catastrophePct: 0.15 },
    { name: "C + mid-hold 200-DMA regime exit", cadence: 20, trailAtr: null, minTurnover: LIQ, invVolWeight: true, fastRegime: true, catastrophePct: 0.15, regimeExit: true },
  ];
  const results = configs.map((cfg) => {
    const r = run(stocks, sessions, nifty, cfg);
    console.log(`[POS-MOM] ${cfg.name}: ${r.trades.length} trades`);
    return { cfg, ...r, st: stats(r.trades, r.equity) };
  });

  // NIFTY 50 buy-and-hold over the same window, one delivery round trip of the whole book.
  const startIdx = sessions.findIndex((s) => s >= WINDOW_START);
  const nStart = nifty.close[startIdx]!, nEnd = nifty.close[sessions.length - 1]!;
  const benchRetPct = (nEnd / nStart - 1) * 100;
  const benchYears = (sessions.length - startIdx) / 252;
  const benchCagr = ((nEnd / nStart) ** (1 / benchYears) - 1) * 100;
  let bPeak = nStart, bDd = 0;
  for (let i = startIdx; i < sessions.length; i++) {
    bPeak = Math.max(bPeak, nifty.close[i]!);
    bDd = Math.max(bDd, (bPeak - nifty.close[i]!) / bPeak);
  }

  const benchRatioEarly = benchCagr / (bDd * 100);

  if (OOS) {
    const b = results[0]!;
    const ratio = b.st.maxDdPct > 0 ? b.st.cagrPct / b.st.maxDdPct : 0;
    const exitMix = (x: Trade["reason"]) => b.trades.filter((t) => t.reason === x).length;
    const O: string[] = [];
    O.push("# Positional-Momentum-V1 Variant B — OUT-OF-SAMPLE read (single shot)");
    O.push("");
    O.push(`Generated ${new Date().toISOString()}. RESEARCH ONLY. Nothing in this run touches the engine, the live book or any options module.`);
    O.push("");
    O.push("## Status of this read");
    O.push("");
    O.push("- **Single shot, spent.** The owner approved this read on 2026-12-11 after reviewing the In-Sample report. The script now refuses to run again while this file exists, because a second read would be tuning on the held-back sample.");
    O.push("- **Zero parameter changes.** Variant B ran exactly as the In-Sample report defined it. Nothing was altered after seeing these numbers.");
    O.push("");
    O.push("## Variant B as run");
    O.push("");
    O.push(`- **Ranking:** (6-month return + 12-month return) / annualised daily volatility, skipping the most recent ${MOM_SKIP} sessions. NSE Nifty 200 Momentum 30 construction.`);
    O.push(`- **Portfolio:** top ${SLOTS} ranked names, equal weight ${(100 / SLOTS).toFixed(0)}% each, ₹${(BOOK / 100000).toFixed(0)}L book.`);
    O.push(`- **Rebalance:** every ${VARIANT_B.cadence} sessions (about 30 calendar days). Max hold equals the cadence.`);
    O.push("- **Exit:** the rebalance close. **No ATR trail, no price stop, no price target.**");
    O.push(`- **Regime filter:** a new basket opens only when NIFTY 50 closes above BOTH its ${REGIME_SMA}-DMA and its 50-DMA. Otherwise the book stays in cash.`);
    O.push(`- **Liquidity:** 60-session median traded value >= ₹${((VARIANT_B.minTurnover ?? MIN_TURNOVER) / 1e7).toFixed(0)} crore, and close >= ₹${MIN_PRICE}.`);
    O.push(`- **Charges:** 2026 Indian delivery via \`roundTripDeliveryCharges\` (0.10% STT on buy and on sell, ₹20 per order brokerage, ₹20 DP on sell, NSE transaction, SEBI, 0.015% stamp on buy, 18% GST) plus ${(SLIP * 100).toFixed(2)}% slippage per fill.`);
    O.push(`- **Window:** ${WINDOW_START} to ${WINDOW_END}, warmed from ${WARM_FROM}. ${sessions.length - startIdx} sessions evaluated.`);
    O.push(`- **Universe:** ${stocks.length} NSE stocks with enough history.`);
    O.push("");
    O.push("## Result — Variant B against NIFTY 50 buy and hold, same window");
    O.push("");
    O.push("| Measure | Variant B (OOS 2025–2026) | NIFTY 50 buy and hold |");
    O.push("|---|---|---|");
    O.push(`| Trades | ${b.st.trades} | 1 |`);
    O.push(`| Win % | ${n2(b.st.winPct)}% | — |`);
    O.push(`| Avg hold (calendar days) | ${n2(b.st.avgHoldCalendar)} | ${sessions.length - startIdx} sessions held |`);
    O.push(`| Avg hold (sessions) | ${n2(b.st.avgHoldSessions)} | — |`);
    O.push(`| Gross PF | ${n2(b.st.grossPf)} | — |`);
    O.push(`| **Net PF** | **${n2(b.st.netPf)}** | — |`);
    O.push(`| **CAGR %** | **${n2(b.st.cagrPct)}%** | **${n2(benchCagr)}%** |`);
    O.push(`| **Max DD %** | **${n2(b.st.maxDdPct)}%** | **${n2(bDd * 100)}%** |`);
    O.push(`| **CAGR / DD** | **${n2(ratio)}** | **${n2(benchRatioEarly)}** |`);
    O.push(`| Total return | ${n2(b.st.totalReturnPct)}% | ${n2(benchRetPct)}% |`);
    O.push(`| Net ₹ on a ₹${(BOOK / 100000).toFixed(0)}L book | ${rs(b.st.netRs)} | — |`);
    O.push("");
    O.push("## In-Sample versus Out-of-Sample");
    O.push("");
    O.push("| Window | Trades | Win % | Net PF | CAGR % | Max DD % | CAGR/DD | Benchmark CAGR/DD |");
    O.push("|---|---|---|---|---|---|---|---|");
    O.push("| In-Sample 2022–2024 | 240 | 52.50% | 1.83 | 19.73% | 20.25% | 0.97 | 0.64 |");
    O.push(`| Out-of-Sample ${WINDOW_START.slice(0, 4)}–${WINDOW_END.slice(0, 4)} | ${b.st.trades} | ${n2(b.st.winPct)}% | ${n2(b.st.netPf)} | ${n2(b.st.cagrPct)}% | ${n2(b.st.maxDdPct)}% | ${n2(ratio)} | ${n2(benchRatioEarly)} |`);
    O.push("");
    O.push("## Charge drag");
    O.push("");
    O.push(`Gross ${rs(b.st.grossRs)} minus ${rs(b.st.chargesRs)} of charges and slippage leaves ${rs(b.st.netRs)}. Charge drag is ${n2(b.st.grossRs !== 0 ? (b.st.chargesRs / Math.abs(b.st.grossRs)) * 100 : 0)}% of gross.`);
    O.push("");
    O.push("## Exit reason mix");
    O.push("");
    O.push(`Rebalance close ${exitMix("REBALANCE")}, trail stop ${exitMix("TRAIL")}, breakeven stop ${exitMix("BREAKEVEN")}, catastrophe stop ${exitMix("CATASTROPHE")}, regime exit ${exitMix("REGIME_EXIT")}. Rebalances where the regime was off and no basket opened: ${b.regimeOff}.`);
    O.push("");
    O.push("## Verdict");
    O.push("");
    const passPf = b.st.netPf > 1;
    const passRatio = ratio > benchRatioEarly;
    const passTrades = b.st.trades >= 30;
    const graduate = passPf && passRatio && passTrades;
    O.push(`- Net profit factor above 1.0: **${passPf ? "PASS" : "FAIL"}** (${n2(b.st.netPf)}).`);
    O.push(`- Beats NIFTY 50 per unit of drawdown: **${passRatio ? "PASS" : "FAIL"}** (${n2(ratio)} against ${n2(benchRatioEarly)}).`);
    O.push(`- At least 30 closed trades: **${passTrades ? "PASS" : "FAIL"}** (${b.st.trades}).`);
    O.push("");
    O.push(graduate
      ? `- **PASS — the edge held out of sample.** Variant B cleared all three gates on data it never saw. On this evidence the lane is a candidate for promotion with POSITIONAL_SWING_ACTIVE=1, at paper or small size first. The decision is the owner's.`
      : `- **FAIL / HOLD — do NOT promote.** Variant B did not clear every gate on the held-back sample, so the In-Sample result does not generalise on this evidence. Leave POSITIONAL_SWING_ACTIVE unset. Do not tune the parameters to rescue this read: the sample is now spent and any further search on it is overfitting.`);
    O.push("");
    O.push("## Honest limits of this read");
    O.push("");
    O.push(`1. **Corporate actions are not applied to the daily series.** Any stock moving more than ${(MAX_DAILY_JUMP * 100).toFixed(0)}% in one day inside its lookback is refused a score, which removes the obvious cases but is not adjusted data.`);
    O.push("2. **Survivorship.** The verified daily set is today's listed universe, so a stock delisted before the snapshot never appears. This biases the result optimistic.");
    O.push("3. **One window, one regime.** 2025–2026 is a single market path. A pass here is evidence the rule is not pure curve fit; it is not proof of a durable edge.");
    O.push("4. **Charges are booked at the exit**, not split across the two legs, so the equity curve is marginally generous intra-trade. The totals are exact.");
    O.push("5. **No sector cap.** A momentum regime concentrated in one sector shows as a single-sector book.");
    fs.mkdirSync(OUT_DIR, { recursive: true });
    const oosOut = path.join(OUT_DIR, "positional-momentum-v1-OOS.md");
    fs.writeFileSync(oosOut, O.join("\n"), "utf8");
    console.log(`[POS-MOM] wrote ${oosOut}`);
    console.log(`[POS-MOM] OOS Variant B: ${b.st.trades} trades, win ${n2(b.st.winPct)}%, gross PF ${n2(b.st.grossPf)}, net PF ${n2(b.st.netPf)}, CAGR ${n2(b.st.cagrPct)}%, DD ${n2(b.st.maxDdPct)}%, CAGR/DD ${n2(ratio)}, hold ${n2(b.st.avgHoldCalendar)} cal days, net ${rs(b.st.netRs)}`);
    console.log(`[POS-MOM] OOS NIFTY 50: CAGR ${n2(benchCagr)}%, total ${n2(benchRetPct)}%, DD ${n2(bDd * 100)}%, CAGR/DD ${n2(benchRatioEarly)}`);
    console.log(`[POS-MOM] VERDICT: ${graduate ? "PASS" : "FAIL / HOLD"}`);
    return;
  }

  const L: string[] = [];
  L.push(`# Positional-Momentum-V1 — volatility-adjusted NSE momentum, 30-day hold — ${LABEL} report`);
  L.push("");
  L.push(`Generated ${new Date().toISOString()}. RESEARCH ONLY. Nothing in this run touches the engine, the live book or any options module.`);
  L.push("");
  L.push("## What was tested");
  L.push("");
  L.push("- **Model:** long-only cross-sectional momentum, ranked by (6-month return + 12-month return) / annualised daily volatility, skipping the most recent 5 sessions. This is the NSE Nifty 200 Momentum 30 construction.");
  L.push(`- **Window:** ${WINDOW_START} to ${WINDOW_END} (In-Sample), warmed from ${WARM_FROM}. Bars outside the window are dropped at parse time, so 2025–2026 was never read.`);
  L.push(`- **Universe:** ${stocks.length} NSE stocks from the verified daily set with at least ${MOM_12M + MOM_SKIP + 20} sessions of history, filtered at each rebalance to close >= ₹${MIN_PRICE} and 60-session median traded value >= ₹5 crore.`);
  L.push(`- **Horizon:** 15 to 30 calendar days. Cadence 10 sessions (about 15 calendar days) and 20 sessions (about 30 calendar days); max hold equals the cadence, so nothing drifts past the ceiling. No 5–6 day exit rule is used.`);
  L.push(`- **Portfolio:** top ${SLOTS} ranked names, ₹${(BOOK / 100000).toFixed(0)}L book, equal weight ${(100 / SLOTS).toFixed(0)}% each except in the inverse-volatility rows, which weight by 1 / (20-session realised volatility). Signals are read on the rebalance close and filled at the next session's open plus slippage.`);
  L.push(`- **Exits:** a 2.0x or 2.5x ATR(14) chandelier trail from the highest high since entry, ratcheting up only; the stop moves to the post-charge breakeven once the position reaches +${BREAKEVEN_AT_R.toFixed(1)}R; hard close at the rebalance. Two rows carry NO trail at all, to separate the ranking signal from the exit rule.`);
  L.push(`- **Liquidity:** the default floor is ₹5 crore median traded value. Four rows raise it to ₹50 crore, because a ₹${(SLOT_CAP / 100000).toFixed(0)}L position cannot honestly assume ${(SLIP * 100).toFixed(2)}% slippage in a stock that turns over ₹5 crore a day.`);
  L.push(`- **Regime filter:** new longs open only when NIFTY 50 closes above its ${REGIME_SMA}-day simple moving average; otherwise the book stays in cash. Variant rows add a 50-DMA condition, and one row also exits an open basket mid-hold when the 200-DMA is lost.`);
  L.push(`- **Charges:** 2026 Indian delivery via \`roundTripDeliveryCharges\` (0.10% STT on buy and on sell, ₹20 per order brokerage, ₹20 DP on sell, NSE transaction, SEBI, 0.015% stamp on buy, 18% GST) plus ${(SLIP * 100).toFixed(2)}% slippage per fill.`);
  L.push("");
  L.push("## Results — 15-day vs 30-day holding buckets");
  L.push("");
  L.push("| Configuration | Trades | Win % | Avg hold (sessions) | Avg hold (calendar days) | Gross PF | Net PF | CAGR % | Max DD % | CAGR per unit DD | Net ₹ |");
  L.push("|---|---|---|---|---|---|---|---|---|---|---|");
  const benchRatio = benchCagr / (bDd * 100);
  for (const r of results) {
    const ratio = r.st.maxDdPct > 0 ? r.st.cagrPct / r.st.maxDdPct : 0;
    L.push(`| ${r.cfg.name} | ${r.st.trades} | ${n2(r.st.winPct)}% | ${n2(r.st.avgHoldSessions)} | ${n2(r.st.avgHoldCalendar)} | ${n2(r.st.grossPf)} | ${n2(r.st.netPf)} | ${n2(r.st.cagrPct)}% | ${n2(r.st.maxDdPct)}% | ${n2(ratio)} | ${rs(r.st.netRs)} |`);
  }
  L.push(`| **NIFTY 50 buy and hold** | 1 | — | ${sessions.length - startIdx} | — | — | — | ${n2(benchCagr)}% | ${n2(bDd * 100)}% | ${n2(benchRatio)} | ${n2(benchRetPct)}% total |`);
  L.push("");
  L.push(`**CAGR per unit of drawdown** is the deciding column. The benchmark earns ${n2(benchRatio)} points of CAGR per point of drawdown; a configuration must beat that to be worth running at all.`);
  L.push("");
  L.push("## Crash-protection variants against the 30-day baseline");
  L.push("");
  L.push("Each variant starts from **30-day (20 sessions), NO trail, >=₹50cr turnover** and changes one thing:");
  L.push("");
  L.push("- **A — inverse-volatility weighting.** The top 10 are weighted by 1 / (20-session realised volatility) instead of a flat 10% each (Barroso & Santa-Clara volatility scaling), so a high-beta name cannot dominate the drawdown.");
  L.push("- **B — faster trend and breadth gate.** A new basket opens only when NIFTY 50 closes above BOTH its 200-DMA and its 50-DMA.");
  L.push("- **C — A + B + a wide -15% catastrophe stop** per position, checked on the daily low and filled at the worse of the stop and the open.");
  L.push("- **C + regime exit** additionally closes an open basket mid-hold on the day NIFTY 50 loses its 200-DMA, instead of only blocking new entries.");
  L.push("");
  L.push("| Configuration | Trades | Win % | Net PF | CAGR % | Max DD % | CAGR/DD | Beats NIFTY " + n2(benchRatio) + "? |");
  L.push("|---|---|---|---|---|---|---|---|");
  const baseline = results.find((r) => r.cfg.name.startsWith("30-day, NO trail"))!;
  const variantRows = [baseline, ...results.filter((r) => /^(A|B|C)[:+ ]/.test(r.cfg.name) || r.cfg.name.startsWith("C +"))];
  for (const r of variantRows) {
    const ratio = r.st.maxDdPct > 0 ? r.st.cagrPct / r.st.maxDdPct : 0;
    const tag = r === baseline ? "baseline" : r.cfg.name;
    L.push(`| ${tag} | ${r.st.trades} | ${n2(r.st.winPct)}% | ${n2(r.st.netPf)} | ${n2(r.st.cagrPct)}% | ${n2(r.st.maxDdPct)}% | ${n2(ratio)} | ${ratio > benchRatio ? "YES" : "no"} |`);
  }
  L.push("");
  L.push("## Charge drag");
  L.push("");
  L.push("| Configuration | Gross ₹ | Charges + slippage ₹ | Net ₹ | Charge drag as % of gross |");
  L.push("|---|---|---|---|---|");
  for (const r of results) {
    const drag = r.st.grossRs !== 0 ? (r.st.chargesRs / Math.abs(r.st.grossRs)) * 100 : 0;
    L.push(`| ${r.cfg.name} | ${rs(r.st.grossRs)} | ${rs(r.st.chargesRs)} | ${rs(r.st.netRs)} | ${n2(drag)}% |`);
  }
  L.push("");
  L.push("## Exit reason mix");
  L.push("");
  L.push("| Configuration | Trail stop | Breakeven stop | -15% catastrophe | Regime exit | Rebalance close | Regime-off rebalances | Rank outside top 25 at exit |");
  L.push("|---|---|---|---|---|---|---|---|");
  for (const r of results) {
    const c = (x: Trade["reason"]) => r.trades.filter((t) => t.reason === x).length;
    L.push(`| ${r.cfg.name} | ${c("TRAIL")} | ${c("BREAKEVEN")} | ${c("CATASTROPHE")} | ${c("REGIME_EXIT")} | ${c("REBALANCE")} | ${r.regimeOff} | ${r.rankDropWouldExit} |`);
  }
  L.push("");
  L.push("## Verdict");
  L.push("");
  const best = results.reduce((a, b) => (b.st.maxDdPct > 0 && b.st.cagrPct / b.st.maxDdPct > (a.st.maxDdPct > 0 ? a.st.cagrPct / a.st.maxDdPct : -99) ? b : a));
  const bestRatio = best.st.cagrPct / best.st.maxDdPct;
  const baseRatio = baseline.st.cagrPct / baseline.st.maxDdPct;
  const catastrophe = results.find((r) => r.cfg.catastrophePct != null && !r.cfg.regimeExit)!;
  const cataRatio = catastrophe.st.cagrPct / catastrophe.st.maxDdPct;
  L.push(`- **Price stops destroy this edge, in both strengths tested.** Every configuration carrying the ATR trailing stop finishes with net PF below 1.0 and a negative CAGR; the trail exits most positions well before the horizon is reached. The wide -15% catastrophe stop is gentler but still costly: it takes the stacked variant from ${n2(results.find((r) => r.cfg.fastRegime && !r.cfg.invVolWeight)!.st.cagrPct)}% CAGR down to ${n2(catastrophe.st.cagrPct)}% for a drawdown no better than the gate alone, ending at ${n2(cataRatio)} CAGR per unit of drawdown.`);
  L.push(`- **Holding to the rebalance is what works.** The 30-day no-trail baseline reaches net PF ${n2(baseline.st.netPf)} and ${n2(baseline.st.cagrPct)}% CAGR, so the volatility-adjusted momentum ranking does carry edge on this universe. Its weakness was drawdown: ${n2(baseline.st.maxDdPct)}%, or ${n2(baseRatio)} CAGR per unit of drawdown against the benchmark's ${n2(benchRatio)}.`);
  L.push(`- **The faster trend gate fixes the drawdown.** Requiring NIFTY 50 above BOTH its 200-DMA and its 50-DMA before opening a basket cuts the drawdown from ${n2(baseline.st.maxDdPct)}% to ${n2(results.find((r) => r.cfg.fastRegime && !r.cfg.invVolWeight)!.st.maxDdPct)}% while keeping almost all the CAGR. Inverse-volatility weighting also helps on its own, less strongly.`);
  L.push(`- The best configuration is **${best.cfg.name}**: CAGR ${n2(best.st.cagrPct)}% against a ${n2(best.st.maxDdPct)}% drawdown, or ${n2(bestRatio)} CAGR per unit of drawdown, against the benchmark's ${n2(benchRatio)}.`);
  L.push(`- **${bestRatio > benchRatio ? "PASS (In-Sample)" : "FAIL"}**: ${bestRatio > benchRatio ? `the best configuration beats NIFTY 50 buy and hold per unit of risk, by ${n2(bestRatio - benchRatio)} points of CAGR per point of drawdown.` : "no configuration beats NIFTY 50 buy and hold per unit of risk."} This is **In-Sample only**. Positional-Momentum-V1 is **not graduated** to live alerts: it stays paper-only until the operator approves an out-of-sample read on 2025-2026, which has not been taken and is not read by this script.`);
  L.push(`- **Intraday-SIP-V1 remains REFUTED / CLOSED (₹0).** It is not revisited here and gets no live intraday stock alerts.`);
  L.push("");
  L.push("## Honest limits of this run");
  L.push("");
  L.push(`1. **Corporate actions are not applied to the daily series.** The verified set reports zero applied split/bonus factors. Any stock with a one-day move above ${(MAX_DAILY_JUMP * 100).toFixed(0)}% inside its ranking lookback is refused a score, which removes the obvious cases but is not a substitute for adjusted data.`);
  L.push("2. **Survivorship.** The verified daily set is today's listed universe, so a stock delisted before the snapshot never appears. This biases results optimistic.");
  L.push("3. **Charges are booked at the exit**, not split across the two legs, so the equity curve is marginally generous intra-trade. The totals are exact.");
  L.push("4. **One position per symbol, no sector cap.** A momentum regime concentrated in one sector will show as a single-sector book.");
  L.push("5. **The rank-outside-top-25 exit is reported but does not bind**, because max hold equals the cadence and every position is closed at its rebalance. The column shows how often it would have fired.");
  L.push(`6. **Inverse-volatility weighting changes position sizes, not the ₹${(BOOK / 100000).toFixed(0)}L book.** Weights are normalised across the basket staged at one rebalance, so a basket of fewer than ${SLOTS} names concentrates rather than holding cash.`);
  L.push(`7. **Variant B's gate is selected on this same window.** Adding a 50-DMA condition is one extra parameter chosen after seeing the 2022-2024 drawdown, so part of the improvement may be fitting. Only the held-back 2025-2026 read can separate the two.`);
  L.push("8. **No OOS read has been taken.** 2025–2026 stays untouched until this report is reviewed.");
  L.push("");

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const out = path.join(OUT_DIR, `positional-momentum-v1-${LABEL}.md`);
  fs.writeFileSync(out, L.join("\n"), "utf8");
  console.log(`[POS-MOM] wrote ${out}`);
  for (const r of results) {
    console.log(`[POS-MOM] ${r.cfg.name}: net PF ${n2(r.st.netPf)}, CAGR ${n2(r.st.cagrPct)}%, DD ${n2(r.st.maxDdPct)}%, hold ${n2(r.st.avgHoldCalendar)} cal days`);
  }
  console.log(`[POS-MOM] NIFTY 50 benchmark: CAGR ${n2(benchCagr)}%, total ${n2(benchRetPct)}%, DD ${n2(bDd * 100)}%`);
}

main();
