// AMFI sync for the mutual fund watchlist: NAVAll (codes, ISINs, Direct and Regular twins) and the monthly TER disclosure.
// Writes .research-data/mf-ter.json, which holdingsFeed.ts reads for the Direct vs Regular drag.
// Sources (public, no login):
//   https://www.amfiindia.com/spages/navall.txt            (redirects to portal.amfiindia.com; 8-column ';' format)
//   https://portal.amfiindia.com/DownloadSchemeData_Po.aspx?mf=0  (scheme master CSV, used to cross-check ISINs)
//   https://www.amfiindia.com/ter-of-mf-schemes            (page; its JSON API gives the monthly TER rows per AMC, 100 a page)
// Politeness: one request at a time, a 300 ms gap, and a longer back-off when AMFI answers 429. A fund whose TER cannot be
// matched is left out and listed.
//
// Run from web/: node --import tsx scripts/data/fetch-amfi-ter.ts
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { parseNavAll, normalizeSchemeName, pickTerForScheme, type NavRow, type TerRow } from "../../src/lib/dataFeeds/amfi.ts";
import { splitCsvLine } from "../../src/lib/dataFeeds/amcHoldings.ts";
import { MF_WATCHLIST } from "../../src/lib/mutualFunds/schemes.ts";

const OUT = path.join(process.cwd(), ".research-data", "mf-ter.json");
const BASE = "https://www.amfiindia.com";
const TER_PAGE = `${BASE}/ter-of-mf-schemes`;
const UA = "Mozilla/5.0";
const ISIN = /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/;
const PAGE_SIZE = 100; // the TER API ignores larger page sizes
const MONTHS_TO_TRY = 3; // newest first; a scheme missing from all three is reported, not guessed
// The TER page names AMCs by its own labels; each watchlist fund is matched to its AMC by the whole-word brand at the start of its name.
const AMC_BRAND: [string, string][] = [
  ["Parag Parikh", "PPFAS"], ["ICICI Prudential", "ICICI Prudential"], ["Nippon India", "Nippon India"], ["UTI", "UTI"],
  ["HDFC", "HDFC"], ["HSBC", "HSBC"], ["Baroda", "Baroda"], ["Kotak", "Kotak"], ["SBI", "SBI"],
];

const sleep = (secs: number) => execFileSync("sleep", [String(secs)]);

// Plain curl for every request: Node's fetch has hung against these hosts from this machine. Returns the body, or null on failure.
function get(url: string, referer?: string): string | null {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const args = ["-s", "-L", "-m", "90", "-A", UA];
      if (referer) args.push("-H", `Referer: ${referer}`);
      const out = execFileSync("curl", [...args, url], { maxBuffer: 200 * 1024 * 1024 }).toString();
      if (out.length > 0) return out;
    } catch {
      // retry below
    }
    if (attempt < 3) sleep(attempt);
  }
  return null;
}

// Growth, or Cumulative (AMFI's label for the no-payout option, e.g. ICICI Pru Nifty 50 Direct, which has no separate Growth code).
// IDCW, Dividend, Bonus and similar payout options are not the watchlist's scheme.
const isGrowth = (option: string): boolean => /growth|cumulative/i.test(option) && !/idcw|dividend|bonus/i.test(option);
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Every TER row for one AMC and month. Stops early once each wanted scheme name has a row. A 429 or non-JSON reply is retried
// after a longer pause. complete is false when a page could not be read, so a missing scheme is not taken as absent.
function terRows(amcId: string, month: string, wanted: Set<string>): { rows: TerRow[]; complete: boolean } {
  const out: TerRow[] = [];
  let total = Infinity;
  let complete = true;
  for (let page = 1; out.length < total && page <= 500; page++) {
    let j: { data: TerRow[]; meta: { total: number } } | null = null;
    for (let attempt = 1; attempt <= 5 && j === null; attempt++) {
      sleep(attempt === 1 ? 1 : 10 * attempt);
      const body = get(`${BASE}/api/populate-te-rdata-revised?MF_ID=${amcId}&Month=${month}&strCat=-1&strType=-1&page=${page}&pageSize=${PAGE_SIZE}`, TER_PAGE);
      try {
        const parsed = body ? (JSON.parse(body) as { data?: TerRow[]; meta?: { total: number } }) : null;
        j = parsed && Array.isArray(parsed.data) && parsed.meta ? { data: parsed.data, meta: parsed.meta } : null;
      } catch {
        j = null; // an HTML 429 page or an error page: back off and retry
      }
    }
    if (j === null) {
      complete = false;
      console.log(`  page ${page} for AMC ${amcId}, month ${month} could not be read after retries`);
      break;
    }
    total = j.meta.total;
    if (j.data.length === 0) break;
    out.push(...j.data);
    if (wanted.size > 0 && [...wanted].every((n) => out.some((r) => normalizeSchemeName(r.Scheme_Name) === n))) break;
  }
  return { rows: out, complete };
}

function main() {
  const navText = get(`${BASE}/spages/navall.txt`);
  if (!navText) throw new Error("NAVAll.txt could not be fetched; nothing written");
  const { rows: nav, skipped } = parseNavAll(navText);
  console.log(`NAVAll: ${nav.length} schemes parsed, ${skipped} lines skipped as malformed`);

  const master = get("https://portal.amfiindia.com/DownloadSchemeData_Po.aspx?mf=0");
  const masterIsin = new Map<number, string>();
  if (master) {
    for (const line of master.split(/\r?\n/).slice(1)) {
      const f = splitCsvLine(line);
      const code = Number(f[1]);
      const isin = f.find((x) => ISIN.test(x ?? ""));
      if (Number.isInteger(code) && isin) masterIsin.set(code, isin);
    }
    console.log(`scheme master: ${masterIsin.size} codes with an ISIN`);
  } else {
    console.log("scheme master: not fetched; ISINs come from NAVAll alone");
  }

  // The TER page carries its AMC list and financial years in its HTML; the rows come from its JSON API.
  const pageText = (get(TER_PAGE) ?? "").replace(/\\"/g, '"');
  const amcs = [...pageText.matchAll(/"mfId":"(\d+)","mfName":"([^"]+)"/g)].map((m) => ({ id: m[1]!, name: m[2]! }));
  const fy = [...pageText.matchAll(/"TER_Year":"(\d{4}-\d{4})"/g)].map((m) => m[1]!)[0];
  if (amcs.length === 0 || !fy) throw new Error("TER page layout not recognised (no AMC list or financial year); nothing written");
  const monthsJson = get(`${BASE}/api/populate-ter-month?year=${fy}`, TER_PAGE);
  const months = ((JSON.parse(monthsJson ?? "[]") as { MonthNumber: string }[]) ?? []).map((m) => m.MonthNumber);
  console.log(`TER: financial year ${fy}, ${months.length} months, ${amcs.length} AMCs on the page`);

  // Each watchlist fund: its NAV row, ISIN and Regular twin. Funds are grouped by AMC so each AMC's pages are read once.
  type Entry = { code: number; name: string; isin: string | null; regularCode: number | null; key: string };
  const report: string[] = [];
  const byAmc = new Map<string, { amc: { id: string; name: string }; entries: Entry[] }>();
  for (const w of MF_WATCHLIST) {
    const direct = nav.find((r: NavRow) => r.code === w.code);
    if (!direct) {
      report.push(`${w.code} ${w.name}: not in NAVAll (code retired or renamed)`);
      continue;
    }
    // The watchlist code must be a Direct Growth scheme in NAVAll. Rows for IDCW, Dividend, Bonus and Regular are excluded.
    if (direct.plan !== "DIRECT" || !isGrowth(direct.option)) {
      report.push(`${w.code} ${direct.name}: NAVAll shows ${direct.plan} ${direct.option}, not Direct Growth`);
      continue;
    }
    const fromMaster = masterIsin.get(w.code);
    const mismatch = direct.isinGrowth && fromMaster && direct.isinGrowth !== fromMaster;
    const isin = mismatch ? null : direct.isinGrowth ?? fromMaster ?? null;
    // Regular twin: same scheme name, Regular plan, Growth option. Ambiguous or missing twins leave regularSchemeCode null.
    const twins = nav.filter((r) => r.plan === "REGULAR" && r.name === direct.name && isGrowth(r.option));
    const brand = AMC_BRAND.find(([b]) => new RegExp(`^${escapeRe(b)}`, "i").test(w.name))?.[1];
    const brandRe = brand ? new RegExp(`\\b${escapeRe(brand)}\\b`, "i") : null;
    const amc = brandRe ? amcs.find((a) => brandRe.test(a.name)) : undefined;
    if (!amc) {
      report.push(`${w.code} ${direct.name}: AMC "${brand ?? w.name}" not on the TER page`);
      continue;
    }
    const entry: Entry = { code: w.code, name: direct.name, isin, regularCode: twins.length === 1 ? twins[0]!.code : null, key: normalizeSchemeName(direct.name) };
    const group = byAmc.get(amc.id) ?? { amc, entries: [] };
    group.entries.push(entry);
    byAmc.set(amc.id, group);
  }

  const funds: Record<string, unknown> = {};
  const incomplete: string[] = []; // AMC-months with an unreadable page: a not-found there is not conclusive
  const lastStatus = new Map<number, string>(); // watchlist code -> the last non-OK status seen
  for (const { amc, entries } of byAmc.values()) {
    let unresolved = entries.slice();
    for (const m of months.slice(0, MONTHS_TO_TRY)) {
      if (unresolved.length === 0) break;
      const { rows, complete } = terRows(amc.id, m, new Set(unresolved.map((e) => e.key)));
      if (!complete) incomplete.push(`${amc.name} ${m}`);
      for (const e of unresolved.slice()) {
        const picked = pickTerForScheme(rows, e.name);
        if (picked.status !== "OK") {
          lastStatus.set(e.code, picked.status);
          continue;
        }
        funds[String(e.code)] = { schemeName: e.name, isin: e.isin, regularSchemeCode: e.regularCode, direct: picked.direct, regular: picked.regular, asOf: picked.month };
        console.log(`${e.code} ${e.name}: Direct ${picked.direct}% vs Regular ${picked.regular}% (${picked.month})`);
        unresolved = unresolved.filter((x) => x !== e);
      }
    }
    // AMBIGUOUS: AMFI rows for the same scheme name disagree (usually option or variant), so no value is picked.
    for (const e of unresolved) report.push(`${e.code} ${e.name}: TER ${lastStatus.get(e.code) ?? "NOT_FOUND"} for ${amc.name} in the ${MONTHS_TO_TRY} newest months`);
  }

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify({
    generatedAt: new Date().toISOString(),
    source: "AMFI NAVAll.txt and AMFI monthly TER disclosure (amfiindia.com/ter-of-mf-schemes)",
    funds,
  }, null, 1));
  console.log(`wrote ${OUT}: ${Object.keys(funds).length} of ${MF_WATCHLIST.length} watchlist funds`);
  for (const line of report) console.log(`  not loaded: ${line}`);
  for (const line of incomplete) console.log(`  incomplete read (re-run to retry): ${line}`);
}

main();
