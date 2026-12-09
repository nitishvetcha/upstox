// Strategy sprint, part 2: lab-candle-5m (index lane) and lab-stocks-intraday. RESEARCH ONLY: reads .data/history, writes .test-data/strategy-sprint/lab/.
// Changes nothing in src/ or scripts/lab-backtest.ts.
//
// Protocol: IS = 2022-01-01..2024-12-31. Breakdowns and filter choices use IS only. Each filter is kept only if it raises IS net PF
// without dropping more than half of IS trades. OOS = 2025-01-01..2026-12-31 is read once for the baseline and for the combined
// IS-selected rule set. Single-filter OOS numbers are printed for transparency; they are not used to choose anything.
// Caveat: scripts/lab-backtest.ts says its 2025–2026 rules were tuned on that OOS window, so OOS here is not a clean holdout.
//
// Run: node --import tsx scripts/research/lab-sprint.ts
import * as fs from "node:fs";
import * as path from "node:path";
import { replayStockIntraday, type StockReplayTrade } from "../../src/lib/lab/stocks.ts";
import { LAB_STOCK_UNIVERSE } from "../../src/lib/lab/stockUniverse.ts";
import { resampleSessions, istMinute, istDate } from "../../src/lib/lab/bars.ts";
import { replayIndexLane, SPREAD_LIQUID, SPREAD_STRESS, type IndexId, type OptionTrade } from "../../src/lib/lab/optionReplay.ts";
import type { Candle } from "../../src/lib/types.ts";

const ROOT = process.cwd();
const HISTORY_DIR = path.join(ROOT, ".data", "history");
const OUT = path.join(ROOT, ".test-data", "strategy-sprint", "lab");
const MIN_OOS_TRADES = 60; // adequacy bar for approval; same bar the swing harness uses for IS selection
const MIN_OOS_PF = 1.2;

const isIs = (d: string) => d >= "2022-01-01" && d <= "2024-12-31";
const isOos = (d: string) => d >= "2025-01-01" && d <= "2026-12-31";

// ── Data (same loaders as scripts/lab-backtest.ts) ────────────────────────────
function loadMinuteBars(files: string[]): Candle[] {
  const byTime = new Map<number, Candle>();
  for (const file of files) {
    const rows = JSON.parse(fs.readFileSync(path.join(HISTORY_DIR, file), "utf8")) as Candle[];
    for (const c of rows) {
      const t = Date.parse(c.timestamp);
      if (Number.isFinite(t) && Number.isFinite(c.open) && Number.isFinite(c.high) && Number.isFinite(c.low) && Number.isFinite(c.close)) byTime.set(t, c);
    }
  }
  return [...byTime.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => c);
}
const filesMatching = (re: RegExp) => fs.readdirSync(HISTORY_DIR).filter((f) => re.test(f)).sort();

const indexBars = new Map<IndexId, Candle[]>();
const INDEX_FILES: Record<IndexId, string[]> = {
  NIFTY: filesMatching(/^NSE_INDEX_Nifty_50_1m_.*\.json$/),
  BANKNIFTY: filesMatching(/^NSE_INDEX_Nifty_Bank_1m_.*\.json$/),
};
for (const id of ["NIFTY", "BANKNIFTY"] as const) {
  if (INDEX_FILES[id].length) indexBars.set(id, loadMinuteBars(INDEX_FILES[id]).map((c) => ({ ...c, volume: c.volume ? c.volume : null })));
}

const equityByInstrument = new Map<string, string[]>();
for (const file of fs.readdirSync(HISTORY_DIR).sort()) {
  const m = /^(NSE_EQ_[^_]+)_1m_/.exec(file);
  if (m) equityByInstrument.set(m[1]!, [...(equityByInstrument.get(m[1]!) ?? []), file]);
}
const symbolByKey = new Map(LAB_STOCK_UNIVERSE.map((u) => [u.instrumentKey, u.symbol]));
const stockBars = new Map<string, Candle[]>();
for (const [key, files] of equityByInstrument) {
  const symbol = symbolByKey.get(`NSE_EQ|${key.replace("NSE_EQ_", "")}`);
  if (symbol) stockBars.set(symbol, resampleSessions(loadMinuteBars(files), 5).flat());
}

// ── Daily context, from prior sessions only ───────────────────────────────────
interface Day { date: string; open: number; high: number; low: number; close: number; orPct: number | null }
// Opening range = 09:15–09:30 IST, complete before any entry in the 09:30+ windows.
function days(bars: Candle[]): Day[] {
  const groups = new Map<string, Candle[]>();
  for (const c of bars) {
    const d = istDate(c.timestamp);
    const g = groups.get(d);
    if (g) g.push(c); else groups.set(d, [c]);
  }
  return [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([date, cs]) => {
    const or = cs.filter((c) => { const m = istMinute(c.timestamp); return m >= 555 && m < 570; });
    const orPct = or.length && cs[0]!.open > 0 ? ((Math.max(...or.map((c) => c.high)) - Math.min(...or.map((c) => c.low))) / cs[0]!.open) * 100 : null;
    return { date, open: cs[0]!.open, high: Math.max(...cs.map((c) => c.high)), low: Math.min(...cs.map((c) => c.low)), close: cs[cs.length - 1]!.close, orPct };
  });
}
// ATR(14) of the 14 sessions before day k, as % of the close before day k. Uses no bar from day k.
function atrPctByDate(ds: Day[]): Map<string, number> {
  const out = new Map<string, number>();
  for (let k = 15; k < ds.length; k++) {
    let s = 0;
    for (let j = k - 14; j <= k - 1; j++) {
      const pc = ds[j - 1]!.close, d = ds[j]!;
      s += Math.max(d.high - d.low, Math.abs(d.high - pc), Math.abs(d.low - pc));
    }
    out.set(ds[k]!.date, ((s / 14) / ds[k - 1]!.close) * 100);
  }
  return out;
}

interface DayCtx { atr: Map<string, number>; or: Map<string, number | null> }
const ctxOf = (bars: Candle[]): DayCtx => {
  const ds = days(bars);
  return { atr: atrPctByDate(ds), or: new Map(ds.map((d) => [d.date, d.orPct])) };
};
const indexCtx = new Map<IndexId, DayCtx>();
for (const [id, bars] of indexBars) indexCtx.set(id, ctxOf(bars));
const stockCtx = new Map<string, DayCtx>();
for (const [sym, bars] of stockBars) stockCtx.set(sym, ctxOf(bars));

// Tertile cut-offs come from IS days only, pooled per lane.
function tertiles(vals: number[]): [number, number] {
  const s = [...vals].sort((a, b) => a - b);
  return [s[Math.floor(s.length / 3)] ?? 0, s[Math.floor((2 * s.length) / 3)] ?? 0];
}
const pooledIs = (ctxs: DayCtx[], field: "atr" | "or") => {
  const vals: number[] = [];
  for (const c of ctxs) for (const [date, v] of c[field]) if (isIs(date) && v !== null && v !== undefined) vals.push(v as number);
  return vals;
};
const indexAtrCut = tertiles(pooledIs([...indexCtx.values()], "atr"));
const indexOrCut = tertiles(pooledIs([...indexCtx.values()], "or"));
const stockAtrCut = tertiles(pooledIs([...stockCtx.values()], "atr"));
const stockOrCut = tertiles(pooledIs([...stockCtx.values()], "or"));
const bucket = (v: number | null | undefined, t: [number, number]) => (v === null || v === undefined ? "n/a" : v < t[0] ? "LOW" : v < t[1] ? "MID" : "HIGH");

// ── Unified rows ──────────────────────────────────────────────────────────────
interface Row {
  lane: "INDEX" | "STOCK"; period: "IS" | "OOS"; date: string; grossR: number; netR: number;
  win: string; atr: string; orW: string; expiryDay: boolean | null;
}
const WINDOWS: [number, number, string][] = [[570, 600, "09:30–10:00"], [600, 660, "10:00–11:00"], [660, 750, "11:00–12:30"], [750, 810, "12:30–13:30"]];
const winOf = (ts: string) => { const m = istMinute(ts); return WINDOWS.find(([a, b]) => m >= a && m < b)?.[2] ?? "other"; };
const periodOf = (d: string): "IS" | "OOS" | null => (isIs(d) ? "IS" : isOos(d) ? "OOS" : null);

function indexRows(spread: number): Row[] {
  const out: Row[] = [];
  for (const [index, bars] of indexBars) {
    const ctx = indexCtx.get(index)!;
    for (const t of replayIndexLane("lab-candle-5m", bars, index, "ATM", true, spread) as OptionTrade[]) {
      const p = periodOf(t.date); if (!p) continue;
      out.push({
        lane: "INDEX", period: p, date: t.date, grossR: t.grossR, netR: t.netR, win: winOf(t.signalTime),
        atr: bucket(ctx.atr.get(t.date), indexAtrCut), orW: bucket(ctx.or.get(t.date), indexOrCut), expiryDay: t.expiry === t.date,
      });
    }
  }
  return out;
}
function stockRows(): Row[] {
  const out: Row[] = [];
  for (const t of replayStockIntraday(stockBars) as StockReplayTrade[]) {
    const p = periodOf(t.date); if (!p) continue;
    const ctx = stockCtx.get(t.symbol);
    out.push({
      lane: "STOCK", period: p, date: t.date, grossR: t.grossR, netR: t.netR, win: winOf(t.signalTime),
      atr: bucket(ctx?.atr.get(t.date), stockAtrCut), orW: bucket(ctx?.or.get(t.date), stockOrCut), expiryDay: null,
    });
  }
  return out;
}

// ── Metrics and tables ────────────────────────────────────────────────────────
interface M { n: number; win: number | null; pfNet: number | null; pfGross: number | null; expR: number | null; sumR: number }
function metrics(list: Row[]): M {
  const n = list.length;
  const pf = (key: "netR" | "grossR") => {
    const w = list.filter((r) => r[key] > 0).reduce((a, r) => a + r[key], 0);
    const l = -list.filter((r) => r[key] < 0).reduce((a, r) => a + r[key], 0);
    return l > 0 ? w / l : null;
  };
  return {
    n, win: n ? list.filter((r) => r.netR > 0).length / n : null, pfNet: pf("netR"), pfGross: pf("grossR"),
    expR: n ? list.reduce((a, r) => a + r.netR, 0) / n : null, sumR: list.reduce((a, r) => a + r.netR, 0),
  };
}
const f2 = (x: number | null) => (x === null ? "n/a" : x.toFixed(2));
const pc = (x: number | null) => (x === null ? "n/a" : `${(x * 100).toFixed(1)}%`);
const HEAD = "| Bucket | Trades | Win rate | PF gross | PF net | Expectancy R (net) | Sum net R |\n|---|---|---|---|---|---|---|";
const mRow = (label: string, m: M) => `| ${label} | ${m.n} | ${pc(m.win)} | ${f2(m.pfGross)} | ${f2(m.pfNet)} | ${f2(m.expR)} | ${m.sumR.toFixed(2)} |`;
function table(title: string, list: Row[], keyOf: (r: Row) => string | null, order: string[]): string {
  const rows = order.map((k) => mRow(k, metrics(list.filter((r) => keyOf(r) === k))));
  return [`**${title}**`, HEAD, ...rows].join("\n");
}

// ── Filters: IS decides keep/drop; OOS is read once for the combined set ──────
const FILTERS: { name: string; keep: (r: Row) => boolean }[] = [
  { name: "no entries 11:00–13:30 (lunch)", keep: (r) => r.win !== "11:00–12:30" && r.win !== "12:30–13:30" },
  { name: "skip LOW daily-ATR days", keep: (r) => r.atr !== "LOW" },
  { name: "skip LOW opening-range-width days", keep: (r) => r.orW !== "LOW" },
  { name: "skip index expiry days", keep: (r) => r.expiryDay !== true },
  // Added after the first run: IS showed LOW-ATR days are the profitable bucket, so the mirror candidates are tested too.
  { name: "skip HIGH daily-ATR days", keep: (r) => r.atr !== "HIGH" },
  { name: "skip HIGH opening-range-width days", keep: (r) => r.orW !== "HIGH" },
];

function selectOnIs(lane: Row[]): { kept: string[]; decisions: string[] } {
  const is = lane.filter((r) => r.period === "IS");
  const base = metrics(is);
  const kept: string[] = [];
  const decisions: string[] = [];
  for (const f of FILTERS) {
    const after = is.filter(f.keep);
    const m = metrics(after);
    const keepIt = m.pfNet !== null && base.pfNet !== null && m.pfNet > base.pfNet && after.length >= 0.5 * is.length;
    if (keepIt) kept.push(f.name);
    decisions.push(`| ${f.name} | ${m.n} / ${base.n} | ${f2(base.pfNet)} | ${f2(m.pfNet)} | ${keepIt ? "KEEP" : "drop"} |`);
  }
  return { kept, decisions };
}

function verdict(m: M): string {
  if (m.pfNet === null || m.n === 0) return "NOT APPROVED (no OOS trades)";
  if (m.n < MIN_OOS_TRADES) return `NOT APPROVED (only ${m.n} OOS trades, need ${MIN_OOS_TRADES})`;
  return m.pfNet >= MIN_OOS_PF ? "APPROVABLE (PF bar and sample met; still needs review)" : `NOT APPROVED (OOS PF ${f2(m.pfNet)} < ${MIN_OOS_PF})`;
}

// ── Main ─────────────────────────────────────────────────────────────────────
function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const idxLiquid = indexRows(SPREAD_LIQUID);
  const idxStress = indexRows(SPREAD_STRESS);
  const stk = stockRows();
  const lanes: { name: string; rows: Row[]; stress?: Row[] }[] = [
    { name: "lab-candle-5m (index, modelled premium, 0.35% spread)", rows: idxLiquid, stress: idxStress },
    { name: "lab-stocks-intraday (equity costs)", rows: stk },
  ];

  const parts: string[] = [
    `# Lab sprint: IS 2022–2024, OOS 2025–2026`,
    ``,
    `Index cut-offs (IS days): daily ATR% LOW < ${indexAtrCut[0].toFixed(2)} ≤ MID < ${indexAtrCut[1].toFixed(2)} ≤ HIGH; opening-range % LOW < ${indexOrCut[0].toFixed(2)} ≤ MID < ${indexOrCut[1].toFixed(2)} ≤ HIGH.`,
    `Stock cut-offs (IS stock-days): daily ATR% LOW < ${stockAtrCut[0].toFixed(2)} ≤ MID < ${stockAtrCut[1].toFixed(2)} ≤ HIGH; opening-range % LOW < ${stockOrCut[0].toFixed(2)} ≤ MID < ${stockOrCut[1].toFixed(2)} ≤ HIGH.`,
    `Caveats: index P&L is a MODELLED option premium, not market fills. No India VIX history is stored locally, so the VIX cut is not tested. Index expiry is the model's expiry date (trade.expiry === date). Stocks have no expiry, so that cut does not apply. Stock entries are only allowed 09:30–10:45 by STOCK_WINDOWS, so the 11:00+ buckets are empty by construction. The OOS window was used to tune these lanes before (see lab-backtest.ts header).`,
    ``,
  ];
  const selection: Record<string, unknown> = {};
  const oosRows: string[] = [];

  for (const lane of lanes) {
    const is = lane.rows.filter((r) => r.period === "IS");
    const laneKey = lane.rows[0]?.lane ?? "";
    const isIndex = laneKey === "INDEX";
    parts.push(`## ${lane.name}`, ``);
    parts.push(`IS trades: ${is.length}. Sample check: IS trades under 60 mean every IS breakdown below is thin.`, ``);
    parts.push(table("By entry window (IS)", is, (r) => r.win, ["09:30–10:00", "10:00–11:00", "11:00–12:30", "12:30–13:30", "other"]));
    parts.push("", table("By daily ATR% regime (IS)", is, (r) => r.atr, ["LOW", "MID", "HIGH", "n/a"]));
    parts.push("", table("By opening-range width (IS)", is, (r) => r.orW, ["LOW", "MID", "HIGH", "n/a"]));
    if (isIndex) parts.push("", table("Index expiry day vs non-expiry (IS)", is, (r) => (r.expiryDay === null ? null : r.expiryDay ? "expiry" : "non-expiry"), ["expiry", "non-expiry"]));
    parts.push("");

    const sel = selectOnIs(lane.rows);
    selection[lane.name] = sel.kept;
    parts.push(`**Filter selection (IS only)**`, `| Filter | IS trades kept / base | IS PF net base | IS PF net filtered | Decision |`, `|---|---|---|---|---|`, ...sel.decisions, ``);

    const applyAll = (rows: Row[]) => rows.filter((r) => FILTERS.filter((f) => sel.kept.includes(f.name)).every((f) => f.keep(r)));
    const baseOos = lane.rows.filter((r) => r.period === "OOS");
    const combOos = applyAll(baseOos);
    const combIs = applyAll(is);
    parts.push(`**OOS verify, once (baseline vs IS-selected rules: ${sel.kept.length ? sel.kept.join("; ") : "none kept, so the baseline is the only candidate"})**`, HEAD, mRow("OOS · baseline", metrics(baseOos)), mRow("OOS · selected rules", metrics(combOos)), mRow("IS · selected rules (reference)", metrics(combIs)));
    if (lane.stress) {
      const stressOos = lane.stress.filter((r) => r.period === "OOS");
      parts.push(mRow("OOS · baseline at 1.0% stress spread", metrics(stressOos)), mRow("OOS · selected rules at 1.0% stress spread", metrics(applyAll(stressOos))));
    }
    parts.push(`Verdict for selected rules: ${verdict(metrics(combOos))}`, ``);

    parts.push(`Single-filter OOS (informational, NOT used to choose anything; each extra read adds multiple-testing risk):`, HEAD);
    for (const f of FILTERS) parts.push(mRow(`OOS · only "${f.name}"`, metrics(baseOos.filter(f.keep))));
    parts.push("");
    oosRows.push(`${lane.name}: ${verdict(metrics(combOos))}`);
  }

  parts.push(`## Summary`, ...oosRows.map((s) => `- ${s}`), ``, `Approval bar: OOS net PF ≥ ${MIN_OOS_PF} with at least ${MIN_OOS_TRADES} OOS trades. Nothing here changes src/ or any production strategy file.`);
  const report = parts.join("\n");
  fs.writeFileSync(path.join(OUT, "REPORT-lab.md"), report + "\n");
  fs.writeFileSync(path.join(OUT, "results.json"), JSON.stringify({ selection, indexAtrCut, indexOrCut, stockAtrCut, stockOrCut }, null, 2));
  console.log(report);
}

main();
