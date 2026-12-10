// Multi-underlying Option Runner, IN-SAMPLE diagnostics (2022-01-01..2024-12-31). RESEARCH ONLY: reads .data/history, writes
// .test-data/options-runner-multi/. Nothing after 2024-12-31 is opened or read. There is no OOS mode: the OOS read waits for review.
//
// Engine: replayRunner in src/lib/lab/optionReplay.ts, unchanged rules (afternoon break 13:30–15:10 IST, overnight hold, the
// runner stop ladder, gap exit, expiry cutoff, 2-day cap) plus the expiry distance gate (runner.ts): more than 5 trading days
// to expiry needs RVOL >= 1.8x, and unknown volume fails closed.
//
// Underlyings and expiry rules in this window:
//   NIFTY        weekly (Thursday in 2022–2024), the live calendar in expiryOn.
//   BANKNIFTY    MONTHLY rule (the 2026 contract): NSE monthly, last Thursday in 2022–2024. Index spot bars carry no volume,
//                so signals more than 5 trading days from expiry are refused by the gate.
//   10 F&O stocks  NSE monthly, last Thursday in 2022–2024. Real 1-minute volume, so the RVOL gate is measured.
//   SENSEX, FINNIFTY, MIDCPNIFTY  NOT RUN: no intraday history exists for them (SENSEX has daily bars only).
//
// Premiums are MODELLED (Black-Scholes, flat vol per index; stocks: see STOCK MODEL). No option-chain history exists for this
// window. Spread is assumed at 0.35%, 1.0% and 2.0% of premium; all are below the 2.5% mid-spread ceiling, so the ceiling never
// binds in this model. Charges: the options schedule in optionReplay.ts.
//
// STOCK MODEL (assumptions, all stated in the report):
//   strike step  price ladder: <250 -> 2.5, <500 -> 5, <1000 -> 10, <2500 -> 20, <5000 -> 50, else 100
//   lot          round(₹7,50,000 / spot at entry). Changes charge share and rupees, not gross R.
//   vol          realised vol of the prior 20 session closes (annualised), clamped to 15%–60%; 30% with fewer than 10 returns.
//                Uses closes before the entry day only. Implied vol usually sits above realised, so premiums are likely low.
//
// Run from web/: node --experimental-strip-types scripts/research/options-runner-multi.ts
import fs from "node:fs";
import path from "node:path";
import {
  indexModel, nseMonthlyExpiryOn, replayRunner, summarizeOptionTrades, type OptionTrade, type UnderlyingModel,
} from "../../src/lib/lab/optionReplay.ts";
import { istDate } from "../../src/lib/lab/bars.ts";
import type { Candle } from "../../src/lib/types.ts";

// Modes:
//   (default)       IN-SAMPLE diagnostics 2022–2024, all underlyings.
//   --oos-dry-run   the OOS code path on the IN-SAMPLE window (NIFTY + BANKNIFTY), to check it before the read. NOT an OOS read.
//   --oos           the single pre-registered OOS read, 2025-01-01..2026-11-05, NIFTY + BANKNIFTY only. Refuses to run twice.
//                   Pre-set bar (pooled): net PF >= 1.25 at 1.0% spread, >= 30 trades, net PF > 1.10 at 2.0% spread.
type Mode = "IS" | "OOS" | "DRY_RUN";
const MODE: Mode = process.argv.includes("--oos") ? "OOS" : process.argv.includes("--oos-dry-run") ? "DRY_RUN" : "IS";
const WINDOW = MODE === "OOS" ? { from: "2025-01-01", to: "2026-11-05" } : { from: "2022-01-01", to: "2024-12-31" };
const ROOT = process.cwd();
const HIST = path.join(ROOT, ".data", "history");
const OUT = path.join(ROOT, ".test-data", "options-runner-multi");
const OOS_SUMMARY = path.join(OUT, "oos-summary.json");
if (MODE === "OOS" && fs.existsSync(OOS_SUMMARY)) {
  console.error(`options-runner-multi: the OOS read already ran (${OOS_SUMMARY}). It is single-shot and will not run again.`);
  process.exit(1);
}
const SPREADS = [0.0035, 0.01, 0.02];
const BASE = 1; // the 1.0% spread drives the detailed tables

const STOCKS: Record<string, string> = {
  RELIANCE: "INE002A01018", HDFCBANK: "INE040A01034", ICICIBANK: "INE090A01021", INFY: "INE009A01021", TCS: "INE467B01029",
  SBIN: "INE062A01020", BHARTIARTL: "INE397D01024", LT: "INE018A01030", AXISBANK: "INE238A01034", BAJFINANCE: "INE296A01032",
};

// 1-minute bars inside the window. Files wholly outside it are not opened; bars outside it are dropped. Zero volume reads as null.
function loadWindow(prefix: string): Candle[] {
  const seen = new Map<string, Candle>();
  for (const f of fs.readdirSync(HIST).sort()) {
    const m = f.match(/_1m_(\d{4}-\d{2}-\d{2})_(\d{4}-\d{2}-\d{2})\.json$/);
    if (!f.startsWith(`${prefix}_1m_`) || !m) continue;
    if (m[2]! < WINDOW.from || m[1]! > WINDOW.to) continue;
    for (const r of JSON.parse(fs.readFileSync(path.join(HIST, f), "utf8")) as Candle[]) {
      const d = istDate(r.timestamp);
      if (d >= WINDOW.from && d <= WINDOW.to) seen.set(r.timestamp, { ...r, volume: r.volume !== null && r.volume > 0 ? r.volume : null });
    }
  }
  return [...seen.values()].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
}

// Session closes by IST day, oldest first.
function sessionCloses(bars: Candle[]): [string, number][] {
  const last = new Map<string, number>();
  for (const b of bars) last.set(istDate(b.timestamp), b.close);
  return [...last.entries()].sort((a, b) => a[0].localeCompare(b[0]));
}

const stepFor = (spot: number) => (spot < 250 ? 2.5 : spot < 500 ? 5 : spot < 1000 ? 10 : spot < 2500 ? 20 : spot < 5000 ? 50 : 100);

function stockModel(symbol: string, closes: [string, number][]): UnderlyingModel {
  const days = closes.map(([d]) => d);
  return {
    id: symbol,
    step: stepFor,
    lot: (spot) => Math.max(1, Math.round(750_000 / spot)),
    vol: (day) => {
      // Closes strictly before `day`: the vol known at the open.
      let end = 0;
      while (end < days.length && days[end]! < day) end++;
      const window = closes.slice(Math.max(0, end - 21), end).map(([, c]) => c);
      const rets = window.slice(1).map((c, i) => Math.log(c / window[i]!));
      if (rets.length < 10) return 0.30;
      const mean = rets.reduce((a, r) => a + r, 0) / rets.length;
      const sd = Math.sqrt(rets.reduce((a, r) => a + (r - mean) ** 2, 0) / (rets.length - 1));
      return Math.min(0.60, Math.max(0.15, sd * Math.sqrt(252)));
    },
    expiry: nseMonthlyExpiryOn,
  };
}

// Overnight gaps above 20%: an unadjusted split or bonus would show here and poison an overnight hold.
function bigGaps(closes: [string, number][], bars: Candle[]): string[] {
  const firstOpen = new Map<string, number>();
  for (const b of bars) if (!firstOpen.has(istDate(b.timestamp))) firstOpen.set(istDate(b.timestamp), b.open);
  const out: string[] = [];
  for (let i = 1; i < closes.length; i++) {
    const open = firstOpen.get(closes[i]![0]);
    if (open !== undefined && Math.abs(open / closes[i - 1]![1] - 1) > 0.2) out.push(closes[i]![0]);
  }
  return out;
}

interface Underlying { name: string; group: "INDEX" | "STOCK"; rule: string; bars: Candle[]; model: UnderlyingModel; gaps: string[] }

const underlyings: Underlying[] = [];
{
  const nifty = loadWindow("NSE_INDEX_Nifty_50");
  underlyings.push({ name: "NIFTY", group: "INDEX", rule: "weekly (Thu in 2022–24)", bars: nifty, model: indexModel("NIFTY"), gaps: [] });
  const bank = loadWindow("NSE_INDEX_Nifty_Bank");
  underlyings.push({
    name: "BANKNIFTY", group: "INDEX", rule: "monthly, last Thu (2026 rule applied)", bars: bank,
    model: { ...indexModel("BANKNIFTY"), expiry: nseMonthlyExpiryOn }, gaps: [],
  });
  for (const [symbol, isin] of MODE === "IS" ? Object.entries(STOCKS) : []) { // stocks dropped after IS (pooled PF 0.77)
    const bars = loadWindow(`NSE_EQ_${isin}`);
    const closes = sessionCloses(bars);
    underlyings.push({ name: symbol, group: "STOCK", rule: "monthly, last Thu", bars, model: stockModel(symbol, closes), gaps: bigGaps(closes, bars) });
  }
}

const lastBarDay = (bars: Candle[]) => (bars.length ? istDate(bars[bars.length - 1]!.timestamp) : "none");
for (const u of underlyings) {
  if (u.bars.length && lastBarDay(u.bars) > WINDOW.to) throw new Error(`${u.name}: a bar after ${WINDOW.to} was loaded`);
}

// Runs: [underlying][spread] -> trades, and the far-DTE refusals at the base spread.
const runs = underlyings.map((u) => SPREADS.map((s) => {
  const gated = { farDte: 0 };
  const trades = replayRunner(u.bars, u.model, "ATM", s, gated);
  return { trades, gated: gated.farDte };
}));

const pct = (v: number | null) => (v === null ? "n/a" : `${(v * 100).toFixed(1)}%`);
const num = (v: number | null, d = 2) => (v === null ? "n/a" : v.toFixed(d));
const exp = (t: OptionTrade[]) => (t.length ? t.reduce((a, x) => a + x.netR, 0) / t.length : null);
const years = ["2022", "2023", "2024"];
if (MODE !== "IS") { writeOos(); process.exit(0); }

const out: string[] = [];
out.push("# Multi-underlying Option Runner: IN-SAMPLE 2022–2024", "");
out.push("RESEARCH ONLY. Modelled premiums (Black-Scholes), not market fills. No 2025–2026 data was read; the OOS check waits for review.", "");
out.push(`Spread for the detailed tables: ${(SPREADS[BASE]! * 100).toFixed(2)}% of premium. Net = after spread and charges. PF in R.`, "");

out.push("## Per underlying", "");
out.push("| Underlying | Expiry rule | Sessions | Trades | Win % | Net PF | Gross PF | Expectancy (net R) | Net R | Far-DTE refused |");
out.push("|---|---|---:|---:|---:|---:|---:|---:|---:|---:|");
const row = (name: string, rule: string, sessions: number | string, t: OptionTrade[], gated: number | string) => {
  const s = summarizeOptionTrades(t);
  return `| ${name} | ${rule} | ${sessions} | ${s.trades} | ${pct(s.winRate)} | ${num(s.pfNet)} | ${num(s.pfGross)} | ${num(exp(t), 3)} | ${num(s.netR)} | ${gated} |`;
};
underlyings.forEach((u, i) => {
  const sessions = new Set(u.bars.map((b) => istDate(b.timestamp))).size;
  out.push(row(u.name, u.rule, sessions, runs[i]![BASE]!.trades, runs[i]![BASE]!.gated));
});
const pooled = (g: "INDEX" | "STOCK" | "ALL") => underlyings.flatMap((u, i) => (g === "ALL" || u.group === g ? runs[i]![BASE]!.trades : []));
const pooledGated = (g: "INDEX" | "STOCK" | "ALL") => underlyings.reduce((a, u, i) => a + (g === "ALL" || u.group === g ? runs[i]![BASE]!.gated : 0), 0);
out.push(row("**Indices pooled**", "", "", pooled("INDEX"), pooledGated("INDEX")));
out.push(row("**Stocks pooled**", "", "", pooled("STOCK"), pooledGated("STOCK")));
out.push(row("**All pooled**", "", "", pooled("ALL"), pooledGated("ALL")));
out.push("| SENSEX | weekly Thu (2026) | — | not run | | | | | | |");
out.push("| FINNIFTY | monthly last Tue (2026) | — | not run | | | | | | |");
out.push("| MIDCPNIFTY | monthly last Tue (2026) | — | not run | | | | | | |");
out.push("", "SENSEX, FINNIFTY, MIDCPNIFTY: no 1-minute history in `.data/history` (SENSEX has daily bars only), so the afternoon runner cannot be replayed on them.", "");

out.push("## By year (net PF / trades / win %)", "");
out.push(`| Underlying | ${years.join(" | ")} |`);
out.push(`|---|${years.map(() => "---:").join("|")}|`);
const yearCells = (t: OptionTrade[]) => years.map((y) => {
  const s = summarizeOptionTrades(t.filter((x) => x.date.startsWith(y)));
  return s.trades ? `${num(s.pfNet)} / ${s.trades} / ${pct(s.winRate)}` : "— / 0";
});
underlyings.forEach((u, i) => out.push(`| ${u.name} | ${yearCells(runs[i]![BASE]!.trades).join(" | ")} |`));
out.push(`| **Indices pooled** | ${yearCells(pooled("INDEX")).join(" | ")} |`);
out.push(`| **Stocks pooled** | ${yearCells(pooled("STOCK")).join(" | ")} |`);
out.push(`| **All pooled** | ${yearCells(pooled("ALL")).join(" | ")} |`, "");

out.push("## Spread sensitivity (net PF, all spreads under the 2.5% mid ceiling)", "");
out.push(`| Underlying | ${SPREADS.map((s) => `${(s * 100).toFixed(2)}%`).join(" | ")} |`);
out.push(`|---|${SPREADS.map(() => "---:").join("|")}|`);
underlyings.forEach((u, i) => out.push(`| ${u.name} | ${SPREADS.map((_, k) => num(summarizeOptionTrades(runs[i]![k]!.trades).pfNet)).join(" | ")} |`));
const pooledAt = (k: number, g: "INDEX" | "STOCK" | "ALL") => underlyings.flatMap((u, i) => (g === "ALL" || u.group === g ? runs[i]![k]!.trades : []));
for (const g of ["INDEX", "STOCK", "ALL"] as const) {
  out.push(`| **${g === "ALL" ? "All" : g === "INDEX" ? "Indices" : "Stocks"} pooled** | ${SPREADS.map((_, k) => num(summarizeOptionTrades(pooledAt(k, g)).pfNet)).join(" | ")} |`);
}
out.push("");

out.push("## Exit reasons (base spread)", "");
const reasons = [...new Set(runs.flatMap((r) => r[BASE]!.trades.map((t) => t.exitReason)))].sort();
out.push(`| Underlying | ${reasons.join(" | ")} |`);
out.push(`|---|${reasons.map(() => "---:").join("|")}|`);
underlyings.forEach((u, i) => out.push(`| ${u.name} | ${reasons.map((r) => runs[i]![BASE]!.trades.filter((t) => t.exitReason === r).length).join(" | ")} |`));
out.push("");

out.push("## Data checks", "");
for (const u of underlyings) {
  out.push(`- ${u.name}: ${u.bars.length.toLocaleString("en-IN")} bars, ${u.bars.length ? istDate(u.bars[0]!.timestamp) : "none"} to ${lastBarDay(u.bars)}; overnight gaps > 20%: ${u.gaps.length ? u.gaps.join(", ") : "none"}`);
}
out.push("- Holiday list (time.ts) starts 2025-08: 2022–2024 holiday-shifted expiries are not moved, and DTE counts treat those holidays as trading days.");
out.push("- A position still open on 2024-12-31 is dropped, not marked (no 2025 bars are read).");
out.push("");

fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, "is-report.md"), out.join("\n"));
fs.writeFileSync(path.join(OUT, "is-summary.json"), JSON.stringify({
  window: WINDOW, spreads: SPREADS, base: SPREADS[BASE],
  underlyings: underlyings.map((u, i) => ({
    name: u.name, group: u.group, rule: u.rule, bars: u.bars.length, gaps: u.gaps,
    bySpread: SPREADS.map((s, k) => ({ spread: s, farDteRefused: runs[i]![k]!.gated, ...summarizeOptionTrades(runs[i]![k]!.trades), expectancyR: exp(runs[i]![k]!.trades) })),
  })),
  notRun: { SENSEX: "daily bars only", FINNIFTY: "no intraday history", MIDCPNIFTY: "no intraday history" },
}, null, 1));
console.log(out.join("\n"));

// The pre-registered OOS read (or its dry run on the IS window): NIFTY, BANKNIFTY and pooled, at every spread, with the verdict.
function writeOos(): void {
  const fmt = (v: number | null, d = 2) => (v === null ? "n/a" : v.toFixed(d));
  const pooledAt = (k: number) => runs.flatMap((r) => r[k]!.trades);
  const rows: { name: string; at: (k: number) => OptionTrade[] }[] = [
    ...underlyings.map((u, i) => ({ name: u.name, at: (k: number) => runs[i]![k]!.trades })),
    { name: "Pooled (NIFTY + BANKNIFTY)", at: pooledAt },
  ];
  const yrs = [...new Set(pooledAt(BASE).map((t) => t.date.slice(0, 4)))].sort();
  const out: string[] = [];
  const title = MODE === "OOS" ? "OOS read 2025-01-01..2026-11-05 (single shot)" : "DRY RUN of the OOS code path on the IN-SAMPLE window 2022–2024 (NOT an OOS read)";
  out.push(`# Option Runner: ${title}`, "");
  out.push("Modelled premiums (Black-Scholes), not market fills. NIFTY weekly (Thu, Tue from 2025-09-01); BANKNIFTY monthly (last Thu, last Tue from 2025-09-01). Holiday shifts from time.ts (its list starts 2025-07). Positions open at the window end are dropped.", "");
  out.push("| Underlying | Spread | Trades | Win % | Net PF | Gross PF | Expectancy (net R) | Net R | Far-DTE refused |", "|---|---:|---:|---:|---:|---:|---:|---:|---:|");
  rows.forEach((r, ri) => SPREADS.forEach((sp, k) => {
    const t = r.at(k), s = summarizeOptionTrades(t);
    const gated = ri < underlyings.length ? runs[ri]![k]!.gated : runs.reduce((a, x) => a + x[k]!.gated, 0);
    out.push(`| ${r.name} | ${(sp * 100).toFixed(2)}% | ${s.trades} | ${pct(s.winRate)} | ${fmt(s.pfNet)} | ${fmt(s.pfGross)} | ${fmt(exp(t), 3)} | ${fmt(s.netR)} | ${gated} |`);
  }));
  out.push("", `## By year (1.0% spread): net PF / trades`, "", `| Underlying | ${yrs.join(" | ")} |`, `|---|${yrs.map(() => "---:").join("|")}|`);
  for (const r of rows) out.push(`| ${r.name} | ${yrs.map((y) => { const s = summarizeOptionTrades(r.at(BASE).filter((t) => t.date.startsWith(y))); return `${fmt(s.pfNet)} / ${s.trades}`; }).join(" | ")} |`);
  const p1 = summarizeOptionTrades(pooledAt(1)), p2 = summarizeOptionTrades(pooledAt(2));
  const checks = [
    { name: "pooled net PF >= 1.25 at 1.0% spread", ok: p1.pfNet !== null && p1.pfNet >= 1.25, value: fmt(p1.pfNet) },
    { name: ">= 30 trades (1.0% spread)", ok: p1.trades >= 30, value: String(p1.trades) },
    { name: "pooled net PF > 1.10 at 2.0% spread", ok: p2.pfNet !== null && p2.pfNet > 1.10, value: fmt(p2.pfNet) },
  ];
  const pass = checks.every((c) => c.ok);
  out.push("", "## Pre-registered bar (pooled)", "", "| Criterion | Value | Met |", "|---|---:|---|", ...checks.map((c) => `| ${c.name} | ${c.value} | ${c.ok ? "yes" : "no"} |`));
  out.push("", `**Verdict: ${pass ? "PASSES the pre-set bar" : "HOLD / DO NOT PROMOTE"}**${MODE === "DRY_RUN" ? " (dry run on IS data: not a verdict)" : ""}`);
  const prefix = MODE === "OOS" ? "oos" : "dry-run-oos";
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, `${prefix}-report.md`), out.join("\n"));
  fs.writeFileSync(path.join(OUT, `${prefix}-summary.json`), JSON.stringify({
    mode: MODE, window: WINDOW, ranAt: new Date().toISOString(), checks, pass,
    rows: rows.map((r) => ({ name: r.name, bySpread: SPREADS.map((sp, k) => ({ spread: sp, ...summarizeOptionTrades(r.at(k)), expectancyR: exp(r.at(k)) })) })),
  }, null, 1));
  console.log(out.join("\n"));
}
