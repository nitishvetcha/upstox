// Monthly scheme portfolio disclosures and Direct/Regular TER, read from a local cache directory (one JSON file per scheme).
// AMCs publish these as monthly portfolio files; the cache is filled by whatever job the user runs for that. This module
// never fetches. A file that fails validation is skipped as a whole, so the scheme stays "unavailable" rather than partly
// wrong. Server-side only (it reads the file system).
import * as fs from "node:fs";
import * as path from "node:path";
import type { Holding } from "./holdings.ts";
import type { ExpenseRatio } from "./expenseDrag.ts";

export const DISCLOSURE_DIR_DEFAULT = path.join(process.cwd(), ".research-data", "mf-disclosures");
const MAX_TER_PCT = 5; // no scheme charges more than this a year; a larger figure is a units error

export interface SchemeDisclosure {
  schemeCode: number;
  asOf: string; // YYYY-MM the portfolio is as of
  holdings: Holding[];
  expenseRatio: ExpenseRatio | null;
  source: string;
}

const rate = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= MAX_TER_PCT ? v : null);

function parseTer(x: unknown, asOf: string): ExpenseRatio | null {
  if (typeof x !== "object" || x === null) return null;
  const r = x as Record<string, unknown>;
  const direct = rate(r.direct);
  const regular = rate(r.regular);
  if (direct === null && regular === null) return null;
  return { direct, regular, asOf: typeof r.asOf === "string" && /^\d{4}-\d{2}$/.test(r.asOf) ? r.asOf : asOf };
}

// Returns null for any malformed file: a missing ISIN or name, a weight outside 0-100, or weights that sum above 100.5%.
export function parseDisclosure(body: unknown): SchemeDisclosure | null {
  if (typeof body !== "object" || body === null) return null;
  const b = body as Record<string, unknown>;
  if (!Number.isInteger(b.schemeCode) || (b.schemeCode as number) <= 0) return null;
  if (typeof b.asOf !== "string" || !/^\d{4}-\d{2}$/.test(b.asOf)) return null;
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
    expenseRatio: parseTer(b.expenseRatio, b.asOf),
    source: typeof b.source === "string" && b.source.trim() !== "" ? b.source.trim() : "unspecified",
  };
}

// Every valid disclosure in the directory, keyed by scheme code. A missing directory or a bad file yields no entry.
export function loadDisclosures(dir: string = process.env.MF_DISCLOSURE_DIR ?? DISCLOSURE_DIR_DEFAULT): Map<number, SchemeDisclosure> {
  const out = new Map<number, SchemeDisclosure>();
  let files: string[];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
  } catch {
    return out;
  }
  for (const f of files) {
    try {
      const d = parseDisclosure(JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")));
      if (d) out.set(d.schemeCode, d);
    } catch {
      // Unreadable or not JSON: skipped, the scheme stays unavailable.
    }
  }
  return out;
}
