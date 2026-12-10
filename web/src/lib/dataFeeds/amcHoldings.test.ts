// AMC portfolio CSV normalising: header found below any AMC preamble, quoted names kept whole, sub-total rows skipped,
// and a malformed ISIN or weight rejects the whole sheet.
import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeHoldingsCsv, splitCsvLine } from "./amcHoldings.ts";

const SHEET = [
  "PPFAS Mutual Fund - Portfolio as on 31-Oct-2026",
  "",
  "Company Name,ISIN,Industry,% to NAV,Market Value",
  "\"HDFC Bank Ltd., (Banking)\",INE040A01034,Financial,9.10,1200.00",
  "Infosys Ltd,INE009A01021,IT,\"6.20\",800.00",
  "Sub Total,,,15.30,2000.00",
  "Cash & Cash Equivalents,,,0.70,90.00",
].join("\n");

test("the header is found below the preamble, quoted names keep their commas, and rows without an ISIN are skipped", () => {
  const r = normalizeHoldingsCsv(SHEET);
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.deepEqual(r.holdings, [
    { isin: "INE040A01034", name: "HDFC Bank Ltd., (Banking)", weightPct: 9.1 },
    { isin: "INE009A01021", name: "Infosys Ltd", weightPct: 6.2 },
  ]);
});

test("a malformed ISIN rejects the whole sheet, with the row named", () => {
  const r = normalizeHoldingsCsv(SHEET.replace("INE009A01021", "INE009A0102"));
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.error, /row 5: malformed ISIN/);
});

test("a missing weight, a missing name, or no header at all rejects the sheet", () => {
  assert.equal(normalizeHoldingsCsv(SHEET.replace("9.10", "")).ok, false, "blank weight");
  assert.equal(normalizeHoldingsCsv("ISIN,Weight %\nINE040A01034,9.1").ok, false, "no name column");
  assert.equal(normalizeHoldingsCsv("Just some text\nno table here").ok, false, "no header row");
  assert.equal(normalizeHoldingsCsv("Company Name,ISIN,% to NAV").ok, false, "header with no holdings below it");
});

test("a doubled quote inside a quoted cell is read as one quote", () => {
  assert.deepEqual(splitCsvLine('a,"say ""hi"", ok",c'), ["a", 'say "hi", ok', "c"]);
});
