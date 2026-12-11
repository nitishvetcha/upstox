// IS-only check of the 5m Candle Lab VIX gate (block when India VIX > 18). RESEARCH ONLY.
// Reads 2022–2024 index 1m bars and the 2022–2024 daily VIX file. The one 1m file that runs past 2024-12-31 is skipped,
// so no 2025–2026 bar is read. Dec 28–31, 2024 is therefore not replayed (4 IS sessions); the baseline may differ from
// REPORT-lab.md's 68 trades for that reason.
// Keep rule (same as lab-sprint.ts): a gate is kept only if it raises IS net PF and keeps at least half of IS trades.
// Run: node --import tsx scripts/research/vix-gate-is-check.ts
import * as fs from "node:fs";
import * as path from "node:path";
import { replayIndexLane, SPREAD_LIQUID, type IndexId, type OptionTrade } from "../../src/lib/lab/optionReplay.ts";
import { istDate, istMinute, resampleSessions } from "../../src/lib/lab/bars.ts";
import { candleRegimeReject, CANDLE_VIX_MAX } from "../../src/lib/lab/candleRegime.ts";
import type { Candle } from "../../src/lib/types.ts";

const ROOT = process.cwd();
const HIST = path.join(ROOT, ".data", "history");
const VIX_FILE = path.join(ROOT, ".data", "history-vix", "NSE_INDEX_India_VIX_1d_2022-01-01_2024-12-31.json");
const OUT = path.join(ROOT, ".test-data", "strategy-sprint", "lab");
const IS_FROM = "2022-01-01";
const IS_TO = "2024-12-31";

// "NSE_INDEX_Nifty_50_1m_2022-01-01_2022-01-28.json" → keep only files whose end date is on or before IS_TO.
function isFiles(stem: string): string[] {
  return fs.readdirSync(HIST)
    .filter((f) => f.startsWith(`NSE_INDEX_${stem}_1m_`))
    .filter((f) => f.split("_1m_")[1]!.replace(".json", "").split("_")[1]! <= IS_TO)
    .sort();
}

function loadMinuteBars(files: string[]): Candle[] {
  const byTime = new Map<number, Candle>();
  for (const file of files) {
    for (const c of JSON.parse(fs.readFileSync(path.join(HIST, file), "utf8")) as Candle[]) {
      const t = Date.parse(c.timestamp);
      const d = istDate(c.timestamp);
      if (Number.isFinite(t) && d >= IS_FROM && d <= IS_TO && Number.isFinite(c.open) && Number.isFinite(c.close)) byTime.set(t, c);
    }
  }
  // Same normalisation as lab-sprint.ts: the replay expects volume null for index bars (zero volume otherwise yields no trades).
  return [...byTime.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => ({ ...c, volume: c.volume ? c.volume : null }));
}

// Daily VIX: the day's open (known by the 09:15 open, before any 09:30+ entry) is the primary read. The prior close is a sensitivity.
const vixRows = JSON.parse(fs.readFileSync(VIX_FILE, "utf8")) as { date: string; open: number; close: number }[];
const vixOpen = new Map(vixRows.map((r) => [r.date, r.open]));
const vixPrevClose = new Map<string, number>();
for (let i = 1; i < vixRows.length; i++) vixPrevClose.set(vixRows[i]!.date, vixRows[i - 1]!.close);

interface Row { index: IndexId; date: string; minute: number; netR: number; grossR: number; expiryDay: boolean; vixOpen: number | null; vixPrev: number | null }

function indexRows(): Row[] {
  const out: Row[] = [];
  for (const [index, stem] of [["NIFTY", "Nifty_50"], ["BANKNIFTY", "Nifty_Bank"]] as const) {
    const bars = loadMinuteBars(isFiles(stem));
    const trades = replayIndexLane("lab-candle-5m", bars, index, "ATM", true, SPREAD_LIQUID) as OptionTrade[];
    for (const t of trades) {
      if (t.date < IS_FROM || t.date > IS_TO) continue;
      out.push({
        index, date: t.date, minute: istMinute(t.signalTime), netR: t.netR, grossR: t.grossR, expiryDay: t.expiry === t.date,
        vixOpen: vixOpen.get(t.date) ?? null, vixPrev: vixPrevClose.get(t.date) ?? null,
      });
    }
  }
  return out;
}

interface M { n: number; pfNet: number | null; pfGross: number | null; expR: number | null; sumR: number }
function metrics(list: Row[]): M {
  const pf = (key: "netR" | "grossR") => {
    const w = list.filter((r) => r[key] > 0).reduce((a, r) => a + r[key], 0);
    const l = -list.filter((r) => r[key] < 0).reduce((a, r) => a + r[key], 0);
    return l > 0 ? w / l : null;
  };
  const sumR = list.reduce((a, r) => a + r.netR, 0);
  return { n: list.length, pfNet: pf("netR"), pfGross: pf("grossR"), expR: list.length ? sumR / list.length : null, sumR };
}
const f2 = (x: number | null) => (x === null ? "n/a" : x.toFixed(2));
const HEAD = "| Gate set | IS trades kept | PF net | PF gross | Expectancy R (net) | Sum net R | Kept PF net vs base |\n|---|---|---|---|---|---|---|";

// VIX-only gate: the same rule as candleRegimeReject's vix_gate branch.
const vixOnly = (r: Row, vix: number | null) => !(vix !== null && vix > CANDLE_VIX_MAX);
// Shipped stack: the exact candleRegimeReject used by the collector (VIX, midday, expiry-morning).
const stack = (r: Row, vix: number | null) => candleRegimeReject({ minute: r.minute, vix, isExpiryDay: r.expiryDay }) === null;
const stackNoVix = (r: Row) => candleRegimeReject({ minute: r.minute, vix: null, isExpiryDay: r.expiryDay }) === null;

function main() {
  const rows = indexRows();
  const base = metrics(rows);
  const line = (label: string, list: Row[]) => {
    const m = metrics(list);
    return `| ${label} | ${m.n} / ${base.n} | ${f2(m.pfNet)} | ${f2(m.pfGross)} | ${f2(m.expR)} | ${m.sumR.toFixed(2)} | ${f2(m.pfNet)} vs ${f2(base.pfNet)} |`;
  };
  const kept = (keep: (r: Row) => boolean) => rows.filter(keep);

  const vixOpenBlocked = rows.filter((r) => r.vixOpen !== null && r.vixOpen > CANDLE_VIX_MAX);
  const vixPrevBlocked = rows.filter((r) => r.vixPrev !== null && r.vixPrev > CANDLE_VIX_MAX);
  const vixMissing = rows.filter((r) => r.vixOpen === null).length;

  const gateVixOpen = kept((r) => vixOnly(r, r.vixOpen));
  const gateVixPrev = kept((r) => vixOnly(r, r.vixPrev));
  const stackOpen = kept((r) => stack(r, r.vixOpen));
  const stackNoVixRows = kept((r) => stackNoVix(r));

  // Keep rule on the VIX gate alone (primary read).
  const mBase = metrics(rows), mVix = metrics(gateVixOpen);
  const improves = mVix.pfNet !== null && mBase.pfNet !== null && mVix.pfNet > mBase.pfNet && gateVixOpen.length >= 0.5 * rows.length;
  const decision = improves
    ? "KEEP the VIX gate: it raises IS net PF and keeps at least half of IS trades."
    : "REMOVE the VIX gate: it does not raise IS net PF under the keep rule. Revert the VIX check in candleRegime.ts and the collector so valid signals are not blocked by an unproven rule.";

  const report = [
    "# 5m Candle Lab VIX gate: IS 2022–2024 check",
    "",
    `Rule under test: block new entries when India VIX > ${CANDLE_VIX_MAX} (fail-open when VIX is unknown).`,
    `IS trades replayed: ${base.n} (NIFTY + BANKNIFTY, modelled ATM premium, ${(SPREAD_LIQUID * 100).toFixed(2)}% spread). Dec 28–31 2024 not replayed (see script header).`,
    `IS days with VIX open > ${CANDLE_VIX_MAX}: ${new Set(vixOpenBlocked.map((r) => r.index + r.date)).size} index-days. Trades that would be blocked: ${vixOpenBlocked.length}. IS trades with no VIX reading: ${vixMissing}.`,
    "",
    HEAD,
    line("Baseline, no gate", rows),
    line(`VIX > ${CANDLE_VIX_MAX} gate only (day open VIX, primary)`, gateVixOpen),
    line(`VIX > ${CANDLE_VIX_MAX} gate only (prior close VIX, sensitivity)`, gateVixPrev),
    line("Midday 11:00–12:30 + expiry-morning, no VIX gate", stackNoVixRows),
    line("Shipped stack: VIX + midday + expiry-morning (day open VIX)", stackOpen),
    "",
    `Trades blocked by the VIX gate, IS: ${rows.length - gateVixOpen.length} (open VIX), ${rows.length - gateVixPrev.length} (prior close VIX).`,
    `Net R of the trades the VIX gate would block: ${metrics(vixOpenBlocked).sumR.toFixed(2)} R over ${vixOpenBlocked.length} trades (open VIX). Negative means the gate would have removed losers.`,
    "",
    `Decision (keep rule applied to the VIX gate alone, open VIX): ${decision}`,
    "",
  ].join("\n");

  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, "vix-gate-IS.md"), report);
  console.log(report);
}

main();
