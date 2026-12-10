// Scheme holdings and Direct/Regular TER, read from local caches the data scripts fill. Nothing here fetches.
//   .research-data/mf-holdings/<schemeCode>.json   one AMC portfolio disclosure per scheme (scripts/data/import-mf-holdings.ts)
//   .research-data/mf-ter.json                     AMFI monthly TER per Direct scheme (scripts/data/fetch-amfi-ter.ts)
// A file that fails validation is skipped as a whole, so the scheme stays "unavailable" rather than partly wrong.
// Server-side only (it reads the file system).
import * as fs from "node:fs";
import * as path from "node:path";
import type { Holding } from "./holdings.ts";
import type { ExpenseRatio } from "./expenseDrag.ts";

export const HOLDINGS_DIR_DEFAULT = path.join(process.cwd(), ".research-data", "mf-holdings");
export const TER_FILE_DEFAULT = path.join(process.cwd(), ".research-data", "mf-ter.json");
const MAX_TER_PCT = 5; // no scheme charges more than this a year; a larger figure is a units error

export interface SchemeDisclosure {
  schemeCode: number;
  asOf: string; // YYYY-MM the portfolio is as of
  holdings: Holding[]; // empty when only a TER is known for the scheme
  expenseRatio: ExpenseRatio | null;
  source: string;
}

const rate = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= MAX_TER_PCT ? v : null);
const PERIOD = /^\d{4}-\d{2}$/;

// Returns null for any malformed holdings file: a missing ISIN or name, a weight outside 0-100, or weights that sum above 100.5%.
export function parseDisclosure(body: unknown): SchemeDisclosure | null {
  if (typeof body !== "object" || body === null) return null;
  const b = body as Record<string, unknown>;
  if (!Number.isInteger(b.schemeCode) || (b.schemeCode as number) <= 0) return null;
  if (typeof b.asOf !== "string" || !PERIOD.test(b.asOf)) return null;
  if (!Array.isArray(b.holdings) || b.holdings.length === 0) return null;
  const holdings: Holding[] = [];
  for (const h of b.holdings) {
    const r = (h ?? {}) as Record<string, unknown>;
    if (typeof r.isin !== "string" || !/^[A-Z]{2}[A-Z0-9]{9}[0-9]$/i.test(r.isin.trim())) return null;
    if (typeof r.name !== "string" || r.name.trim() === "") return null;
    if (typeof r.weightPct !== "number" || !Number.isFinite(r.weightPct) || r.weightPct < 0 || r.weightPct > 100) return null;
    holdings.push({
      name: r.name.trim(),
      isin: r.isin.trim().toUpperCase(),
      symbol: typeof r.symbol === "string" && r.symbol.trim() !== "" ? r.symbol.trim() : undefined,
      weightPct: r.weightPct,
    });
  }
  if (holdings.reduce((a, h) => a + h.weightPct, 0) > 100.5) return null;
  return {
    schemeCode: b.schemeCode as number,
    asOf: b.asOf,
    holdings,
    expenseRatio: null, // TERs come from mf-ter.json, merged by loadDisclosures
    source: typeof b.source === "string" && b.source.trim() !== "" ? b.source.trim() : "unspecified",
  };
}

// mf-ter.json: { "funds": { "<schemeCode>": { "direct": 0.63, "regular": 1.52, "asOf": "2026-11" } } }. A ratio above 5% is dropped on its own.
export function parseTerFile(body: unknown): Map<number, ExpenseRatio> {
  const out = new Map<number, ExpenseRatio>();
  const funds = typeof body === "object" && body !== null ? (body as Record<string, unknown>).funds : null;
  if (typeof funds !== "object" || funds === null) return out;
  for (const [key, v] of Object.entries(funds)) {
    const code = Number(key);
    if (!Number.isInteger(code) || code <= 0 || typeof v !== "object" || v === null) continue;
    const r = v as Record<string, unknown>;
    const direct = rate(r.direct);
    const regular = rate(r.regular);
    if (direct === null && regular === null) continue;
    if (typeof r.asOf !== "string" || !PERIOD.test(r.asOf)) continue;
    out.set(code, { direct, regular, asOf: r.asOf });
  }
  return out;
}

export function loadTer(file: string = process.env.MF_TER_FILE ?? TER_FILE_DEFAULT): Map<number, ExpenseRatio> {
  try {
    return parseTerFile(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch {
    return new Map(); // missing or unreadable: every TER stays unavailable
  }
}

// Holdings files from the directory, with the TER merged in per scheme. A TER-only scheme has an empty holdings list.
export function loadDisclosures(
  dir: string = process.env.MF_HOLDINGS_DIR ?? HOLDINGS_DIR_DEFAULT,
  terFile: string = process.env.MF_TER_FILE ?? TER_FILE_DEFAULT,
): Map<number, SchemeDisclosure> {
  const out = new Map<number, SchemeDisclosure>();
  let files: string[] = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
  } catch {
    // no holdings directory yet
  }
  for (const f of files) {
    try {
      const d = parseDisclosure(JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")));
      if (d) out.set(d.schemeCode, d);
    } catch {
      // Unreadable or not JSON: skipped, the scheme stays unavailable.
    }
  }
  for (const [code, ter] of loadTer(terFile)) {
    const own = out.get(code);
    if (own) own.expenseRatio = ter;
    else out.set(code, { schemeCode: code, asOf: ter.asOf, holdings: [], expenseRatio: ter, source: "AMFI TER" });
  }
  return out;
}
