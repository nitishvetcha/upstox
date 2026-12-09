// Intraday Stocks v2 study. RESEARCH ONLY. Reads .data/history (1m), writes .test-data/strategy-sprint/intraday-v2/.
// Changes nothing in src/. Uses the lab's exported position and cost helpers. The scan is a copy of scanStockBar with the
// entry window as a parameter, because the production function hard-codes STOCK_WINDOWS. Parity: the BASE run must
// reproduce replayStockIntraday's trade count and net P&L on the same data (checked before any variant is read).
//
// Variants (each is run on IS 2022–2024; only V2 is then read once on OOS 2025–2026, plus BASE as the reference):
//   BASE     lab rules, window 09:30–10:45, all universe names (should equal replayStockIntraday)
//   W10      entry window 10:00–11:15 only
//   RVOL     W10 + "stocks in play": top 20 by opening RVOL >= 2.0 at 10:00
//   V2       W10 + stocks in play: opening RVOL >= 2.0 AND in the top 2 sectors by relative strength vs NIFTY, top 20 by RVOL
// Breakeven: the lab already moves the stop to entry at +1.0R (STOCK_BREAKEVEN_R). Every variant has it. It is not a change.
//
// Sector map: .research-data/nse-industry-map.json (NSE Nifty 500 industry list, from fetch-nse-bhavcopy.ts).
// Stocks with no industry in that list are not eligible for the sector test.
//
// Run from web/: node --import tsx scripts/research/intraday-stocks-v2.ts [--oos]
import * as fs from "node:fs";
import * as path from "node:path";
import { resampleSessions, istMinute, istDate } from "../../src/lib/lab/bars.ts";
import { LAB_STOCK_UNIVERSE } from "../../src/lib/lab/stockUniverse.ts";
import {
  STOCK_MAX_OPEN, STOCK_MIN_SCORE, STOCK_T1_R, STOCK_SQUARE_OFF_MIN, NO_PRIOR, type StockBar, type StockPosition, type StockSetup,
  type StockPrior, type StockReplayTrade, sessionVwap, emaLast, rsiLast, atrLast, closes15mOf, closed15mCloses, sizeStock,
  stepStockPosition, stockCharges, minute5End,
} from "../../src/lib/lab/stocks.ts";
import { gradeOf } from "../../src/lib/lab/scoring.ts";
import type { Candle } from "../../src/lib/types.ts";

const ROOT = process.cwd();
const HISTORY = path.join(ROOT, ".data", "history");
const RES = path.join(ROOT, ".research-data");
const OUT = path.join(ROOT, ".test-data", "strategy-sprint", "intraday-v2");
const MODE: "IS" | "OOS" = process.argv.includes("--oos") ? "OOS" : "IS";
const IS = { from: "2022-01-01", to: "2024-12-31" };
const OOS = { from: "2025-01-01", to: "2026-12-31" };
const PERIOD = MODE === "OOS" ? OOS : IS;

// Scan constants copied from stocks.ts (not exported there). Keep in step with that file.
const LEVEL_BARS = 6, RVOL_MIN = 2.2, BODY_MIN = 0.7, RSI_LONG: readonly [number, number] = [58, 74], RSI_SHORT: readonly [number, number] = [26, 42];
const RVOL_BASELINE = 20, MIN_BARS = 5;
const IN_PLAY_RVOL = 2.0, IN_PLAY_N = 20, TOP_SECTORS = 2, OPEN_WINDOW_END = 10 * 60; // opening window: bars starting 09:15..09:55

const ramp = (v: number, lo: number, hi: number) => Math.max(0, Math.min(1, (v - lo) / (hi - lo)));
const round2 = (n: number) => Math.round(n * 100) / 100;

// ── Loading ──────────────────────────────────────────────────────────────────
function loadMinuteBars(files: string[]): Candle[] {
  const byTime = new Map<number, Candle>();
  for (const file of files) {
    const rows = JSON.parse(fs.readFileSync(path.join(HISTORY, file), "utf8")) as Candle[];
    for (const c of rows) {
      const t = Date.parse(c.timestamp);
      if (Number.isFinite(t) && Number.isFinite(c.open) && Number.isFinite(c.high) && Number.isFinite(c.low) && Number.isFinite(c.close)) byTime.set(t, c);
    }
  }
  return [...byTime.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => c);
}

type Session = Map<string, Candle[]>; // symbol -> that day's 5m bars
function loadSessions(): { days: string[]; byDay: Map<string, Session>; nifty: Map<string, Candle[]> } {
  const files = fs.readdirSync(HISTORY).sort();
  const byInstrument = new Map<string, string[]>();
  for (const f of files) {
    const m = /^(NSE_EQ_[^_]+)_1m_/.exec(f);
    if (m) byInstrument.set(m[1]!, [...(byInstrument.get(m[1]!) ?? []), f]);
  }
  const symbolByKey = new Map(LAB_STOCK_UNIVERSE.map((u) => [u.instrumentKey, u.symbol]));
  const byDay = new Map<string, Session>();
  for (const [key, fl] of byInstrument) {
    const symbol = symbolByKey.get(`NSE_EQ|${key.replace("NSE_EQ_", "")}`);
    if (!symbol) continue;
    for (const sess of resampleSessions(loadMinuteBars(fl), 5)) {
      if (!sess.length) continue;
      const day = istDate(sess[0]!.timestamp);
      if (day < IS.from || day > OOS.to) continue; // only the periods we use
      const s = byDay.get(day) ?? new Map<string, Candle[]>();
      s.set(symbol, sess);
      byDay.set(day, s);
    }
  }
  // NIFTY 5m for the relative-strength test
  const niftyFiles = files.filter((f) => /^NSE_INDEX_Nifty_50_1m_/.test(f));
  const nifty = new Map<string, Candle[]>();
  for (const sess of resampleSessions(loadMinuteBars(niftyFiles), 5)) {
    if (!sess.length) continue;
    const day = istDate(sess[0]!.timestamp);
    nifty.set(day, sess);
  }
  return { days: [...byDay.keys()].sort(), byDay, nifty };
}

// ── Scan (copy of scanStockBar with the window as a parameter) ────────────────
function scanInWindow(bars: Candle[], i: number, prior: StockPrior, window: [number, number]): StockSetup | null {
  const bar = bars[i];
  if (!bar || i < MIN_BARS - 1) return null;
  const minute = istMinute(bar.timestamp);
  if (!(minute >= window[0] && minute < window[1])) return null;
  if (bar.volume === null) return null;
  const range = bar.high - bar.low;
  if (!(range > 0)) return null;

  const history = bars.slice(0, i + 1);
  const closes = [...prior.m5, ...history.map((b) => b.close)];
  const baseline = history.slice(Math.max(0, i - RVOL_BASELINE), i).map((b) => b.volume);
  if (baseline.some((v) => v === null) || baseline.length < MIN_BARS) return null;
  const meanVol = (baseline as number[]).reduce((s, v) => s + v, 0) / baseline.length;
  const rvol = meanVol > 0 ? bar.volume / meanVol : 0;
  if (rvol < RVOL_MIN) return null;

  const vwap = sessionVwap(bars, i);
  const ema9 = emaLast(closes, 9);
  const ema21 = emaLast(closes, 21);
  const rsi = rsiLast(closes);
  const atr = atrLast(history);
  if (vwap === null || ema9 === null || ema21 === null || rsi === null || atr === null || !(atr > 0)) return null;
  const h = [...prior.m15, ...closed15mCloses(bars, i)];
  const htfReady = h.length >= 9;
  const f9 = htfReady ? emaLast(h, 9) : null;
  const f21 = htfReady ? emaLast(h, 21) : null;
  const body = Math.abs(bar.close - bar.open) / range;
  const level = {
    high: Math.max(...history.slice(Math.max(0, i - LEVEL_BARS), i).map((b) => b.high)),
    low: Math.min(...history.slice(Math.max(0, i - LEVEL_BARS), i).map((b) => b.low)),
  };
  if (!Number.isFinite(level.high) || !Number.isFinite(level.low)) return null;

  const htfLongOk = f9 === null || f21 === null || f9 > f21;
  const htfShortOk = f9 === null || f21 === null || f9 < f21;
  const direction: "LONG" | "SHORT" = bar.close > bar.open ? "LONG" : "SHORT";
  const isLong = direction === "LONG";
  const broke = isLong ? bar.close > level.high : bar.close < level.low;
  const trendOk = isLong ? ema9 > ema21 && ema21 > vwap : ema9 < ema21 && ema21 < vwap;
  const rsiOk = isLong ? rsi >= RSI_LONG[0] && rsi <= RSI_LONG[1] : rsi >= RSI_SHORT[0] && rsi <= RSI_SHORT[1];
  if (body < BODY_MIN || !broke || !trendOk || !rsiOk || !(isLong ? htfLongOk : htfShortOk)) return null;

  const trend = htfReady ? 25 : 20;
  const volume = 12 + 8 * ramp(rvol, RVOL_MIN, 3);
  const center = direction === "LONG" ? rsi >= 60 && rsi <= 70 : rsi >= 30 && rsi <= 40;
  const momentum = center ? 15 : 8;
  const candle = 8 + 7 * ramp(body, BODY_MIN, 0.9);
  const distance = direction === "LONG" ? bar.close - level.high : level.low - bar.close;
  const structure = distance <= 0.5 * atr ? 10 : 5;
  const score = Math.round(trend + volume + momentum + candle + 15 + structure);
  if (score < STOCK_MIN_SCORE || gradeOf(score) !== "A+") return null;

  const sized = sizeStock(bar.close, atr);
  if (!sized) return null;
  const { riskPerShare: stopDistance, quantity } = sized;
  const sign = direction === "LONG" ? 1 : -1;
  return {
    direction, signalTime: bar.timestamp, entry: bar.close, stop: round2(bar.close - sign * stopDistance),
    target: round2(bar.close + sign * STOCK_T1_R * stopDistance), atr: round2(atr), riskPerShare: round2(stopDistance), quantity,
    rvol: round2(rvol), score, grade: gradeOf(score),
    reasons: [],
  };
}

// ── Stocks in play, decided at 10:00 from bars that closed before 10:00 ───────
interface Prep { openVol: number | null; history: number[]; prevClose: number | null; ret: number | null }
function inPlayFor(day: string, session: Session, prev: Map<string, number>, volHist: Map<string, number[]>, nifty: Map<string, Candle[]>, useSector: boolean, threshold = IN_PLAY_RVOL): Set<string> {
  const niftySess = nifty.get(day);
  const niftyPrev = (() => { const days = [...nifty.keys()].sort(); const k = days.indexOf(day); return k > 0 ? nifty.get(days[k - 1]!) ?? null : null; })();
  const niftyPrevClose = niftyPrev ? niftyPrev[niftyPrev.length - 1]!.close : null;
  const niftyAt = niftySess ? niftySess.filter((b) => istMinute(b.timestamp) < OPEN_WINDOW_END).pop() : undefined;
  const niftyRet = niftyAt && niftyPrevClose ? niftyAt.close / niftyPrevClose - 1 : null;

  const rvolOf = new Map<string, number>();
  const retOf = new Map<string, number>();
  for (const [symbol, bars] of session) {
    const opening = bars.filter((b) => istMinute(b.timestamp) < OPEN_WINDOW_END);
    if (!opening.length) continue;
    const vol = opening.reduce((s, b) => s + (b.volume ?? 0), 0);
    const hist = volHist.get(symbol) ?? [];
    if (hist.length >= 10) {
      const mean = hist.slice(-20).reduce((s, v) => s + v, 0) / Math.min(20, hist.length);
      if (mean > 0) rvolOf.set(symbol, vol / mean);
    }
    const pc = prev.get(symbol);
    if (pc) retOf.set(symbol, opening[opening.length - 1]!.close / pc - 1);
  }
  let top = new Set<string>();
  if (useSector && niftyRet !== null) {
    const bySector = new Map<string, number[]>();
    for (const [symbol, r] of retOf) {
      // industry comes from the module-level map, filled in main()
      const ind = INDUSTRY.get(symbol);
      if (!ind) continue;
      bySector.set(ind, [...(bySector.get(ind) ?? []), r]);
    }
    const rs = [...bySector.entries()].filter(([, rs]) => rs.length >= 3).map(([ind, rs]) => ({ ind, rs: rs.reduce((a, b) => a + b, 0) / rs.length - niftyRet }));
    const topSectors = new Set(rs.sort((a, b) => b.rs - a.rs).slice(0, TOP_SECTORS).map((x) => x.ind));
    for (const [symbol, rv] of rvolOf) if (rv >= threshold && topSectors.has(INDUSTRY.get(symbol) ?? "")) top.add(symbol);
  } else {
    for (const [symbol, rv] of rvolOf) if (rv >= threshold) top.add(symbol);
  }
  const ranked = [...top].sort((a, b) => (rvolOf.get(b) ?? 0) - (rvolOf.get(a) ?? 0)).slice(0, IN_PLAY_N);
  return new Set(ranked);
}
const INDUSTRY = new Map<string, string>();
const DIAG = { days: 0, inPlayTotal: 0, emptyDays: 0, maxInPlay: 0, sectorDays: 0 };

// ── Replay (same loop as replayStockIntraday, with a window and an optional in-play gate) ───────
interface Variant { label: string; window: [number, number]; inPlay: "NONE" | "RVOL" | "RVOL_SECTOR" | "TOP20_NO_THRESHOLD" }
function replay(v: Variant, data: ReturnType<typeof loadSessions>): StockReplayTrade[] {
  Object.assign(DIAG, { days: 0, inPlayTotal: 0, emptyDays: 0, maxInPlay: 0, sectorDays: 0 });
  const trades: StockReplayTrade[] = [];
  const seeds = new Map<string, StockPrior>();
  const prevClose = new Map<string, number>();
  const volHist = new Map<string, number[]>();
  const days = data.days.filter((d) => d >= PERIOD.from && d <= PERIOD.to);
  // Warm the seeds, RVOL history and prior closes from days before the period (they are used, never traded).
  const warm = data.days.filter((d) => d < PERIOD.from);
  const runDays = [...warm, ...days];
  for (const date of runDays) {
    const session = data.byDay.get(date)!;
    const trading = date >= PERIOD.from;
    const inPlay = v.inPlay === "NONE" || !trading ? null : inPlayFor(date, session, prevClose, volHist, data.nifty, v.inPlay === "RVOL_SECTOR", v.inPlay === "TOP20_NO_THRESHOLD" ? 0 : IN_PLAY_RVOL);
    if (trading && inPlay !== null) { DIAG.days++; DIAG.inPlayTotal += inPlay.size; if (inPlay.size === 0) DIAG.emptyDays++; DIAG.maxInPlay = Math.max(DIAG.maxInPlay, inPlay.size); }
    const open = new Map<string, { position: StockPosition; entryIndex: number; setup: StockSetup; quantity: number; symbolBars: Candle[] }>();
    const times = [...new Set([...session.values()].flat().map((b) => b.timestamp))].sort();
    const inWindow = (ts: string) => { const m = istMinute(ts); return m >= v.window[0] && m < v.window[1]; };
    for (const ts of times) {
      if (trading) {
        for (const [symbol, state] of [...open.entries()]) {
          const idx = state.symbolBars.findIndex((b) => b.timestamp === ts);
          if (idx < 0 || idx <= state.entryIndex) continue;
          const { position, exit } = stepStockPosition(state.position, state.symbolBars[idx]!);
          state.position = position;
          if (exit) {
            trades.push(toTrade(symbol, date, state, exit.reason, exit.price, state.symbolBars[idx]!.timestamp));
            open.delete(symbol);
          }
        }
        const candidates: { symbol: string; setup: StockSetup; index: number; symbolBars: Candle[] }[] = [];
        for (const [symbol, symbolBars] of session) {
          if (open.has(symbol)) continue;
          if (inPlay !== null && !inPlay.has(symbol)) continue;
          const index = symbolBars.findIndex((b) => b.timestamp === ts);
          if (index < 0 || !inWindow(ts)) continue;
          const setup = scanInWindow(symbolBars, index, seeds.get(symbol) ?? NO_PRIOR, v.window);
          if (setup) candidates.push({ symbol, setup, index, symbolBars });
        }
        candidates.sort((a, b) => b.setup.score - a.setup.score);
        for (const c of candidates) {
          if (open.size >= STOCK_MAX_OPEN) break;
          const position: StockPosition = {
            direction: c.setup.direction, entry: c.setup.entry, stop: c.setup.stop, target: c.setup.target,
            riskPerShare: c.setup.riskPerShare, atr: c.setup.atr, peak: c.setup.entry, stopKind: "INITIAL",
          };
          open.set(c.symbol, { position, entryIndex: c.index, setup: c.setup, quantity: c.setup.quantity, symbolBars: c.symbolBars });
        }
      }
    }
    if (trading) {
      for (const [symbol, state] of open) {
        const last = state.symbolBars[state.symbolBars.length - 1]!;
        trades.push(toTrade(symbol, date, state, "EOD_SQUARE_OFF", last.close, last.timestamp));
      }
    }
    // Update the seeds and prior closes after the day, like the replay does.
    for (const [symbol, symbolBars] of session) {
      seeds.set(symbol, { m5: symbolBars.map((b) => b.close), m15: closes15mOf(symbolBars) });
      prevClose.set(symbol, symbolBars[symbolBars.length - 1]!.close);
      const opening = symbolBars.filter((b) => istMinute(b.timestamp) < OPEN_WINDOW_END);
      const vol = opening.reduce((s, b) => s + (b.volume ?? 0), 0);
      volHist.set(symbol, [...(volHist.get(symbol) ?? []), vol]);
    }
  }
  return trades;
}

function toTrade(symbol: string, date: string, state: { position: StockPosition; setup: StockSetup; quantity: number }, reason: StockReplayTrade["exitReason"], price: number, exitTime: string): StockReplayTrade {
  const { position, setup, quantity } = state;
  const sign = position.direction === "LONG" ? 1 : -1;
  const risk = position.riskPerShare;
  const grossR = round2((sign * (price - position.entry)) / risk);
  const charges = stockCharges(position.direction, position.entry, price, quantity);
  const netR = round2((sign * (price - position.entry) * quantity - charges) / (risk * quantity));
  return {
    symbol, date, direction: position.direction, signalTime: setup.signalTime, exitTime, entry: position.entry, exitPrice: price,
    exitReason: reason, grade: setup.grade, quantity, grossR, netR,
  };
}

// ── Metrics ──────────────────────────────────────────────────────────────────
function summary(list: StockReplayTrade[]) {
  const n = list.length;
  const pf = (key: "netR" | "grossR") => {
    const w = list.filter((t) => t[key] > 0).reduce((a, t) => a + t[key], 0);
    const l = -list.filter((t) => t[key] < 0).reduce((a, t) => a + t[key], 0);
    return l > 0 ? w / l : null;
  };
  const sorted = [...list].sort((a, b) => a.exitTime.localeCompare(b.exitTime));
  let cum = 0, peak = 0, dd = 0;
  for (const t of sorted) { cum += t.netR; peak = Math.max(peak, cum); dd = Math.max(dd, peak - cum); }
  return { n, win: n ? list.filter((t) => t.netR > 0).length / n : null, pfGross: pf("grossR"), pfNet: pf("netR"), expR: n ? list.reduce((a, t) => a + t.netR, 0) / n : null, maxDd: dd };
}
const f2 = (x: number | null) => (x === null ? "n/a" : x.toFixed(2));
const pc = (x: number | null) => (x === null ? "n/a" : `${(x * 100).toFixed(1)}%`);
const HEAD = "| Variant | Trades | Win rate | PF gross | PF net | Expectancy R (net) | Max DD R |\n|---|---|---|---|---|---|---|";
const row = (label: string, s: ReturnType<typeof summary>) => `| ${label} | ${s.n} | ${pc(s.win)} | ${f2(s.pfGross)} | ${f2(s.pfNet)} | ${f2(s.expR)} | ${f2(s.maxDd)} |`;

// ── Main ─────────────────────────────────────────────────────────────────────
const VARIANTS: Variant[] = [
  { label: "BASE: lab rules, 09:30–10:45", window: [9 * 60 + 30, 10 * 60 + 45], inPlay: "NONE" },
  { label: "W10: entry window 10:00–11:15", window: [10 * 60, 11 * 60 + 15], inPlay: "NONE" },
  { label: "RVOL: W10 + top 20 by opening RVOL >= 2.0", window: [10 * 60, 11 * 60 + 15], inPlay: "RVOL" },
  { label: "V2: W10 + RVOL >= 2.0 in top 2 sectors, top 20", window: [10 * 60, 11 * 60 + 15], inPlay: "RVOL_SECTOR" },
  { label: "DIAG (not a candidate): W10 + top 20 by RVOL, no threshold", window: [10 * 60, 11 * 60 + 15], inPlay: "TOP20_NO_THRESHOLD" },
];

function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const industryFile = path.join(RES, "nse-industry-map.json");
  if (!fs.existsSync(industryFile)) throw new Error("industry map missing: run fetch-nse-bhavcopy.ts first");
  for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(industryFile, "utf8")) as Record<string, string>)) INDUSTRY.set(k, v);
  const data = loadSessions();
  const label = MODE === "IS" ? `IS ${IS.from}..${IS.to}` : `OOS ${OOS.from}..${OOS.to}`;
  console.log(`${label}. Days loaded ${data.days.length}. Symbols with industry ${INDUSTRY.size}.`);

  const runs = (MODE === "IS" ? VARIANTS : VARIANTS.filter((v) => v.inPlay === "RVOL_SECTOR" || v.label.startsWith("BASE"))).map((v) => {
    const trades = replay(v, data);
    return { v, trades, diag: { ...DIAG } };
  });
  const parityLine = `Parity: BASE trades ${runs[0]!.trades.length}, net R sum ${runs[0]!.trades.reduce((a, t) => a + t.netR, 0).toFixed(2)}. Compare with replayStockIntraday over the same window (IS: 79 trades, PF net 1.24 in lab-backtest).`;
  const table = [HEAD, ...runs.map((r) => row(r.v.label, summary(r.trades)))].join("\n");
  const diag = ["**Stocks-in-play size per traded day**", "| Variant | Days | Mean names/day | Max | Days with none |", "|---|---|---|---|---|", ...runs.filter((r) => r.v.inPlay !== "NONE").map((r) => `| ${r.v.label} | ${r.diag.days} | ${(r.diag.inPlayTotal / Math.max(1, r.diag.days)).toFixed(2)} | ${r.diag.maxInPlay} | ${r.diag.emptyDays} |`)].join("\n");
  const report = [
    `# Intraday Stocks v2, ${label}`,
    ``,
    `Universe: ${LAB_STOCK_UNIVERSE.length} lab instruments with 1m history. Costs: lab intraday equity charges. Risk and sizing: lab rules (sizeStock). Breakeven at +1.0R is in every variant (lab rule).`,
    `Stocks in play are decided at 10:00 from bars that closed before 10:00. Sector = NSE Nifty 500 industry; relative strength = mean opening return of the sector minus NIFTY's return to 10:00.`,
    ``,
    parityLine,
    ``,
    table,
    ``,
    diag,
    ``,
    MODE === "IS" ? "IS only. OOS 2025–2026 not read. Choose at most one candidate for a single OOS check." : "Single OOS check. Reference BASE is shown for context only.",
  ].join("\n");
  fs.writeFileSync(path.join(OUT, `REPORT-intraday-v2-${MODE.toLowerCase()}.md`), report + "\n");
  console.log(report);
}

main();
