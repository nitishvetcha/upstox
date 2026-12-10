// Quarterly fundamentals: trailing EPS, P/E and P/B on the live price, the pledge warning, and the cache loader.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { loadQuarterly, parseQuarterly, pledgeWarning, priceToBook, priceToEarnings } from "./longTermQuarterly.ts";

const ISIN = "INE040A01034";
const record = (over: Record<string, unknown> = {}) => ({
  isin: ISIN,
  ttmEps: 16,
  asOf: "2026-09",
  bookValuePerShare: 200,
  roePct: 16.5,
  debtToEquity: 0.1,
  promoterPledgePct: 3,
  source: "company filings",
  ...over,
});

test("P/E is the live price over trailing EPS, and a zero or negative EPS gives no P/E", () => {
  const q = parseQuarterly(record(), ISIN);
  assert.ok(q);
  assert.equal(priceToEarnings(250, q), 15.63, "250 / 16 = 15.625, rounded to two places");
  assert.equal(priceToEarnings(250, parseQuarterly(record({ ttmEps: -2 }), ISIN)), null);
  assert.equal(priceToEarnings(250, parseQuarterly(record({ ttmEps: 0 }), ISIN)), null);
  assert.equal(priceToEarnings(null, q), null);
  assert.equal(priceToEarnings(0, q), null);
});

test("P/B is the live price over book value per share, and a missing book value gives null", () => {
  const q = parseQuarterly(record(), ISIN);
  assert.equal(priceToBook(250, q), 1.25);
  const noBook = parseQuarterly(record({ bookValuePerShare: null }), ISIN);
  assert.equal(priceToBook(250, noBook), null);
});

test("the record needs a finite ttmEps, an as-of date and the matching ISIN", () => {
  assert.equal(parseQuarterly(record({ ttmEps: undefined }), ISIN), null, "no TTM EPS");
  assert.equal(parseQuarterly(record({ ttmEps: "16" }), ISIN), null, "TTM EPS not a number");
  assert.equal(parseQuarterly(record({ asOf: "Sep 2026" }), ISIN), null, "as-of not a date");
  assert.equal(parseQuarterly(record(), "INE009A01021"), null, "a record for another ISIN");
});

test("promoter pledge above 15% is a warning, and exactly 15% is not", () => {
  assert.equal(pledgeWarning(15), false);
  assert.equal(pledgeWarning(15.1), true);
  assert.equal(pledgeWarning(null), false);
  assert.equal(parseQuarterly(record({ promoterPledgePct: 150 }), ISIN)?.promoterPledgePct, null, "above 100% is invalid and dropped on its own");
});

test("the loader reads one ISIN from the cache file, and refuses a malformed ISIN before touching the file system", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lt-quarterly-"));
  const file = path.join(dir, "quarterly-fundamentals.json");
  fs.writeFileSync(file, JSON.stringify({ [ISIN]: record(), "INE009A01021": { ...record(), isin: "INE009A01021", ttmEps: "bad" } }));
  assert.equal(loadQuarterly(ISIN, file)?.ttmEps, 16);
  assert.equal(loadQuarterly("INE009A01021", file), null, "an invalid record for this ISIN is ignored on its own");
  assert.equal(loadQuarterly("INE002A01018", file), null, "no record for this ISIN");
  assert.equal(loadQuarterly("../../etc/passwd", file), null, "a path-like ISIN is refused");
  assert.equal(loadQuarterly(ISIN, path.join(dir, "missing.json")), null, "a missing file yields nothing");
  fs.rmSync(dir, { recursive: true, force: true });
});
