// Option Runner, IN-SAMPLE diagnostic (2022-01-01..2024-12-31) for SENSEX, FINNIFTY and MIDCPNIFTY. RESEARCH ONLY.
// Reads .data/history (1m bars) and writes .test-data/options-runner-new-indices/. Nothing after 2024-12-31 is read: the
// bar files are chosen by name against the window, and a bar after the window throws.
//
// HYPOTHESIS (written before the run): the afternoon option runner, with the rules it uses on NIFTY and BANKNIFTY in-sample,
// has positive net expectancy at the 1.0% spread on each of these three indices. Refuted if net PF <= 1.0 at 1.0% on an index.
//
// Expiry and lot calendars (user-specified, 2022–2024 only; no other calendar is used):
//   FINNIFTY    weekly Tuesday to 2024-11-19; monthly last Tuesday from then (2024-11-26, 2024-12-31).
//               Lot 40 up to 2024-07-30, 25 from 2024-08-06. 2024-07-31..2024-08-05 is not covered: no entry there.
//   MIDCPNIFTY  weekly Wednesday to 2023-08-16; weekly Monday 2023-08-17..2024-11-18; monthly last Monday from then.
//               Lot 75 up to 2024-07-29, 50 from 2024-08-05. 2024-07-30..2024-08-04 is not covered: no entry there.
//   SENSEX      BSE relaunch 2023-05-15: weekly Friday (monthly last Friday, also a Friday). Lot 10. No entry before 2023-05-15.
// Holidays move an expiry back to the last regular session (time.ts). Strike steps: FINNIFTY 50, MIDCPNIFTY 25, SENSEX 100
// (contractMaster.ts). Premiums: Black-Scholes at 13% flat vol, the NIFTY assumption, with no per-index calibration.
//
// Volume gate: the replay's far-expiry gate (DTE > 5 needs RVOL >= 1.8x) fails closed when volume is unknown. No futures
// volume history is on disk, so every DTE > 5 signal is refused and counted. The report says so.
import fs from "node:fs";
import path from "node:path";
import {
  replayRunner, summarizeOptionTrades, type OptionTrade, type UnderlyingModel,
} from "../../src/lib/lab/optionReplay.ts";
import { istDate } from "../../src/lib/lab/bars.ts";
import { isRegularSession } from "../../src/lib/time.ts";
import type { Candle } from "../../src/lib/types.ts";

const WINDOW = { from: "2022-01-01", to: "2024-12-31" };
const ROOT = process.cwd();
const HIST = path.join(ROOT, ".data", "history");
const OUT = path.join(ROOT, ".test-data", "options-runner-new-indices");
const SPREADS = [0.0035, 0.01, 0.02];
const BASE = 1;
const FLAT_VOL = 0.13;

const addDays = (ymd: string, n: number) => new Date(Date.parse(`${ymd}T12:00:00+05:30`) + n * 86_400_000).toISOString().slice(0, 10);
const dow = (ymd: string) => new Date(Date.parse(`${ymd}T12:00:00+05:30`)).getUTCDay();
const isLastWeekdayOfMonth = (ymd: string, d: number) => dow(ymd) === d && addDays(ymd, 7).slice(5, 7) !== ymd.slice(5, 7);

// First nominal expiry on or after `day`, moved back to a regular session across holidays.
function nextExpiry(day: string, isNominal: (ymd: string) => boolean, label: string): string {
  for (let k = 0; k <= 62; k++) {
    const nominal = addDays(day, k);
    if (!isNominal(nominal)) continue;
    let actual = nominal;
    while (!isRegularSession(actual)) actual = addDays(actual, -1);
    if (actual >= day) return actual;
  }
  throw new Error(`no ${label} expiry within 62 days of ${day}`);
}

export const finniftyExpiry = (day: string) => nextExpiry(day, (y) => (y <= "2024-11-19" ? dow(y) === 2 : isLastWeekdayOfMonth(y, 2)), "FINNIFTY");
export const midcpExpiry = (day: string) => nextExpiry(day, (y) => (y <= "2023-08-16" ? dow(y) === 3 : y <= "2024-11-18" ? dow(y) === 1 : isLastWeekdayOfMonth(y, 1)), "MIDCPNIFTY");
export const sensexExpiry = (day: string) => nextExpiry(day, (y) => dow(y) === 5, "SENSEX");

export function finniftyLot(day: string): number | undefined {
  if (day <= "2024-07-30") return 40;
  if (day >= "2024-08-06") return 25;
  return undefined;
}
export function midcpLot(day: string): number | undefined {
  if (day <= "2024-07-29") return 75;
  if (day >= "2024-08-05") return 50;
  return undefined;
}
export const sensexLot = (day: string): number | undefined => (day >= "2023-05-15" ? 10 : undefined);

function modelFor(id: string, step: number, expiry: (d: string) => string, lot: (d: string) => number | undefined): UnderlyingModel {
  return {
    id,
    step: () => step,
    lot: (_spot, day) => (day ? lot(day) ?? 0 : 0),
    vol: () => FLAT_VOL,
    expiry,
    entryAllowed: (day) => lot(day) !== undefined,
  };
}

// 1-minute bars inside the window, from the backfilled files only. Zero or missing volume reads as null.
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
  const bars = [...seen.values()].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  if (bars.length && istDate(bars[bars.length - 1]!.timestamp) > WINDOW.to) throw new Error(`${prefix}: a bar after ${WINDOW.to} was loaded`);
  return bars;
}

interface Spec { name: string; prefix: string; model: UnderlyingModel; rule: string }
export const SPECS: Spec[] = [
  { name: "FINNIFTY", prefix: "NSE_INDEX_Nifty_Fin_Service", model: modelFor("FINNIFTY", 50, finniftyExpiry, finniftyLot), rule: "weekly Tue → monthly last Tue (2024-11)" },
  { name: "MIDCPNIFTY", prefix: "NSE_INDEX_NIFTY_MID_SELECT", model: modelFor("MIDCPNIFTY", 25, midcpExpiry, midcpLot), rule: "weekly Wed → weekly Mon (2023-08) → monthly last Mon (2024-11)" },
  { name: "SENSEX", prefix: "BSE_INDEX_SENSEX", model: modelFor("SENSEX", 100, sensexExpiry, sensexLot), rule: "weekly Fri from 2023-05-15" },
];

export function maxDrawdownR(trades: OptionTrade[]): number {
  let equity = 0, peak = 0, worst = 0;
  for (const t of [...trades].sort((a, b) => Date.parse(a.signalTime) - Date.parse(b.signalTime))) {
    equity += t.netR;
    peak = Math.max(peak, equity);
    worst = Math.min(worst, equity - peak);
  }
  return Math.round(worst * 100) / 100;
}

const pct = (v: number | null) => (v === null ? "n/a" : `${(v * 100).toFixed(1)}%`);
const num = (v: number | null, d = 2) => (v === null ? "n/a" : v.toFixed(d));

function main(): void {
  const results = SPECS.map((spec) => {
    const bars = loadWindow(spec.prefix);
    return SPREADS.map((sp) => {
      const gated = { farDte: 0, unspecified: 0 };
      const trades = replayRunner(bars, spec.model, "ATM", sp, gated);
      return { trades, gated, bars: bars.length };
    });
  });

  const out: string[] = [];
  out.push("# Option Runner, IN-SAMPLE 2022–2024: SENSEX, FINNIFTY, MIDCPNIFTY", "");
  out.push("RESEARCH ONLY. Modelled premiums (Black-Scholes, flat 13% vol), not market fills. No 2025–2026 data was read.", "");
  out.push("Hypothesis: positive net expectancy at 1.0% spread on each index. Refuted if net PF <= 1.0 at 1.0%.", "");
  out.push("## Per index (1.0% spread for the detailed columns)", "");
  out.push("| Index | Rule | Trades | Win % | Gross PF | Net PF 0.35% | Net PF 1.0% | Net PF 2.0% | Expectancy (net R, 1.0%) | Max DD R (1.0%) | Far-DTE refused | No-lot refused |");
  out.push("|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
  SPECS.forEach((spec, i) => {
    const at = (k: number) => results[i]![k]!;
    const base = at(BASE);
    const s = summarizeOptionTrades(base.trades);
    const exp = base.trades.length ? base.trades.reduce((a, t) => a + t.netR, 0) / base.trades.length : null;
    out.push(`| ${spec.name} | ${spec.rule} | ${s.trades} | ${pct(s.winRate)} | ${num(s.pfGross)} | ${num(summarizeOptionTrades(at(0).trades).pfNet)} | ${num(s.pfNet)} | ${num(summarizeOptionTrades(at(2).trades).pfNet)} | ${num(exp, 3)} | ${num(maxDrawdownR(base.trades))} | ${base.gated.farDte} | ${base.gated.unspecified} |`);
  });
  out.push("", "## Verdict against the hypothesis (1.0% spread)", "");
  SPECS.forEach((spec, i) => {
    const pf = summarizeOptionTrades(results[i]![BASE]!.trades).pfNet;
    const verdict = pf === null ? "NO TRADES: cannot judge" : pf > 1 ? "consistent with hypothesis (in-sample only)" : "REFUTED at 1.0%";
    out.push(`- ${spec.name}: net PF ${num(pf)}. ${verdict}.`);
  });
  out.push("", "## Data checks", "");
  SPECS.forEach((spec, i) => out.push(`- ${spec.name}: ${results[i]![BASE]!.bars.toLocaleString("en-IN")} 1m bars in window`));
  out.push("- Holiday list in time.ts starts 2025-07: 2022–2024 DTE counts and holiday expiry shifts use that list, so they can be off by a day around holidays before then.");
  out.push("- Positions open at 2024-12-31 are dropped, not marked.");
  out.push("- Expiry and lot calendars are the user-specified ones above, not verified against exchange circulars.", "");

  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, "is-report.md"), out.join("\n"));
  fs.writeFileSync(path.join(OUT, "is-summary.json"), JSON.stringify({
    window: WINDOW, spreads: SPREADS, hypothesis: "positive net expectancy at 1.0%",
    indices: SPECS.map((spec, i) => ({
      name: spec.name, rule: spec.rule,
      bySpread: SPREADS.map((sp, k) => ({ spread: sp, farDteRefused: results[i]![k]!.gated.farDte, noLotRefused: results[i]![k]!.gated.unspecified, ...summarizeOptionTrades(results[i]![k]!.trades), expectancyR: results[i]![k]!.trades.length ? results[i]![k]!.trades.reduce((a, t) => a + t.netR, 0) / results[i]![k]!.trades.length : null, maxDrawdownR: maxDrawdownR(results[i]![k]!.trades) })),
    })),
  }, null, 1));
  console.log(out.join("\n"));
}

if (process.argv[1]?.endsWith("options-runner-new-indices.ts")) main();
