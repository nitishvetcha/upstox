// AMC monthly portfolio disclosure (CSV), normalised to ISIN, company name and weight %. Pure: the file read and the cache
// write live in scripts/data/import-mf-holdings.ts. Fail-closed: a row with a malformed ISIN or weight rejects the whole sheet.
// Rows with no ISIN (sub-totals, cash, headings) are not holdings and are skipped.
import type { Holding } from "../mutualFunds/holdings.ts";

const ISIN = /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/i;

// One CSV line with quoted fields, so a company name that contains a comma stays in one cell.
export function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') quoted = false;
      else cur += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { out.push(cur.trim()); cur = ""; }
    else cur += c;
  }
  out.push(cur.trim());
  return out;
}

export type HoldingsSheet = { ok: true; holdings: Holding[] } | { ok: false; error: string };

// Finds the header row (the first with an ISIN column), then reads each row below it by header name.
export function normalizeHoldingsCsv(text: string): HoldingsSheet {
  const rows = text.split(/\r?\n/).map(splitCsvLine);
  const headerAt = rows.findIndex((r) => r.some((c) => /^isin$/i.test(c)));
  if (headerAt < 0) return { ok: false, error: "no header row with an ISIN column" };
  const head = rows[headerAt]!;
  const iIsin = head.findIndex((c) => /^isin$/i.test(c));
  const iName = head.findIndex((c) => /name|company|instrument|security/i.test(c));
  // Prefer a weight column that names % or NAV, so "Market Value" is not taken for the weight.
  const iWeight = head.findIndex((c) => /%|nav/i.test(c));
  if (iName < 0 || iWeight < 0) return { ok: false, error: "header needs a name column and a % or NAV weight column" };

  const holdings: Holding[] = [];
  for (let r = headerAt + 1; r < rows.length; r++) {
    const cells = rows[r]!;
    const isin = (cells[iIsin] ?? "").trim();
    if (isin === "") continue; // sub-total, cash or heading row
    const name = (cells[iName] ?? "").trim();
    const rawWeight = (cells[iWeight] ?? "").replace(/,/g, "").trim();
    const weight = rawWeight === "" ? NaN : Number(rawWeight); // Number("") is 0, which would book a blank weight as 0%
    if (!ISIN.test(isin)) return { ok: false, error: `row ${r + 1}: malformed ISIN "${isin}"` };
    if (name === "" || !Number.isFinite(weight)) return { ok: false, error: `row ${r + 1}: missing name or weight` };
    holdings.push({ isin: isin.toUpperCase(), name, weightPct: weight });
  }
  if (holdings.length === 0) return { ok: false, error: "no holdings rows below the header" };
  return { ok: true, holdings };
}
