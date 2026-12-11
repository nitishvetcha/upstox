// Intraday-SIP-V1 — "Stocks in Play" 5-minute Opening Range Breakout, IS only.
// RESEARCH ONLY: nothing here touches the engine, the live book, or any options module.
//
// Model: Zarattini, Barbon & Aziz (2024), "Beat the Market: An Effective Intraday Momentum Strategy" / the
// "Stocks in Play" ORB family. The published edge is: on days when a stock opens with abnormal volume
// (it is "in play"), the first 5-minute range breaks in the direction of that first candle and the move
// persists to the close. We test that claim on NSE 1-minute data under 2026 Indian intraday (MIS) charges.
//
// IS 2022-01-01..2024-12-31 ONLY. Bars outside the window are dropped at parse time, so 2025-2026 is never
// evaluated. --oos exists for the single-shot OOS read and must not be run until the IS report is reviewed.
//
// Universe limit (honest): only the 50 NSE stocks that have local 1-minute history in .data/history cover
// 2022-2024. The wider .research-data intraday set is 2026 only, so it cannot be used for an IS test.
//
// Run from web/: node --import tsx scripts/research/intraday-sip-v1-is.ts
import * as fs from "node:fs";
import * as path from "node:path";
import { istDate, istMinute } from "../../src/lib/lab/bars.ts";
import { roundTripCharges } from "../../src/lib/stockV2/risk.ts";

const ROOT = process.cwd();
const HISTORY = path.join(ROOT, ".data", "history");
const INSTRUMENTS = path.join(ROOT, ".data", "instruments", "NSE_EQ.json");
const OUT_DIR = path.join(ROOT, ".test-data", "strategy-sprint", "equity");

const OOS = process.argv.includes("--oos");
const WINDOW_START = OOS ? "2025-01-01" : "2022-01-01";
const WINDOW_END = OOS ? "2026-10-02" : "2024-12-31"; // hard cutoff; parse drops everything outside
const LABEL = OOS ? "OOS" : "IS";

const OPEN_MIN = 555; // 09:15 IST
const FIRST_BAR_END = 560; // 09:20 IST — the first 5-minute candle is [09:15, 09:20)
const ENTRY_LAST_MIN = 630; // 10:30 IST — last minute a breakout may trigger
const EOD_MIN = 915; // 15:15 IST square-off

// Liquidity gates (paper: liquid, volatile names only).
const MIN_OPEN_PRICE = 100;
const MIN_TURNOVER_14D = 25_00_00_000; // ₹25 crore 14-session average traded value
const MIN_ATR_PCT = 1.5; // 14-day ATR as a percent of close
const RVOL_LOOKBACK = 14; // trailing sessions for the average first-5-minute volume
const ATR_PERIOD = 14;

// Book and sizing. Risk-based: each trade risks RISK_PCT of the book at its initial stop.
const BOOK = 10_00_000;
const RISK_PCT = 0.005; // ₹5,000 per trade
const MAX_NOTIONAL = 2_00_000; // caps leverage when a stop is very tight

interface Min { m: number; o: number; h: number; l: number; c: number; v: number }
interface Session {
  date: string;
  first: { o: number; h: number; l: number; c: number; v: number };
  dayOpen: number;
  close: number;
  turnover: number;
  atr: number | null; // ATR(14) in rupees, from sessions strictly before this one
  atrPct: number | null;
  rvol: number | null;
  mins: Min[] | null; // 09:20..15:15, kept only for sessions that clear the gates
}
interface Prep { symbol: string; sessions: Session[] }

interface Config {
  name: string;
  rvolMin: number;
  atrMult: number;
  maxPerDay: number;
  slipPct: number;
  breakevenAtR: number | null; // move the stop to breakeven once the trade reaches this R
}

interface Trade {
  date: string; symbol: string; side: "LONG" | "SHORT";
  entry: number; exit: number; qty: number; stop0: number; riskRs: number;
  grossRs: number; netRs: number; r: number; reason: "STOP" | "BREAKEVEN" | "EOD"; rvol: number;
}

function isinToSymbol(): Map<string, string> {
  const rows = JSON.parse(fs.readFileSync(INSTRUMENTS, "utf8")) as { symbol: string; instrumentKey: string }[];
  const out = new Map<string, string>();
  for (const r of rows) {
    const isin = r.instrumentKey.split("|")[1];
    if (isin) out.set(isin, r.symbol);
  }
  return out;
}

// Every 1-minute file for one ISIN, parsed into per-session minute arrays inside the window.
function loadSessions(isin: string): Map<string, Min[]> {
  const files = fs.readdirSync(HISTORY).filter((f) => f.startsWith(`NSE_EQ_${isin}_1m_`) && f.endsWith(".json"));
  const byDate = new Map<string, Min[]>();
  for (const f of files) {
    // File names carry their range: skip a chunk that cannot overlap the window.
    const m = /_1m_(\d{4}-\d{2}-\d{2})_(\d{4}-\d{2}-\d{2})\.json$/.exec(f);
    if (m && (m[2]! < WINDOW_START || m[1]! > WINDOW_END)) continue;
    const rows = JSON.parse(fs.readFileSync(path.join(HISTORY, f), "utf8")) as
      { timestamp: string; open: number; high: number; low: number; close: number; volume: number }[];
    for (const r of rows) {
      const date = istDate(r.timestamp);
      if (date < WINDOW_START || date > WINDOW_END) continue;
      const min = istMinute(r.timestamp);
      if (min < OPEN_MIN || min > EOD_MIN) continue;
      let arr = byDate.get(date);
      if (!arr) byDate.set(date, (arr = []));
      arr.push({ m: min, o: r.open, h: r.high, l: r.low, c: r.close, v: r.volume });
    }
  }
  for (const arr of byDate.values()) arr.sort((a, b) => a.m - b.m);
  return byDate;
}

function prepare(symbol: string, byDate: Map<string, Min[]>): Prep | null {
  const dates = [...byDate.keys()].sort();
  const sessions: Session[] = [];
  const trs: number[] = [];
  const first5Vols: number[] = [];
  let prevClose: number | null = null;

  for (const date of dates) {
    const mins = byDate.get(date)!;
    const first = mins.filter((b) => b.m >= OPEN_MIN && b.m < FIRST_BAR_END);
    if (first.length === 0 || mins.length < 60) { prevClose = mins.at(-1)?.c ?? prevClose; continue; }
    const f = {
      o: first[0]!.o,
      h: Math.max(...first.map((b) => b.h)),
      l: Math.min(...first.map((b) => b.l)),
      c: first.at(-1)!.c,
      v: first.reduce((s, b) => s + b.v, 0),
    };
    const dayHigh = Math.max(...mins.map((b) => b.h));
    const dayLow = Math.min(...mins.map((b) => b.l));
    const close = mins.at(-1)!.c;
    const turnover = mins.reduce((s, b) => s + b.c * b.v, 0);

    // ATR(14) and RVOL use only sessions strictly before this one: no look-ahead.
    const atr = trs.length >= ATR_PERIOD ? trs.slice(-ATR_PERIOD).reduce((a, b) => a + b, 0) / ATR_PERIOD : null;
    const base = first5Vols.length >= RVOL_LOOKBACK
      ? first5Vols.slice(-RVOL_LOOKBACK).reduce((a, b) => a + b, 0) / RVOL_LOOKBACK
      : null;
    const rvol = base && base > 0 ? f.v / base : null;

    sessions.push({
      date, first: f, dayOpen: f.o, close, turnover,
      atr, atrPct: atr != null && close > 0 ? (atr / close) * 100 : null, rvol,
      mins: null,
    });

    const tr = prevClose == null
      ? dayHigh - dayLow
      : Math.max(dayHigh - dayLow, Math.abs(dayHigh - prevClose), Math.abs(dayLow - prevClose));
    trs.push(tr);
    first5Vols.push(f.v);
    prevClose = close;
  }
  if (sessions.length === 0) return null;

  // Keep the minute path only where the gates can fire, at the loosest threshold tested (RVOL >= 2.0).
  for (const s of sessions) {
    if (!gatesPass(s, 2.0)) continue;
    s.mins = byDate.get(s.date)!.filter((b) => b.m >= FIRST_BAR_END && b.m <= EOD_MIN);
  }
  return { symbol, sessions };
}

function gatesPass(s: Session, rvolMin: number): boolean {
  if (s.dayOpen < MIN_OPEN_PRICE) return false;
  if (s.turnover < MIN_TURNOVER_14D) return false;
  if (s.atrPct == null || s.atrPct < MIN_ATR_PCT) return false;
  if (s.rvol == null || s.rvol < rvolMin) return false;
  if (s.first.c === s.first.o) return false; // a doji gives no direction: skip
  return true;
}

// The sell price at which this round trip nets zero after charges and slippage.
function breakevenPrice(side: "LONG" | "SHORT", entry: number, qty: number, slipPct: number): number {
  let lo = side === "LONG" ? entry : entry * 0.5;
  let hi = side === "LONG" ? entry * 1.5 : entry;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    const fill = side === "LONG" ? mid * (1 - slipPct) : mid * (1 + slipPct);
    const gross = side === "LONG" ? (fill - entry) * qty : (entry - fill) * qty;
    const net = gross - roundTripCharges(side, entry, fill, qty).total;
    if (side === "LONG") { if (net >= 0) hi = mid; else lo = mid; }
    else { if (net >= 0) lo = mid; else hi = mid; }
  }
  return side === "LONG" ? hi : lo;
}

function simulate(preps: Prep[], cfg: Config): { trades: Trade[]; skippedNoAtr: number } {
  // Candidates per date across the universe, ranked by RVOL, capped at maxPerDay.
  const byDate = new Map<string, { p: Prep; s: Session }[]>();
  let skippedNoAtr = 0;
  for (const p of preps) {
    for (const s of p.sessions) {
      if (s.atr == null) { skippedNoAtr++; continue; }
      if (!gatesPass(s, cfg.rvolMin) || !s.mins) continue;
      let arr = byDate.get(s.date);
      if (!arr) byDate.set(s.date, (arr = []));
      arr.push({ p, s });
    }
  }

  const trades: Trade[] = [];
  for (const date of [...byDate.keys()].sort()) {
    const picked = byDate.get(date)!.sort((a, b) => (b.s.rvol ?? 0) - (a.s.rvol ?? 0)).slice(0, cfg.maxPerDay);
    for (const { p, s } of picked) {
      const t = runOne(p.symbol, s, cfg);
      if (t) trades.push(t);
    }
  }
  return { trades, skippedNoAtr };
}

function runOne(symbol: string, s: Session, cfg: Config): Trade | null {
  const long = s.first.c > s.first.o; // the first candle's colour fixes the direction
  const side: "LONG" | "SHORT" = long ? "LONG" : "SHORT";
  const trigger = long ? s.first.h : s.first.l;
  const atr = s.atr!;
  const mins = s.mins!;

  // Entry: the first minute between 09:20 and 10:30 that trades through the 5-minute extreme.
  let ei = -1;
  for (let i = 0; i < mins.length; i++) {
    const b = mins[i]!;
    if (b.m > ENTRY_LAST_MIN) break;
    if (long ? b.h > trigger : b.l < trigger) { ei = i; break; }
  }
  if (ei < 0) return null;

  // Fill at the trigger plus slippage (a stop order resting at the extreme), never better than the bar's open.
  const raw = long ? Math.max(trigger, mins[ei]!.o) : Math.min(trigger, mins[ei]!.o);
  const entry = long ? raw * (1 + cfg.slipPct) : raw * (1 - cfg.slipPct);

  // Stop: atrMult x ATR(14), capped at the opposite extreme of the 5-minute range.
  const stopRaw = long ? entry - cfg.atrMult * atr : entry + cfg.atrMult * atr;
  const stop0 = long ? Math.max(stopRaw, s.first.l) : Math.min(stopRaw, s.first.h);
  const dist = Math.abs(entry - stop0);
  if (dist <= 0) return null;

  const riskRs = BOOK * RISK_PCT;
  const qty = Math.max(1, Math.min(Math.floor(riskRs / dist), Math.floor(MAX_NOTIONAL / entry)));
  if (qty < 1) return null;

  let stop = stop0;
  let movedBe = false;
  let exit: number | null = null;
  let reason: Trade["reason"] = "EOD";

  for (let i = ei; i < mins.length; i++) {
    const b = mins[i]!;
    // The stop is checked first: within a minute we cannot know the order, so assume the adverse fill.
    const hit = long ? b.l <= stop : b.h >= stop;
    if (hit) {
      const fill = long ? Math.min(b.o, stop) : Math.max(b.o, stop);
      exit = long ? fill * (1 - cfg.slipPct) : fill * (1 + cfg.slipPct);
      reason = movedBe ? "BREAKEVEN" : "STOP";
      break;
    }
    if (cfg.breakevenAtR != null && !movedBe) {
      const openR = (long ? b.c - entry : entry - b.c) / dist;
      if (openR >= cfg.breakevenAtR) {
        const be = breakevenPrice(side, entry, qty, cfg.slipPct);
        stop = long ? Math.max(stop, be) : Math.min(stop, be);
        movedBe = true;
      }
    }
  }
  if (exit == null) {
    const last = mins.at(-1)!;
    exit = long ? last.c * (1 - cfg.slipPct) : last.c * (1 + cfg.slipPct);
    reason = "EOD";
  }

  const gross = long ? (exit - entry) * qty : (entry - exit) * qty;
  const charges = roundTripCharges(side, entry, exit, qty).total;
  const net = gross - charges;
  return {
    date: s.date, symbol, side, entry, exit, qty, stop0, riskRs: dist * qty,
    grossRs: gross, netRs: net, r: net / (dist * qty), reason, rvol: s.rvol!,
  };
}

interface Stats {
  trades: number; winPct: number; grossPf: number; netPf: number; expR: number;
  netRs: number; grossRs: number; maxDdPct: number; chargesRs: number;
}

function stats(trades: Trade[]): Stats {
  if (trades.length === 0) {
    return { trades: 0, winPct: 0, grossPf: 0, netPf: 0, expR: 0, netRs: 0, grossRs: 0, maxDdPct: 0, chargesRs: 0 };
  }
  const wins = trades.filter((t) => t.netRs > 0);
  const grossWin = trades.filter((t) => t.grossRs > 0).reduce((s, t) => s + t.grossRs, 0);
  const grossLoss = -trades.filter((t) => t.grossRs < 0).reduce((s, t) => s + t.grossRs, 0);
  const netWin = wins.reduce((s, t) => s + t.netRs, 0);
  const netLoss = -trades.filter((t) => t.netRs < 0).reduce((s, t) => s + t.netRs, 0);
  const netRs = trades.reduce((s, t) => s + t.netRs, 0);
  const grossRs = trades.reduce((s, t) => s + t.grossRs, 0);

  // Drawdown on the realised equity curve, day by day.
  const byDay = new Map<string, number>();
  for (const t of trades) byDay.set(t.date, (byDay.get(t.date) ?? 0) + t.netRs);
  let eq = BOOK, peak = BOOK, maxDd = 0;
  for (const d of [...byDay.keys()].sort()) {
    eq += byDay.get(d)!;
    peak = Math.max(peak, eq);
    maxDd = Math.max(maxDd, (peak - eq) / peak);
  }
  return {
    trades: trades.length,
    winPct: (wins.length / trades.length) * 100,
    grossPf: grossLoss > 0 ? grossWin / grossLoss : Infinity,
    netPf: netLoss > 0 ? netWin / netLoss : Infinity,
    expR: trades.reduce((s, t) => s + t.r, 0) / trades.length,
    netRs, grossRs, maxDdPct: maxDd * 100,
    chargesRs: grossRs - netRs,
  };
}

const n2 = (x: number) => (Number.isFinite(x) ? x.toFixed(2) : "inf");
const rs = (x: number) => `₹${Math.round(x).toLocaleString("en-IN")}`;
const row = (name: string, s: Stats) =>
  `| ${name} | ${s.trades} | ${n2(s.winPct)}% | ${n2(s.grossPf)} | ${n2(s.netPf)} | ${n2(s.expR)} | ${rs(s.netRs)} | ${n2(s.maxDdPct)}% |`;
// Subset rows (a bucket, one side, one exit reason) have no portfolio equity curve, so drawdown is omitted.
const subRow = (name: string, s: Stats) =>
  `| ${name} | ${s.trades} | ${n2(s.winPct)}% | ${n2(s.grossPf)} | ${n2(s.netPf)} | ${n2(s.expR)} | ${rs(s.netRs)} |`;

function main() {
  if (OOS) {
    console.error("OOS is a single-shot read and is held until the IS report is reviewed. Refusing to run.");
    process.exit(2);
  }
  const map = isinToSymbol();
  const isins = [...new Set(
    fs.readdirSync(HISTORY)
      .filter((f) => /^NSE_EQ_[^_]+_1m_/.test(f))
      .map((f) => /^NSE_EQ_([^_]+)_1m_/.exec(f)![1]!),
  )].sort();

  console.log(`[SIP-V1] ${LABEL} ${WINDOW_START}..${WINDOW_END}; ${isins.length} stocks with 1-minute history`);
  const preps: Prep[] = [];
  for (const isin of isins) {
    const symbol = map.get(isin) ?? isin;
    const p = prepare(symbol, loadSessions(isin));
    if (p) preps.push(p);
    process.stdout.write(`\r[SIP-V1] prepared ${preps.length}/${isins.length}`);
  }
  console.log("");

  const sessionCount = preps.reduce((s, p) => s + p.sessions.length, 0);
  const gated = preps.reduce((s, p) => s + p.sessions.filter((x) => gatesPass(x, 2.0) && x.atr != null).length, 0);

  const base: Config = { name: "BASE (RVOL>=2.0, 0.25xATR, top5, slip 0.05%)", rvolMin: 2.0, atrMult: 0.25, maxPerDay: 5, slipPct: 0.0005, breakevenAtR: null };
  const configs: Config[] = [
    base,
    { ...base, name: "RVOL>=2.5", rvolMin: 2.5 },
    { ...base, name: "RVOL>=3.0", rvolMin: 3.0 },
    { ...base, name: "stop 0.15xATR", atrMult: 0.15 },
    { ...base, name: "stop 0.35xATR", atrMult: 0.35 },
    { ...base, name: "top 3 per day", maxPerDay: 3 },
    { ...base, name: "slippage 0.10%/leg", slipPct: 0.001 },
    { ...base, name: "+1.5R breakeven trail", breakevenAtR: 1.5 },
  ];

  const results = configs.map((c) => {
    const trades = simulate(preps, c).trades;
    return { cfg: c, st: stats(trades), trades };
  });
  const baseTrades = results[0]!.trades;

  // RVOL bucket breakdown on the base configuration.
  const buckets: [string, (t: Trade) => boolean][] = [
    ["2.0–2.5x", (t) => t.rvol >= 2.0 && t.rvol < 2.5],
    ["2.5–3.0x", (t) => t.rvol >= 2.5 && t.rvol < 3.0],
    ["3.0–5.0x", (t) => t.rvol >= 3.0 && t.rvol < 5.0],
    [">=5.0x", (t) => t.rvol >= 5.0],
  ];
  const sides: [string, (t: Trade) => boolean][] = [["LONG", (t) => t.side === "LONG"], ["SHORT", (t) => t.side === "SHORT"]];
  const exits: [string, (t: Trade) => boolean][] = [
    ["STOP", (t) => t.reason === "STOP"], ["BREAKEVEN", (t) => t.reason === "BREAKEVEN"], ["EOD", (t) => t.reason === "EOD"],
  ];

  const lines: string[] = [];
  lines.push(`# Intraday-SIP-V1 — "Stocks in Play" 5m ORB — ${LABEL} report`);
  lines.push("");
  lines.push(`Generated ${new Date().toISOString()}. RESEARCH ONLY. Nothing in this run touches the engine, the live book or any options module.`);
  lines.push("");
  lines.push("## What was tested");
  lines.push("");
  lines.push(`- **Model:** Zarattini–Barbon–Aziz (2024) "Stocks in Play" opening-range breakout. The first 5-minute candle's colour fixes the direction; the break of its extreme is the entry; winners run to the 15:15 square-off.`);
  lines.push(`- **Window:** ${WINDOW_START} to ${WINDOW_END} (In-Sample). Bars outside it are dropped at parse time, so 2025–2026 was never read.`);
  lines.push(`- **Universe:** ${preps.length} NSE stocks — every stock with local 1-minute history covering the window.`);
  lines.push(`- **Sessions parsed:** ${sessionCount.toLocaleString("en-IN")}. **Stock-days clearing all gates at RVOL>=2.0:** ${gated.toLocaleString("en-IN")}.`);
  lines.push(`- **Gates:** day open >= ₹${MIN_OPEN_PRICE}, 14-session average traded value >= ₹25 crore, ATR(14) >= ${MIN_ATR_PCT}% of close, RVOL of the first 5-minute bar vs its trailing ${RVOL_LOOKBACK}-session average.`);
  lines.push(`- **Sizing:** ₹${(BOOK / 100000).toFixed(1)}L book, ${(RISK_PCT * 100).toFixed(1)}% risked per trade at the initial stop, notional capped at ${rs(MAX_NOTIONAL)}.`);
  lines.push(`- **Charges:** 2026 Indian intraday MIS via \`roundTripCharges\` (0.025% sell STT, ₹20/order brokerage capped, NSE transaction, SEBI, 0.003% stamp on buy, 18% GST) plus per-leg slippage.`);
  lines.push("");
  lines.push("## Results");
  lines.push("");
  lines.push("| Configuration | Trades | Win % | Gross PF | Net PF | Expectancy R | Net ₹ | Max DD % |");
  lines.push("|---|---|---|---|---|---|---|---|");
  for (const r of results) lines.push(row(r.cfg.name, r.st));
  lines.push("");
  lines.push(`Charges and slippage removed ${rs(results[0]!.st.grossRs - results[0]!.st.netRs)} from the base configuration's gross result (gross ${rs(results[0]!.st.grossRs)} to net ${rs(results[0]!.st.netRs)}).`);
  lines.push("");
  lines.push("## RVOL bucket breakdown (base configuration)");
  lines.push("");
  lines.push("| RVOL bucket | Trades | Win % | Gross PF | Net PF | Expectancy R | Net ₹ |");
  lines.push("|---|---|---|---|---|---|---|");
  for (const [name, f] of buckets) lines.push(subRow(name, stats(baseTrades.filter(f))));
  lines.push("");
  lines.push("## Direction and exit breakdown (base configuration)");
  lines.push("");
  lines.push("| Split | Trades | Win % | Gross PF | Net PF | Expectancy R | Net ₹ |");
  lines.push("|---|---|---|---|---|---|---|");
  for (const [name, f] of [...sides, ...exits]) lines.push(subRow(name, stats(baseTrades.filter(f))));
  lines.push("");
  lines.push("Drawdown is omitted on these rows: a filtered subset has no portfolio equity curve, so a drawdown over it is not a real figure.");
  lines.push("");
  lines.push("## Honest limits of this run");
  lines.push("");
  lines.push(`1. **Universe is ${preps.length} stocks, not the whole NSE.** Only these have local 1-minute history for 2022–2024. The wider \`.research-data\` intraday set covers 2026 only, so it cannot serve an In-Sample test. A broader IS universe needs a historical 1-minute fetch.`);
  lines.push("2. **Survivorship.** The 50 names are today's liquid large and mid caps, so the test never sees a stock that was liquid in 2022 and later died. This biases results optimistic.");
  lines.push("3. **Intra-minute order is unknown.** When a minute's range covers both the stop and further profit, the stop is assumed to fill first. Entries fill at the trigger plus slippage, never better than the bar open.");
  lines.push("4. **No short-availability check.** SHORT trades assume the stock was shortable intraday on that day, which NSE MIS generally allows but does not guarantee.");
  lines.push("5. **Corporate actions are not applied to this 1-minute set.** A split inside the window would distort that stock's ATR and RVOL base for a few sessions.");
  lines.push("6. **No OOS read has been taken.** 2025–2026 stays untouched until this report is reviewed.");
  lines.push("");

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const out = path.join(OUT_DIR, `intraday-sip-v1-${LABEL}.md`);
  fs.writeFileSync(out, lines.join("\n"), "utf8");
  console.log(`[SIP-V1] wrote ${out}`);
  for (const r of results) console.log(`[SIP-V1] ${r.cfg.name}: ${r.st.trades} trades, net PF ${n2(r.st.netPf)}, net ${rs(r.st.netRs)}, expR ${n2(r.st.expR)}`);
}

main();
