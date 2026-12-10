// Quarterly fundamentals CSV -> records keyed by ISIN, for longTermQuarterly.ts. Pure: the file reads and the cache write live in
// scripts/data/import-quarterly-fundamentals.ts. Fail-closed: one malformed row rejects the whole sheet, so the cache never gets a
// partial import. Each row is checked by parseQuarterly, the same validator the server uses when it reads the cache.
import { parseQuarterly, type QuarterlyFundamentals } from "../services/longTermQuarterly.ts";
import { splitCsvLine } from "./amcHoldings.ts";

export type QuarterlySheet = { ok: true; records: QuarterlyFundamentals[] } | { ok: false; error: string };

// Header names: symbol or isin (one required), ttmEps and asOfDate required; bvps, roe, debtToEquity, promoterPledgePct optional.
// symbolToIsin maps an NSE symbol to its ISIN (from the NSE equity master); an unknown symbol rejects the sheet.
export function normalizeQuarterlyCsv(text: string, symbolToIsin: ReadonlyMap<string, string>, source: string): QuarterlySheet {
  const rows = text.split(/\r?\n/).filter((l) => l.trim() !== "").map(splitCsvLine);
  if (rows.length < 2) return { ok: false, error: "no data rows" };
  const head = rows[0]!.map((c) => c.trim().toLowerCase());
  const col = (name: string) => head.indexOf(name.toLowerCase());
  const iSymbol = col("symbol");
  const iIsin = col("isin");
  const iEps = col("ttmEps");
  const iAsOf = col("asOfDate");
  if ((iSymbol < 0 && iIsin < 0) || iEps < 0 || iAsOf < 0) {
    return { ok: false, error: "header needs symbol or isin, plus ttmEps and asOfDate" };
  }
  const num = (v: string | undefined): number | null => (v === undefined || v.trim() === "" ? null : Number(v));
  const records: QuarterlyFundamentals[] = [];
  for (let r = 1; r < rows.length; r++) {
    const cells = rows[r]!;
    const at = (i: number) => (i < 0 ? undefined : cells[i]);
    const isin = iIsin >= 0 ? at(iIsin)?.trim().toUpperCase() : symbolToIsin.get(at(iSymbol)!.trim().toUpperCase());
    if (!isin) return { ok: false, error: `row ${r + 1}: no ISIN for ${at(iSymbol) ?? "(blank)"}` };
    // A non-blank numeric cell that is not a number rejects the row; a blank one is null.
    const nums = ["ttmEps", "bvps", "roe", "debtToEquity", "promoterPledgePct"].map((n) => at(col(n)));
    if (nums.some((v) => v !== undefined && v.trim() !== "" && !Number.isFinite(Number(v)))) {
      return { ok: false, error: `row ${r + 1} (${isin}): a numeric cell is not a number` };
    }
    const rec = parseQuarterly({
      isin,
      ttmEps: num(at(iEps)),
      asOf: at(iAsOf)?.trim(),
      bookValuePerShare: num(at(col("bvps"))),
      roePct: num(at(col("roe"))),
      debtToEquity: num(at(col("debtToEquity"))),
      promoterPledgePct: num(at(col("promoterPledgePct"))),
      source,
    }, isin);
    if (!rec) return { ok: false, error: `row ${r + 1} (${isin}): ttmEps, asOfDate or a ratio is malformed` };
    records.push(rec);
  }
  return { ok: true, records };
}
