// Corporate-action verifier for our universe: splits, face-value splits and bonuses from NSE's corporate-action records.
// Each event gets a price factor from its subject line, then a test against the daily series:
//   the open on the ex-date versus the prior close. If the stored series is RAW, the step matches the factor.
//   If the series is ALREADY ADJUSTED, there is no step (ratio about 1.0).
// Only events whose step matches their factor get verdict VERIFIED, and only those are applied by adjustDailyBackward.
// Events where the factor is too close to 1 to tell a step from normal overnight noise are marked UNDECIDED, not verified.
// Demergers, rights and buybacks are listed as UNHANDLED. They have no clean price factor in this data.
//
// Inputs: .research-data/nse-bhavcopy-2026-11-06/corporate-actions/{year}.json (NSE records, 2019–2026)
//         .research-data/upstox-daily-universe-verified-2026-11-08/series/NSE_EQ_<ISIN>__1d.json (daily bars)
// Output: .research-data/corporate-actions-verified.json (gitignored)
//
// Run from web/: node --import tsx scripts/data/fetch-corporate-actions.ts
import * as fs from "node:fs";
import * as path from "node:path";
import { ALL_LIQUID_CONSTITUENTS } from "../../src/lib/services/breadthConstituents.generated.ts";
import { LAB_STOCK_UNIVERSE } from "../../src/lib/lab/stockUniverse.ts";

const ROOT = process.cwd();
const RES = path.join(ROOT, ".research-data");
const CA_DIR = path.join(RES, "nse-bhavcopy-2026-11-06", "corporate-actions");
const SERIES_DIR = path.join(RES, "upstox-daily-universe-verified-2026-11-08", "series");
const OUT = path.join(RES, "corporate-actions-verified.json");
const DECIDABLE_MIN = 0.15; // |1 - factor| below this cannot be told apart from an overnight gap
const MONTHS: Record<string, string> = { Jan: "01", Feb: "02", Mar: "03", Apr: "04", May: "05", Jun: "06", Jul: "07", Aug: "08", Sep: "09", Oct: "10", Nov: "11", Dec: "12" };

type Verdict = "VERIFIED" | "ALREADY_ADJUSTED" | "UNDECIDED" | "CONTRADICTED" | "UNHANDLED" | "NO_SERIES" | "NO_PRIOR_BAR";
interface Raw { symbol: string; isin: string; exDate: string; subject: string; series: string }
interface Bar { date: string; open: number; close: number }

const toIso = (d: string) => {
  const m = /^(\d{2})-([A-Za-z]{3})-(\d{4})$/.exec(d.trim());
  return m && MONTHS[m[2]!] ? `${m[3]}-${MONTHS[m[2]!]}-${m[1]}` : null;
};

// Factor from the subject. Bonus a:b (a new for b held) gives b/(a+b). Face-value split from F to T gives T/F.
function factorOf(subject: string): { kind: "split" | "bonus"; factor: number } | null {
  const s = subject.replace(/\s+/g, " ").trim();
  // Bonus a:b. Debenture bonuses ("Bonus 1 Debenture for 1 share") have no a:b ratio and are not matched.
  const bonus = /Bon(?:us)?\s*-?\s*(\d+)\s*:\s*(\d+)/i.exec(s);
  if (bonus && !/Deb/i.test(s)) {
    const a = Number(bonus[1]), b = Number(bonus[2]);
    if (a > 0 && b > 0) return { kind: "bonus", factor: b / (a + b) };
  }
  // Face-value split: the old face value then the new one. NSE writes the new value as "Rs" or "Re" (one rupee).
  if (/Split|Splt|Sub-?\s*Div/i.test(s)) {
    const vals = [...s.matchAll(/R[se]\.?\s*(\d+(?:\.\d+)?)/gi)].map((m) => Number(m[1]));
    if (vals.length >= 2 && vals[0]! > 0 && vals[1]! > 0 && !/Rights|Div-/i.test(s)) return { kind: "split", factor: vals[1]! / vals[0]! };
  }
  return null;
}

function loadBars(isin: string): Bar[] | null {
  const f = path.join(SERIES_DIR, `NSE_EQ_${isin}__1d.json`);
  if (!fs.existsSync(f)) return null;
  const doc = JSON.parse(fs.readFileSync(f, "utf8")) as { bars: [string, number, number, number, number, number][] };
  return doc.bars.map((r) => ({ date: r[0].slice(0, 10), open: r[1], close: r[4] })).sort((a, b) => a.date.localeCompare(b.date));
}

function main() {
  const universe = new Set<string>([...ALL_LIQUID_CONSTITUENTS.map((c) => c.symbol), ...LAB_STOCK_UNIVERSE.map((u) => u.symbol)]);
  const raws: Raw[] = [];
  for (const file of fs.readdirSync(CA_DIR).filter((f) => /^\d{4}\.json$/.test(f)).sort()) {
    const rows = JSON.parse(fs.readFileSync(path.join(CA_DIR, file), "utf8")) as Record<string, string>[];
    for (const r of rows) {
      if (!universe.has(r.symbol ?? "")) continue;
      raws.push({ symbol: r.symbol!, isin: r.isin ?? "", exDate: r.exDate ?? "", subject: r.subject ?? "", series: r.series ?? "" });
    }
  }
  const seen = new Set<string>();
  const events: Record<string, unknown>[] = [];
  const counts: Record<string, number> = {};
  for (const r of raws) {
    const iso = toIso(r.exDate);
    if (!iso || r.series !== "EQ") continue;
    const key = `${r.symbol}|${iso}|${r.subject}`;
    if (seen.has(key)) continue; // duplicate rows exist in the NSE files
    seen.add(key);
    const fac = factorOf(r.subject);
    const base = { symbol: r.symbol, isin: r.isin, exDate: iso, subject: r.subject.trim() };
    let verdict: Verdict;
    let detail: Record<string, unknown> = {};
    if (!fac) {
      verdict = /split|bonus/i.test(r.subject) ? "UNHANDLED" : "UNHANDLED";
      events.push({ ...base, kind: "other", factor: null, verdict });
      counts[verdict] = (counts[verdict] ?? 0) + 1;
      continue;
    }
    const bars = loadBars(r.isin);
    if (!bars) {
      verdict = "NO_SERIES";
    } else {
      const i = bars.findIndex((b) => b.date === iso);
      if (i <= 0) {
        verdict = i === 0 ? "NO_PRIOR_BAR" : "NO_SERIES";
      } else {
        const prevClose = bars[i - 1]!.close, exOpen = bars[i]!.open;
        const observed = exOpen / prevClose;
        detail = { prevClose, exOpen, observed: Math.round(observed * 10000) / 10000 };
        if (Math.abs(1 - fac.factor) < DECIDABLE_MIN) verdict = "UNDECIDED";
        else if (Math.abs(observed - fac.factor) <= 0.5 * Math.abs(1 - fac.factor)) verdict = "VERIFIED";
        else if (Math.abs(observed - 1) <= 0.5 * Math.abs(1 - fac.factor)) verdict = "ALREADY_ADJUSTED";
        else verdict = "CONTRADICTED";
      }
    }
    events.push({ ...base, kind: fac.kind, factor: Math.round(fac.factor * 1e6) / 1e6, verdict, ...detail });
    counts[verdict] = (counts[verdict] ?? 0) + 1;
  }

  const verifiedOnly = events.filter((e) => e.verdict === "VERIFIED");
  const doc = {
    generatedAt: new Date().toISOString(),
    rule: "VERIFIED only when the ex-date open/prior-close step matches the factor within half the expected move. adjustDailyBackward applies only VERIFIED rows.",
    decidableMinMove: DECIDABLE_MIN,
    counts,
    appliedFactorCount: verifiedOnly.length,
    // adjustDailyBackward reads symbol, exDate (YYYY-MM-DD), factor and verdict. Other fields are for audit.
    events,
  };
  fs.writeFileSync(OUT, JSON.stringify(doc, null, 1));
  console.log(`corporate actions for universe: ${events.length} events`, counts);
  console.log(`applied (VERIFIED) factors: ${verifiedOnly.length}`);
  for (const e of verifiedOnly.slice(0, 20)) console.log(`  ${e.symbol} ${e.exDate} factor ${e.factor} observed ${e.observed}`);
}

main();
