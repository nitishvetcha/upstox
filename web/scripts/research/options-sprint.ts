// Options diagnostic sprint, IN-SAMPLE ONLY (2022-01-01..2024-12-31). RESEARCH ONLY: reads .data/history and .data/history-vix,
// writes .test-data/options-sprint/. Changes nothing in src/ (it calls the lab option engine as it is).
//
// Premiums are MODELLED: Black-Scholes on the index bars with a flat vol per index (optionReplay.ts). No option-chain history exists
// for 2022-2024, so spread and liquidity effects are assumed (0.35%, 1.0%, 2.0% of premium), not observed. Charges: the 2026 options
// schedule in optionReplay.ts. India VIX is used only to classify trades and gate entries; it does not change the modelled premium.
//
// Window guard: no history chunk wholly outside 2022-01-01..2024-12-31 is opened, and bars outside it are dropped on read.
// The 2025-2026 OOS window is not evaluated here.
import fs from "node:fs";
import path from "node:path";
import { LAB_RULES } from "../../src/lib/lab/profiles.ts";
import { expiryOn, INDEX_OPTION_SPECS, replayIndexLane, replayIndexRunner, type IndexId, type OptionTrade } from "../../src/lib/lab/optionReplay.ts";
import { istDate, istMinute } from "../../src/lib/lab/bars.ts";
import type { Candle } from "../../src/lib/types.ts";

const ROOT = process.cwd();
const HIST = path.join(ROOT, ".data", "history");
const VIX_FILE = path.join(ROOT, ".data", "history-vix", "NSE_INDEX_India_VIX_1d_2022-01-01_2024-12-31.json");
const OUT = path.join(ROOT, ".test-data", "options-sprint");
const IS_FROM = "2022-01-01";
const IS_TO = "2024-12-31";
const SPREADS = [0.0035, 0.01, 0.02];
const BASE = 1; // the 1.0% spread drives the detailed metrics
const INDEXES: IndexId[] = ["NIFTY", "BANKNIFTY"];
const PREFIX: Record<IndexId, string> = { NIFTY: "NSE_INDEX_Nifty_50", BANKNIFTY: "NSE_INDEX_Nifty_Bank" };
const WINDOWS: [string, number, number][] = [
  ["09:15-09:30", 555, 570], ["09:30-10:00", 570, 600], ["10:00-11:00", 600, 660],
  ["11:00-12:30", 660, 750], ["12:30-13:30", 750, 810], ["13:30-15:10", 810, 910],
];

function loadIs(prefix: string): Candle[] {
  const seen = new Map<string, Candle>();
  for (const f of fs.readdirSync(HIST).sort()) {
    const m = f.match(/_1m_(\d{4}-\d{2}-\d{2})_(\d{4}-\d{2}-\d{2})\.json$/);
    if (!f.startsWith(`${prefix}_1m_`) || !m) continue;
    if (m[2]! < IS_FROM || m[1]! > IS_TO) continue; // chunk wholly outside IS: not opened
    for (const r of JSON.parse(fs.readFileSync(path.join(HIST, f), "utf8")) as Candle[]) {
      const d = istDate(r.timestamp);
      // Index spot bars carry no volume. The stored 0 is read as "no volume" (null), as bars.ts documents for indices; otherwise
      // the candle lane's 1.3x volume rule fails on every bar (volumeRatio 0), which hid the whole candle lane.
      if (d >= IS_FROM && d <= IS_TO) seen.set(r.timestamp, { ...r, volume: r.volume !== null && r.volume > 0 ? r.volume : null });
    }
  }
  return [...seen.values()].sort((a, b) => (a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0));
}

const BARS = Object.fromEntries(INDEXES.map((i) => [i, loadIs(PREFIX[i])])) as Record<IndexId, Candle[]>;
const VIX = (JSON.parse(fs.readFileSync(VIX_FILE, "utf8")) as { date: string; close: number }[])
  .filter((r) => r.date >= IS_FROM && r.date <= IS_TO)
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
const dayOf = (t: OptionTrade) => (expiryOn(t.index, t.date) === t.date ? "expiry day" : "non-expiry");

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
    netRs: base.reduce((a, t) => a + t.netR * t.fill * LAB_RULES[t.profile].stopPct * INDEX_OPTION_SPECS[t.index].lot, 0),
    ddR: dd,
  };
}

const f2 = (x: number | null) => (x === null ? "n/a" : x.toFixed(2));
const pct = (x: number | null) => (x === null ? "n/a" : `${(x * 100).toFixed(1)}%`);
const HEAD = "| Slice | Trades | Win | Gross PF | Net PF 0.35% | Net PF 1.0% | Net PF 2.0% | Exp R (1.0%) | Net ₹ (1.0%) | Max DD R (1.0%) |";
const SEP = "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|";
function table(rows: Row[]): string {
  return [HEAD, SEP, ...rows.map((r) => `| ${r.label} | ${r.n} | ${pct(r.win)} | ${f2(r.grossPf)} | ${f2(r.netPf[0] ?? null)} | ${f2(r.netPf[1] ?? null)} | ${f2(r.netPf[2] ?? null)} | ${f2(r.expR)} | ${Math.round(r.netRs).toLocaleString("en-IN")} | ${f2(r.ddR)} |`)].join("\n");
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
  lines.push(`- India VIX: ${VIX.length} daily closes, ${VIX[0]?.date} to ${VIX[VIX.length - 1]?.date}`);
  return lines.join("\n");
}

function main() {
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

  out.push("## 3. Exec-V1 snapshot audit (5% spread cap, IVP caps, liquidity gates)", "");
  out.push("Not run. The only snapshot log found (`.data/options-audit/rounds.jsonl`) has 3 sessions, 2026-10-26 to 2026-10-28, all outside the in-sample window. Reading them for pass and reject rates would be an OOS read, so they were not evaluated. No 2022-2024 chain snapshots exist.", "");

  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, "is-report.md"), out.join("\n"));
  fs.writeFileSync(path.join(OUT, "is-summary.json"), JSON.stringify(summary, null, 1));
  console.log(out.join("\n"));
}

main();
