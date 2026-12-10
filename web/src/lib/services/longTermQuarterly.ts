// Quarterly fundamentals per ISIN, read from a local cache directory (one JSON file per ISIN). The cache is filled by a data
// job outside this module; nothing here fetches. Trailing four-quarter EPS and book value per share let P/E and P/B be
// computed from the live price. A file that fails validation is ignored as a whole, so the valuation falls back to the
// served key ratios rather than to a half-valid record. Server-side only (it reads the file system).
import * as fs from "node:fs";
import * as path from "node:path";

export const QUARTERLY_DIR_DEFAULT = path.join(process.cwd(), ".research-data", "long-term-quarterly");
export const PLEDGE_WARN_PCT = 15; // promoter pledge above this is a risk warning

export interface QuarterEps {
  period: string; // quarter end, YYYY-MM (e.g. "2026-09")
  eps: number; // reported basic EPS for that quarter, ₹
}

export interface QuarterlyFundamentals {
  isin: string;
  quarters: QuarterEps[]; // exactly four consecutive quarters, newest first
  bookValuePerShare: number | null; // ₹ at the newest quarter end
  roePct: number | null;
  debtToEquity: number | null;
  promoterPledgePct: number | null; // share of promoter holding pledged, 0-100
  asOf: string; // newest quarter, YYYY-MM
  source: string;
}

const ISIN = /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/;
const PERIOD = /^\d{4}-\d{2}$/;

// Months from an earlier quarter end to a later one, as (year * 12 + month) difference.
const monthIndex = (p: string) => Number(p.slice(0, 4)) * 12 + Number(p.slice(5, 7));
const finiteOrNull = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

// Null unless the record has exactly four consecutive quarter ends, newest first, each with a finite EPS. Optional fields that
// are malformed become null on their own; the EPS series never does.
export function parseQuarterly(body: unknown, expectedIsin?: string): QuarterlyFundamentals | null {
  if (typeof body !== "object" || body === null) return null;
  const b = body as Record<string, unknown>;
  if (typeof b.isin !== "string" || !ISIN.test(b.isin)) return null;
  if (expectedIsin !== undefined && b.isin !== expectedIsin) return null;
  if (!Array.isArray(b.quarters) || b.quarters.length !== 4) return null;
  const quarters: QuarterEps[] = [];
  for (const q of b.quarters) {
    const r = (q ?? {}) as Record<string, unknown>;
    if (typeof r.period !== "string" || !PERIOD.test(r.period)) return null;
    const eps = finiteOrNull(r.eps);
    if (eps === null) return null;
    quarters.push({ period: r.period, eps });
  }
  for (let i = 1; i < quarters.length; i++) {
    // Newest first: each quarter must be exactly three months before the one before it.
    if (monthIndex(quarters[i - 1]!.period) - monthIndex(quarters[i]!.period) !== 3) return null;
  }
  const bvps = finiteOrNull(b.bookValuePerShare);
  const de = finiteOrNull(b.debtToEquity);
  const pledge = finiteOrNull(b.promoterPledgePct);
  return {
    isin: b.isin,
    quarters,
    bookValuePerShare: bvps !== null && bvps > 0 ? bvps : null,
    roePct: finiteOrNull(b.roePct),
    debtToEquity: de !== null && de >= 0 ? de : null,
    promoterPledgePct: pledge !== null && pledge >= 0 && pledge <= 100 ? pledge : null,
    asOf: quarters[0]!.period,
    source: typeof b.source === "string" && b.source.trim() !== "" ? b.source.trim() : "unspecified",
  };
}

// Sum of the four quarterly EPS figures, ₹ per share.
export const ttmEps = (q: QuarterlyFundamentals): number => q.quarters.reduce((a, x) => a + x.eps, 0);

// Price over trailing EPS. Null when the price is missing or TTM EPS is zero or negative, since a P/E is not meaningful then.
export function priceToEarnings(ltp: number | null | undefined, q: QuarterlyFundamentals | null): number | null {
  if (!q || ltp == null || !(ltp > 0)) return null;
  const e = ttmEps(q);
  return e > 0 ? Math.round((ltp / e) * 100) / 100 : null;
}

// Price over book value per share. Null when either is missing or non-positive.
export function priceToBook(ltp: number | null | undefined, q: QuarterlyFundamentals | null): number | null {
  if (!q || ltp == null || !(ltp > 0) || q.bookValuePerShare === null) return null;
  return Math.round((ltp / q.bookValuePerShare) * 100) / 100;
}

export const pledgeWarning = (pct: number | null | undefined): boolean => pct != null && pct > PLEDGE_WARN_PCT;

// Reads <ISIN>.json from the cache directory. The ISIN is checked before it is used in a path. Null when absent or invalid.
export function loadQuarterly(isin: string, dir: string = process.env.LONG_TERM_QUARTERLY_DIR ?? QUARTERLY_DIR_DEFAULT): QuarterlyFundamentals | null {
  if (!ISIN.test(isin)) return null;
  try {
    return parseQuarterly(JSON.parse(fs.readFileSync(path.join(dir, `${isin}.json`), "utf8")), isin);
  } catch {
    return null;
  }
}
