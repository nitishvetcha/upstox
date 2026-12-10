// Quarterly fundamentals per ISIN, read from .research-data/quarterly-fundamentals.json (one object keyed by ISIN). The file is
// filled by scripts/data/import-quarterly-fundamentals.ts (from a CSV) or scripts/data/fetch-nse-fundamentals.ts; nothing here
// fetches. Trailing twelve-month EPS and book value per share let P/E and P/B be computed from the live price. A record that
// fails validation is ignored as a whole, so the valuation falls back to the served key ratios rather than to a half-valid record.
// Server-side only (it reads the file system).
import * as fs from "node:fs";
import * as path from "node:path";

export const QUARTERLY_FILE_DEFAULT = path.join(process.cwd(), ".research-data", "quarterly-fundamentals.json");
export const PLEDGE_WARN_PCT = 15; // promoter pledge above this is a risk warning

export interface QuarterlyFundamentals {
  isin: string;
  ttmEps: number; // trailing twelve-month basic EPS, ₹ per share (may be zero or negative: P/E is then null)
  bookValuePerShare: number | null; // ₹ per share at the as-of date
  roePct: number | null;
  debtToEquity: number | null;
  promoterPledgePct: number | null; // share of promoter holding pledged, 0-100
  asOf: string; // YYYY-MM or YYYY-MM-DD
  source: string;
}

const ISIN = /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/;
const AS_OF = /^\d{4}-\d{2}(-\d{2})?$/;
const finiteOrNull = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

// Null unless the record has a finite ttmEps and an as-of date. Optional fields that are malformed become null on their own.
export function parseQuarterly(body: unknown, expectedIsin?: string): QuarterlyFundamentals | null {
  if (typeof body !== "object" || body === null) return null;
  const b = body as Record<string, unknown>;
  if (typeof b.isin !== "string" || !ISIN.test(b.isin)) return null;
  if (expectedIsin !== undefined && b.isin !== expectedIsin) return null;
  const ttmEps = finiteOrNull(b.ttmEps);
  if (ttmEps === null) return null;
  if (typeof b.asOf !== "string" || !AS_OF.test(b.asOf)) return null;
  const bvps = finiteOrNull(b.bookValuePerShare);
  const de = finiteOrNull(b.debtToEquity);
  const pledge = finiteOrNull(b.promoterPledgePct);
  return {
    isin: b.isin,
    ttmEps,
    bookValuePerShare: bvps !== null && bvps > 0 ? bvps : null,
    roePct: finiteOrNull(b.roePct),
    debtToEquity: de !== null && de >= 0 ? de : null,
    promoterPledgePct: pledge !== null && pledge >= 0 && pledge <= 100 ? pledge : null,
    asOf: b.asOf,
    source: typeof b.source === "string" && b.source.trim() !== "" ? b.source.trim() : "unspecified",
  };
}

// Price over trailing EPS. Null when the price is missing or TTM EPS is zero or negative, since a P/E is not meaningful then.
export function priceToEarnings(ltp: number | null | undefined, q: QuarterlyFundamentals | null): number | null {
  if (!q || ltp == null || !(ltp > 0) || !(q.ttmEps > 0)) return null;
  return Math.round((ltp / q.ttmEps) * 100) / 100;
}

// Price over book value per share. Null when either is missing or non-positive.
export function priceToBook(ltp: number | null | undefined, q: QuarterlyFundamentals | null): number | null {
  if (!q || ltp == null || !(ltp > 0) || q.bookValuePerShare === null) return null;
  return Math.round((ltp / q.bookValuePerShare) * 100) / 100;
}

export const pledgeWarning = (pct: number | null | undefined): boolean => pct != null && pct > PLEDGE_WARN_PCT;

// The record for one ISIN from the cache file. Null when the ISIN is malformed, the file is absent or unreadable, or the record is invalid.
// shortcut: the file is read on every call, which is fine for the weekly scan; cache the parsed file once it grows.
export function loadQuarterly(isin: string, file: string = process.env.LONG_TERM_QUARTERLY_FILE ?? QUARTERLY_FILE_DEFAULT): QuarterlyFundamentals | null {
  if (!ISIN.test(isin)) return null;
  try {
    const all = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    return parseQuarterly(all[isin], isin);
  } catch {
    return null;
  }
}
