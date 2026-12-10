// Options diagnostic sprint. RESEARCH ONLY: reads .data/history and .data/history-vix, writes .test-data/options-sprint/.
// Changes nothing in src/ (it calls the lab option engine as it is).
//
// Modes:
//   (default)          IN-SAMPLE diagnostics, 2022-01-01..2024-12-31: breakdowns, H1/H2/H3.
//   --oos-dry-run      the OOS code path run on the IN-SAMPLE window, to check it before the read. NOT an OOS read.
//   --oos              the single OOS read, 2025-01-01..2026-11-05, on the pre-set variants only. Refuses to run twice.
//
// Premiums are MODELLED: Black-Scholes on the index bars with a flat vol per index (optionReplay.ts). No option-chain history
// exists for these windows, so spread and liquidity effects are assumed (0.35%, 1.0%, 2.0% of premium). Charges: the 2026 options
// schedule in optionReplay.ts. India VIX classifies trades and gates entries; it does not change the modelled premium.
// Expiry model: optionReplay.ts fixes one weekday for the whole window (NIFTY Thursday, BANKNIFTY Wednesday). Known mismatch in the
// OOS window: NIFTY weekly moved to Tuesday from 2025-09-01, and BANKNIFTY weekly expiries ended after 2024-11-13. Reported, not fixed.
//
// Index spot volume: stored as 0, read as null (bars.ts convention). Otherwise the candle lane's 1.3x volume rule fails on every bar.
import fs from "node:fs";
import path from "node:path";
import { LAB_RULES } from "../../src/lib/lab/profiles.ts";
import { expiryOn, INDEX_OPTION_SPECS, replayIndexLane, replayIndexRunner, type IndexId, type OptionTrade } from "../../src/lib/lab/optionReplay.ts";
import { istDate, istMinute } from "../../src/lib/lab/bars.ts";
import type { Candle } from "../../src/lib/types.ts";

type Mode = "IS" | "OOS" | "DRY_RUN_IS";
const MODE: Mode = process.argv.includes("--oos") ? "OOS" : process.argv.includes("--oos-dry-run") ? "DRY_RUN_IS" : "IS";
const WINDOW = MODE === "OOS" ? { from: "2025-01-01", to: "2026-11-05" } : { from: "2022-01-01", to: "2024-12-31" };

const ROOT = process.cwd();
const HIST = path.join(ROOT, ".data", "history");
const VIX_DIR = path.join(ROOT, ".data", "history-vix");
const VIX_IS = "NSE_INDEX_India_VIX_1d_2022-01-01_2024-12-31.json";
const VIX_OOS = "NSE_INDEX_India_VIX_1d_2025-01-01_2026-11-05.json";
const OUT = path.join(ROOT, ".test-data", "options-sprint");
const SPREADS = [0.0035, 0.01, 0.02];
const BASE = 1; // the 1.0% spread drives the detailed metrics
const INDEXES: IndexId[] = ["NIFTY", "BANKNIFTY"];
const PREFIX: Record<IndexId, string> = { NIFTY: "NSE_INDEX_Nifty_50", BANKNIFTY: "NSE_INDEX_Nifty_Bank" };
const WINDOWS: [string, number, number][] = [
  ["09:15-09:30", 555, 570], ["09:30-10:00", 570, 600], ["10:00-11:00", 600, 660],
  ["11:00-12:30", 660, 750], ["12:30-13:30", 750, 810], ["13:30-15:10", 810, 910],
];

// Chunks wholly outside the window are not opened; bars outside it are dropped on read.
function loadWindow(prefix: string): Candle[] {
  const seen = new Map<string, Candle>();
  for (const f of fs.readdirSync(HIST).sort()) {
    const m = f.match(/_1m_(\d{4}-\d{2}-\d{2})_(\d{4}-\d{2}-\d{2})\.json$/);
    if (!f.startsWith(`${prefix}_1m_`) || !m) continue;
    if (m[2]! < WINDOW.from || m[1]! > WINDOW.to) continue;
    for (const r of JSON.parse(fs.readFileSync(path.join(HIST, f), "utf8")) as Candle[]) {
      const d = istDate(r.timestamp);
      // Index spot bars carry no volume. Stored 0 is read as "no volume" (null), per bars.ts.
      if (d >= WINDOW.from && d <= WINDOW.to) seen.set(r.timestamp, { ...r, volume: r.volume !== null && r.volume > 0 ? r.volume : null });
    }
  }
  return [...seen.values()].sort((a, b) => (a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0));
}

const BARS = Object.fromEntries(INDEXES.map((i) => [i, loadWindow(PREFIX[i])])) as Record<IndexId, Candle[]>;
const VIX_FILES = MODE === "OOS" ? [VIX_IS, VIX_OOS] : [VIX_IS];
const VIX = VIX_FILES
  .flatMap((f) => JSON.parse(fs.readFileSync(path.join(VIX_DIR, f), "utf8")) as { date: string; close: number }[])
  .sort((a, b) => a.date.localeCompare(b.date));

// Last India VIX close strictly before `day`: the level known at the open, so a day's regime never uses that day's own close.
function vixBefore(day: string): number | null {
  let lo = 0, hi = VIX.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (VIX[mid]!.date < day) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans >= 0 ? VIX[ans]!.close : null;
}

const windowOf = (ts: string) => { const m = istMinute(ts); return WINDOWS.find(([, a, b]) => m >= a && m < b)?.[0] ?? "outside"; };
const bandOf = (v: number | null) => (v === null ? "n/a" : v < 13 ? "LOW <13" : v <= 18 ? "MODERATE 13-18" : "HIGH >18");
const bandOfTrade = (t: OptionTrade) => bandOf(vixBefore(t.date));
const dayOf = (t: OptionTrade) => (expiryOn(t.index as IndexId, t.date) === t.date ? "expiry day" : "non-expiry"); // index lanes only

// Runs one lane at every spread. Result: [spreadIndex] -> trades across both indices.
type Run = OptionTrade[][];
function runLane(lane: "candle" | "runner"): Run {
  return SPREADS.map((s) => INDEXES.flatMap((i) => (lane === "candle"
    ? replayIndexLane("lab-candle-5m", BARS[i], i, "ATM", false, s)
    : replayIndexRunner(BARS[i], i, "ATM", s))));
}

// H3 variant: the candle lane with no fixed target. Breakeven at +1R and the peak trail stay as they are.
function runCandleTrailOnly(): Run {
  const rules = LAB_RULES["lab-candle-5m"];
  const saved = rules.targetPct;
  rules.targetPct = 1e6; // never reached: the trade exits on the trail or stop
  try { return runLane("candle"); } finally { rules.targetPct = saved; }
}

const pf = (v: number[]) => {
  const g = v.filter((x) => x > 0).reduce((a, x) => a + x, 0);
  const l = -v.filter((x) => x < 0).reduce((a, x) => a + x, 0);
  return l > 0 ? g / l : null;
};
const mean = (v: number[]) => v.reduce((a, x) => a + x, 0) / v.length;

interface Row { label: string; n: number; win: number | null; grossPf: number | null; netPf: (number | null)[]; expR: number | null; netRs: number; ddR: number }
type Keep = (t: OptionTrade) => boolean;

function rowOf(label: string, run: Run, keep: Keep): Row {
  const per = run.map((ts) => ts.filter(keep));
  const base = per[BASE]!;
  const sorted = [...base].sort((a, b) => (a.exitTime < b.exitTime ? -1 : a.exitTime > b.exitTime ? 1 : 0));
  let cum = 0, peak = 0, dd = 0;
  for (const t of sorted) { cum += t.netR; peak = Math.max(peak, cum); dd = Math.max(dd, peak - cum); }
  return {
    label,
    n: base.length,
    win: base.length ? base.filter((t) => t.netR > 0).length / base.length : null,
    grossPf: pf(base.map((t) => t.grossR)),
    netPf: per.map((ts) => pf(ts.map((t) => t.netR))),
    expR: base.length ? mean(base.map((t) => t.netR)) : null,
    netRs: base.reduce((a, t) => a + t.netR * t.fill * LAB_RULES[t.profile].stopPct * INDEX_OPTION_SPECS[t.index as IndexId].lot, 0),
    ddR: dd,
  };
}

const f2 = (x: number | null) => (x === null ? "n/a" : x.toFixed(2));
const pct = (x: number | null) => (x === null ? "n/a" : `${(x * 100).toFixed(1)}%`);
const HEAD = "| Slice | Trades | Win | Gross PF | Net PF 0.35% | Net PF 1.0% | Net PF 2.0% | Exp R (1.0%) | Net ₹ (1.0%) | Max DD R (1.0%) |";
const SEP = "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|";
const line = (r: Row) => `| ${r.label} | ${r.n} | ${pct(r.win)} | ${f2(r.grossPf)} | ${f2(r.netPf[0] ?? null)} | ${f2(r.netPf[1] ?? null)} | ${f2(r.netPf[2] ?? null)} | ${f2(r.expR)} | ${Math.round(r.netRs).toLocaleString("en-IN")} | ${f2(r.ddR)} |`;
function table(rows: Row[]): string {
  return [HEAD, SEP, ...rows.map(line)].join("\n");
}

function breakdown(run: Run): { title: string; rows: Row[] }[] {
  const groups: { title: string; keyOf: (t: OptionTrade) => string; keys: string[] }[] = [
    { title: "Index", keyOf: (t) => t.index, keys: INDEXES },
    { title: "Entry window (IST)", keyOf: (t) => windowOf(t.signalTime), keys: [...WINDOWS.map((w) => w[0]), "outside"] },
    { title: "India VIX regime (previous close)", keyOf: bandOfTrade, keys: ["LOW <13", "MODERATE 13-18", "HIGH >18", "n/a"] },
    { title: "Expiry day vs non-expiry day", keyOf: dayOf, keys: ["expiry day", "non-expiry"] },
  ];
  return groups.map((g) => ({
    title: g.title,
    rows: [rowOf("All", run, () => true), ...g.keys.map((k) => rowOf(k, run, (t) => g.keyOf(t) === k))],
  }));
}

// Each hypothesis is a filter on the baseline trades (entries are not re-simulated, so busy-gate effects are not captured).
function hypotheses(run: Run, allowedBands: string[]): Row[] {
  const midday = (t: OptionTrade) => windowOf(t.signalTime) !== "11:00-12:30";
  const notExpiry = (t: OptionTrade) => dayOf(t) !== "expiry day";
  const vixOk = (t: OptionTrade) => allowedBands.includes(bandOfTrade(t));
  return [
    rowOf("Baseline", run, () => true),
    rowOf("H1a: block 11:00-12:30", run, midday),
    rowOf("H1b: block expiry days", run, notExpiry),
    rowOf("H1: both blocks", run, (t) => midday(t) && notExpiry(t)),
    rowOf(`H2: VIX gate (${allowedBands.join(", ") || "none"})`, run, vixOk),
    rowOf("H1 + H2", run, (t) => midday(t) && notExpiry(t) && vixOk(t)),
  ];
}

function coverage(): string {
  const lines = INDEXES.map((i) => {
    const b = BARS[i];
    const sessions = new Set(b.map((c) => istDate(c.timestamp))).size;
    const last = b[b.length - 1]?.timestamp.slice(0, 10) ?? "none";
    return `- ${i}: ${b.length} one-minute bars, ${sessions} sessions, ${b[0]?.timestamp.slice(0, 10) ?? "none"} to ${last}`;
  });
  lines.push(`- India VIX: ${VIX.length} daily closes loaded, ${VIX[0]?.date} to ${VIX[VIX.length - 1]?.date}`);
  return lines.join("\n");
}

// ── IN-SAMPLE diagnostics (default mode) ──────────────────────────────────────
function isReport(): void {
  const out: string[] = [];
  const summary: Record<string, unknown> = {};
  out.push("# Options diagnostic sprint: IN-SAMPLE 2022-01-01..2024-12-31", "", "## Data coverage", coverage(), "");
  out.push("Premiums are modelled (flat vol per index, Black-Scholes), spreads assumed, charges at the 2026 options schedule.", "");

  const lanes: { id: string; label: string; run: Run; h3?: Run }[] = [
    { id: "candle", label: "5m Candle ORB (lab-candle-5m)", run: runLane("candle"), h3: runCandleTrailOnly() },
    { id: "runner", label: "Option Runner Lab (lab-options-runner)", run: runLane("runner") },
  ];

  for (const lane of lanes) {
    out.push(`## ${lane.label}`, "");
    out.push(`Baseline: ATM options, spreads 0.35% / 1.0% / 2.0%. Trades at 1.0%: ${lane.run[BASE]!.length}.`, "");

    out.push("### 1. Regime breakdown (1.0% spread)", "");
    const bd = breakdown(lane.run);
    for (const g of bd) out.push(`**${g.title}**`, "", table(g.rows), "");

    // H2 bands: those with IS net PF above 1 at the 1.0% spread, chosen from the VIX breakdown only.
    const vixRows = bd.find((g) => g.title.startsWith("India VIX"))!.rows.filter((r) => r.label !== "All" && r.label !== "n/a");
    const allowed = vixRows.filter((r) => (r.netPf[BASE] ?? 0) > 1).map((r) => r.label);

    out.push("### 2. Hypotheses (IS only, 1.0% spread detail)", "");
    out.push(`H2 bands kept by rule (IS net PF > 1 at 1.0%): ${allowed.join(", ") || "none"}.`, "");
    out.push(table(hypotheses(lane.run, allowed)), "");
    if (lane.h3) {
      out.push("**H3: fixed target vs trail-only (candle lane)**", "");
      out.push(table([rowOf("Fixed target 1.5R (baseline)", lane.run, () => true), rowOf("Trail-only, no fixed target", lane.h3, () => true)]), "");
    } else {
      out.push("**H3: not tested.** The runner has no fixed target to compare against; it already exits on a +1R breakeven and a trailing stop.", "");
    }
    summary[lane.id] = { breakdown: bd, allowedBands: allowed, hypotheses: hypotheses(lane.run, allowed), h3: lane.h3 ? [rowOf("fixed", lane.run, () => true), rowOf("trail-only", lane.h3, () => true)] : null };
  }

  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, "is-report.md"), out.join("\n"));
  fs.writeFileSync(path.join(OUT, "is-summary.json"), JSON.stringify(summary, null, 1));
  console.log(out.join("\n"));
}

// ── OOS (the single read) and its dry run ─────────────────────────────────────
// Variants are fixed here before the read. Approval bar: Net PF >= 1.20 at 1.0% with trades >= minTrades.
const PF_BAR = 1.2;
const VIX_LOW_MODERATE = ["LOW <13", "MODERATE 13-18"]; // "VIX <= 18", by bandOf (no close above 18 in these bands)
function oosReport(): void {
  const isDry = MODE === "DRY_RUN_IS";
  const outFile = isDry ? "dry-run-is-report.md" : "oos-report.md";
  const summaryFile = isDry ? "dry-run-is-summary.json" : "oos-summary.json";
  // Single-read guard: the OOS read is one shot. Only the dry run may be repeated.
  if (MODE === "OOS" && fs.existsSync(path.join(OUT, summaryFile))) {
    console.error(`REFUSED: the OOS read has already been run (${path.join(OUT, summaryFile)} exists). It is single-shot.`);
    process.exit(2);
  }

  const candle = runLane("candle");
  const runner = runLane("runner");
  const midday = (t: OptionTrade) => windowOf(t.signalTime) !== "11:00-12:30";
  const notExpiry = (t: OptionTrade) => dayOf(t) !== "expiry day";
  const vixLM = (t: OptionTrade) => VIX_LOW_MODERATE.includes(bandOfTrade(t));
  type Variant = { lane: "B" | "A"; label: string; run: Run; keep: Keep; minTrades: number };
  const variants: Variant[] = [
    { lane: "B", label: "Baseline (NIFTY + BANKNIFTY)", run: runner, keep: () => true, minTrades: 30 },
    { lane: "B", label: "NIFTY-only slice", run: runner, keep: (t) => t.index === "NIFTY", minTrades: 30 },
    { lane: "A", label: "Baseline", run: candle, keep: () => true, minTrades: 25 },
    { lane: "A", label: "H2: VIX ≤ 18 (LOW & MODERATE only)", run: candle, keep: vixLM, minTrades: 25 },
    { lane: "A", label: "H1 + H2: VIX ≤ 18 + block 11:00–12:30 & expiry days", run: candle, keep: (t) => vixLM(t) && midday(t) && notExpiry(t), minTrades: 25 },
  ];

  const out: string[] = [];
  const results: Record<string, unknown>[] = [];
  out.push(isDry
    ? "# DRY RUN on IN-SAMPLE data (2022-01-01..2024-12-31). This validates the OOS code path. It is NOT an OOS read."
    : `# OOS read (single shot): ${WINDOW.from}..${WINDOW.to}`, "");
  out.push("## Data coverage", coverage(), "");
  out.push("Variants fixed before the read. Approval bar: Net PF ≥ 1.20 at 1.0% spread with trades ≥ 30 (Runner) or ≥ 25 (5m Candle).", "");
  out.push("Expiry caveat: the model fixes NIFTY on Thursday and BANKNIFTY on Wednesday for the whole window. NIFTY weekly moved to Tuesday from 2025-09-01, and BANKNIFTY weekly expiries ended after 2024-11-13. Expiry-day splits and time-to-expiry are wrong for those dates.", "");

  const OOS_HEAD = "| Variant | Trades | Win | Gross PF | Net PF 0.35% | Net PF 1.0% | Net PF 2.0% | Exp R (1.0%) | Net ₹ (1.0%) | Max DD R (1.0%) | Bar |";
  const OOS_SEP = "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|";
  for (const lane of ["B", "A"] as const) {
    out.push(lane === "B" ? "## Lane B: Option Runner Lab (lab-options-runner)" : "## Lane A: 5m Candle ORB (lab-candle-5m)", "");
    const rows: string[] = [];
    for (const v of variants.filter((x) => x.lane === lane)) {
      const r = rowOf(v.label, v.run, v.keep);
      const pass = r.n >= v.minTrades && (r.netPf[BASE] ?? 0) >= PF_BAR;
      rows.push(`${line(r).slice(0, -2)} | ${pass ? "PASS" : "FAIL"} |`);
      results.push({ lane, variant: v.label, row: r, minTrades: v.minTrades, pass });
    }
    out.push([OOS_HEAD, OOS_SEP, ...rows].join("\n"), "");
  }

  // Exposure to the known expiry-model mismatch, so the reader can size it.
  const exposure = {
    runnerBankniftyTrades: runner[BASE]!.filter((t) => t.index === "BANKNIFTY").length,
    runnerNiftyTradesOnOrAfter2025_09_01: runner[BASE]!.filter((t) => t.index === "NIFTY" && t.date >= "2025-09-01").length,
    candleBankniftyTrades: candle[BASE]!.filter((t) => t.index === "BANKNIFTY").length,
  };
  out.push("## Expiry-model exposure (trades that depend on the mismatched weekdays)", "");
  out.push(`- Runner BANKNIFTY trades (weekly contracts no longer listed): ${exposure.runnerBankniftyTrades}`);
  out.push(`- Runner NIFTY trades on or after 2025-09-01 (Thursday model, Tuesday expiry): ${exposure.runnerNiftyTradesOnOrAfter2025_09_01}`);
  out.push(`- Candle BANKNIFTY trades: ${exposure.candleBankniftyTrades}`, "");

  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, outFile), out.join("\n"));
  fs.writeFileSync(path.join(OUT, summaryFile), JSON.stringify({ mode: MODE, window: WINDOW, results, exposure }, null, 1));
  console.log(out.join("\n"));
}

if (MODE === "IS") isReport();
else oosReport();
