// Imports a quarterly fundamentals CSV into .research-data/quarterly-fundamentals.json, keyed by ISIN, which longTermQuarterly.ts reads.
// Rows are merged by ISIN: the file's rows replace existing records for the same ISINs and leave the others alone.
// Writes nothing unless every row passes validation. With no import, the valuation keeps the Upstox repriced P/E and P/B.
//
// Columns: symbol or isin, ttmEps, asOfDate (YYYY-MM or YYYY-MM-DD), and optionally bvps, roe, debtToEquity, promoterPledgePct.
// Run from web/:
//   node --import tsx scripts/data/import-quarterly-fundamentals.ts <file.csv> --source "company filings, Q2 FY27" [--equity-master <EQUITY_L.csv>]
import * as fs from "node:fs";
import * as path from "node:path";
import { normalizeQuarterlyCsv } from "../../src/lib/dataFeeds/quarterlyFundamentalsCsv.ts";
import { splitCsvLine } from "../../src/lib/dataFeeds/amcHoldings.ts";
import type { QuarterlyFundamentals } from "../../src/lib/services/longTermQuarterly.ts";

const RESEARCH = path.join(process.cwd(), ".research-data");
const OUT_FILE = path.join(RESEARCH, "quarterly-fundamentals.json");
const EQUITY_MASTER_DEFAULT = path.join(RESEARCH, "nse-equity-master-2026-11-08", "EQUITY_L.csv");

function fail(msg: string): never {
  console.error(`import failed: ${msg}. Nothing was written.`);
  process.exit(1);
}

function arg(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i > 0 ? process.argv[i + 1] : undefined;
}

const file = process.argv[2];
const source = arg("--source");
if (!file || !source) fail("usage: import-quarterly-fundamentals.ts <file.csv> --source <text> [--equity-master <EQUITY_L.csv>]");

// NSE symbol -> ISIN, from the equity master (SYMBOL and ISIN NUMBER columns).
const masterPath = arg("--equity-master") ?? EQUITY_MASTER_DEFAULT;
const master = fs.readFileSync(masterPath, "utf8").split(/\r?\n/).map(splitCsvLine);
const mHead = master[0] ?? [];
const iSym = mHead.indexOf("SYMBOL");
const iIsin = mHead.indexOf("ISIN NUMBER");
if (iSym < 0 || iIsin < 0) fail(`${masterPath} has no SYMBOL and ISIN NUMBER columns`);
const symbolToIsin = new Map(master.slice(1).filter((r) => r[iSym] && r[iIsin]).map((r) => [r[iSym]!.toUpperCase(), r[iIsin]!.toUpperCase()]));

const sheet = normalizeQuarterlyCsv(fs.readFileSync(file, "utf8"), symbolToIsin, source);
if (!sheet.ok) fail(sheet.error);

let existing: Record<string, QuarterlyFundamentals> = {};
if (fs.existsSync(OUT_FILE)) {
  try {
    existing = JSON.parse(fs.readFileSync(OUT_FILE, "utf8")) as Record<string, QuarterlyFundamentals>;
  } catch {
    fail(`${OUT_FILE} exists but is not valid JSON; move it aside and retry`);
  }
}
for (const r of sheet.records) existing[r.isin] = r;

fs.mkdirSync(RESEARCH, { recursive: true });
const tmp = `${OUT_FILE}.tmp`;
fs.writeFileSync(tmp, JSON.stringify(existing, null, 1));
fs.renameSync(tmp, OUT_FILE);
console.log(`wrote ${OUT_FILE}: ${sheet.records.length} rows imported, ${Object.keys(existing).length} records in total`);
