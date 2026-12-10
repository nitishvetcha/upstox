// Turns one AMC monthly portfolio disclosure into .research-data/mf-holdings/<schemeCode>.json, which holdingsFeed.ts reads.
// Accepts a CSV (header row with ISIN, a name column and a % / NAV weight column) or a JSON array of holdings.
// Writes nothing unless the sheet passes validation, so a scheme never gets a partial portfolio.
//
// Run from web/:
//   node --import tsx scripts/data/import-mf-holdings.ts <file.csv|file.json> --scheme 122639 --as-of 2026-10 --source "AMC name, monthly portfolio"
import * as fs from "node:fs";
import * as path from "node:path";
import { normalizeHoldingsCsv } from "../../src/lib/dataFeeds/amcHoldings.ts";
import { parseDisclosure } from "../../src/lib/mutualFunds/holdingsFeed.ts";

const OUT_DIR = path.join(process.cwd(), ".research-data", "mf-holdings");

function fail(msg: string): never {
  console.error(`import failed: ${msg}. Nothing was written.`);
  process.exit(1);
}

function arg(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i > 0 ? process.argv[i + 1] : undefined;
}

const file = process.argv[2];
const scheme = Number(arg("--scheme"));
const asOf = arg("--as-of");
const source = arg("--source") ?? "AMC monthly portfolio disclosure";
if (!file || !Number.isInteger(scheme) || scheme <= 0 || !asOf) {
  fail("usage: import-mf-holdings.ts <file.csv|file.json> --scheme <schemeCode> --as-of YYYY-MM [--source text]");
}

const text = fs.readFileSync(file, "utf8");
let holdings: unknown;
if (file.toLowerCase().endsWith(".json")) {
  const j = JSON.parse(text) as unknown;
  holdings = Array.isArray(j) ? j : (j as { holdings?: unknown }).holdings;
} else {
  const r = normalizeHoldingsCsv(text);
  if (!r.ok) fail(r.error);
  holdings = r.holdings;
}

const d = parseDisclosure({ schemeCode: scheme, asOf, source, holdings });
if (!d) fail("holdings failed validation (an ISIN or weight is malformed, or weights total above 100.5%)");

fs.mkdirSync(OUT_DIR, { recursive: true });
const out = path.join(OUT_DIR, `${scheme}.json`);
fs.writeFileSync(out, JSON.stringify({ schemeCode: d.schemeCode, asOf: d.asOf, source: d.source, holdings: d.holdings }, null, 1));
const total = d.holdings.reduce((a, h) => a + h.weightPct, 0);
console.log(`wrote ${out}: ${d.holdings.length} holdings, weights total ${total.toFixed(2)}%, as of ${d.asOf}`);
