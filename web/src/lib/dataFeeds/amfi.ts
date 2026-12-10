// AMFI public feeds, parsed. Pure: the HTTP fetches and file writes live in scripts/data/fetch-amfi-ter.ts.
// Fail-closed: a line that does not parse is skipped and counted, and a TER that is ambiguous is not used.

const ISIN = /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/;
const MONTHS: Record<string, string> = { Jan: "01", Feb: "02", Mar: "03", Apr: "04", May: "05", Jun: "06", Jul: "07", Aug: "08", Sep: "09", Oct: "10", Nov: "11", Dec: "12" };

export interface NavRow {
  code: number;
  isinGrowth: string | null; // null when AMFI shows "-" or an invalid value
  isinReinvest: string | null;
  name: string;
  plan: "DIRECT" | "REGULAR" | "OTHER";
  option: string;
  nav: number; // ₹ per unit
  navDate: string; // YYYY-MM-DD
}

// "09-Dec-2026" -> "2026-12-09". Null for any other shape or an unknown month.
export function parseAmfiDate(s: string): string | null {
  const m = /^(\d{2})-([A-Za-z]{3})-(\d{4})$/.exec(s.trim());
  const mm = m ? MONTHS[m[2]!] : undefined;
  return m && mm ? `${m[3]}-${mm}-${m[1]}` : null;
}

// AMFI NAVAll.txt, 8 columns: Scheme Code;ISIN Div Payout/ISIN Growth;ISIN Div Reinvestment;Scheme Name;Plan;Option;Net Asset Value;Date.
// AMC header lines (one field) and blank lines are not schemes and are not counted as skipped.
export function parseNavAll(text: string): { rows: NavRow[]; skipped: number } {
  const rows: NavRow[] = [];
  let skipped = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("Scheme Code;")) continue;
    const f = line.split(";").map((x) => x.trim());
    if (f.length === 1) continue;
    const code = Number(f[0]);
    const nav = Number(f[6]);
    const navDate = parseAmfiDate(f[7] ?? "");
    if (f.length !== 8 || !Number.isInteger(code) || code <= 0 || !Number.isFinite(nav) || nav <= 0 || navDate === null) {
      skipped++;
      continue;
    }
    const plan = /direct/i.test(f[4]!) ? "DIRECT" : /regular/i.test(f[4]!) ? "REGULAR" : "OTHER";
    rows.push({
      code,
      isinGrowth: ISIN.test(f[1]!) ? f[1]! : null,
      isinReinvest: ISIN.test(f[2]!) ? f[2]! : null,
      name: f[3]!,
      plan,
      option: f[5]!,
      nav,
      navDate,
    });
  }
  return { rows, skipped };
}

// Scheme names compared without case, spacing or punctuation, so "ICICI Prudential Flexi Cap fund" matches "ICICI Prudential Flexi Cap Fund".
export const normalizeSchemeName = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, "");

export interface TerRow {
  Scheme_Name: string;
  D_TER: string;
  R_TER: string;
  Month: string; // MM-YYYY
  TER_Date: string; // ISO date of the day the TER applies to; the API lists one row per scheme per day
}

export type TerPick =
  | { status: "OK"; direct: number; regular: number; month: string; date: string } // month as YYYY-MM
  | { status: "NOT_FOUND" }
  | { status: "AMBIGUOUS" }; // rows on the latest date disagree; no value is used

const ter = (x: string): number | null => {
  const v = Number(x);
  return x.trim() !== "" && Number.isFinite(v) && v >= 0 && v <= 5 ? v : null;
};

// The TER in effect for a scheme: its row with the latest TER_Date. AMFI lists a row per scheme per day, so the same scheme
// can show 0.64 on one day and 0.65 on the next; the latest day wins. Rows with a missing or out-of-range ratio do not count.
export function pickTerForScheme(rows: readonly TerRow[], schemeName: string): TerPick {
  const key = normalizeSchemeName(schemeName);
  const hits = rows
    .filter((r) => normalizeSchemeName(r.Scheme_Name) === key)
    .map((r) => ({ direct: ter(r.D_TER), regular: ter(r.R_TER), month: r.Month, date: r.TER_Date }))
    .filter((h): h is { direct: number; regular: number; month: string; date: string } => h.direct !== null && h.regular !== null);
  if (hits.length === 0) return { status: "NOT_FOUND" };
  const latest = hits.reduce((a, b) => (b.date > a.date ? b : a)).date;
  const onLatest = hits.filter((h) => h.date === latest);
  const first = onLatest[0]!;
  if (onLatest.some((h) => h.direct !== first.direct || h.regular !== first.regular)) return { status: "AMBIGUOUS" };
  const m = /^(\d{2})-(\d{4})$/.exec(first.month);
  return m ? { status: "OK", direct: first.direct, regular: first.regular, month: `${m[2]}-${m[1]}`, date: first.date } : { status: "NOT_FOUND" };
}
