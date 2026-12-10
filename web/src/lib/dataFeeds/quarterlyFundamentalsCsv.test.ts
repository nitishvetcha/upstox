// Quarterly fundamentals CSV: symbol or ISIN mapping, blank ratios as null, and fail-closed on any malformed row.
import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeQuarterlyCsv } from "./quarterlyFundamentalsCsv.ts";

const ISIN = "INE040A01034";
const map = new Map([["TESTCO", ISIN]]);
const header = "symbol,ttmEps,asOfDate,bvps,roe,debtToEquity,promoterPledgePct";

test("a symbol row maps to its ISIN, and blank ratios stay null", () => {
  const r = normalizeQuarterlyCsv(`${header}\nTESTCO,16,2026-09-30,200,16.5,,3\n`, map, "filings");
  assert.ok(r.ok);
  assert.equal(r.records.length, 1);
  assert.equal(r.records[0]!.isin, ISIN);
  assert.equal(r.records[0]!.ttmEps, 16);
  assert.equal(r.records[0]!.bookValuePerShare, 200);
  assert.equal(r.records[0]!.debtToEquity, null, "blank cell");
  assert.equal(r.records[0]!.asOf, "2026-09-30");
});

test("an isin column is used directly, and quoted fields keep their commas", () => {
  const r = normalizeQuarterlyCsv(`isin,ttmEps,asOfDate,source\n${ISIN},16,2026-09,"a, b"\n`, new Map(), "filings");
  assert.ok(r.ok);
  assert.equal(r.records[0]!.isin, ISIN);
});

test("an unknown symbol, a missing TTM EPS or a non-numeric cell rejects the whole sheet", () => {
  assert.equal(normalizeQuarterlyCsv(`${header}\nNOPE,16,2026-09,,,,\n`, map, "f").ok, false, "unknown symbol");
  assert.equal(normalizeQuarterlyCsv(`${header}\nTESTCO,,2026-09,,,,\n`, map, "f").ok, false, "blank TTM EPS");
  assert.equal(normalizeQuarterlyCsv(`${header}\nTESTCO,16,2026-09,abc,,,\n`, map, "f").ok, false, "book value not a number");
  assert.equal(normalizeQuarterlyCsv(`${header}\nTESTCO,16,2026-09,,,,\nTESTCO,x,2026-09,,,,\n`, map, "f").ok, false, "one bad row of two");
});

test("a sheet without the needed header columns is rejected", () => {
  assert.equal(normalizeQuarterlyCsv("name,eps\nA,1\n", map, "f").ok, false);
});
