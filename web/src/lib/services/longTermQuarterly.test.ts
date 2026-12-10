// Quarterly fundamentals: four consecutive quarters, TTM EPS, P/E and P/B on the live price, and the pledge warning.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { loadQuarterly, parseQuarterly, pledgeWarning, priceToBook, priceToEarnings, ttmEps } from "./longTermQuarterly.ts";

const ISIN = "INE040A01034";
const record = (over: Record<string, unknown> = {}) => ({
  isin: ISIN,
  quarters: [
    { period: "2026-09", eps: 5 },
    { period: "2026-06", eps: 4 },
    { period: "2026-03", eps: 4 },
    { period: "2025-12", eps: 3 },
  ],
  bookValuePerShare: 200,
  roePct: 16.5,
  debtToEquity: 0.1,
  promoterPledgePct: 3,
  source: "company filings",
  ...over,
});

test("trailing EPS is the sum of the four quarters, and P/E is the live price over it", () => {
  const q = parseQuarterly(record(), ISIN);
  assert.ok(q);
  assert.equal(ttmEps(q), 16);
  assert.equal(priceToEarnings(250, q), 15.63, "250 / 16 = 15.625, rounded to two places");
  assert.equal(q.asOf, "2026-09");
});

test("P/B is the live price over book value per share, and a missing book value gives null", () => {
  const q = parseQuarterly(record(), ISIN);
  assert.equal(priceToBook(250, q), 1.25);
  const noBook = parseQuarterly(record({ bookValuePerShare: null }), ISIN);
  assert.equal(priceToBook(250, noBook), null);
});

test("a negative or zero TTM EPS gives no P/E, and a missing price gives none", () => {
  const loss = parseQuarterly(record({ quarters: [{ period: "2026-09", eps: -2 }, { period: "2026-06", eps: 1 }, { period: "2026-03", eps: 0 }, { period: "2025-12", eps: 0 }] }), ISIN);
  assert.equal(priceToEarnings(250, loss), null);
  const q = parseQuarterly(record(), ISIN);
  assert.equal(priceToEarnings(null, q), null);
  assert.equal(priceToEarnings(0, q), null);
});

test("the record must hold exactly four consecutive quarter ends, newest first, with a finite EPS each", () => {
  assert.equal(parseQuarterly(record({ quarters: record().quarters.slice(0, 3) }), ISIN), null, "three quarters");
  assert.equal(parseQuarterly(record({ quarters: [{ period: "2026-09", eps: 5 }, { period: "2026-03", eps: 4 }, { period: "2026-02", eps: 4 }, { period: "2025-12", eps: 3 }] }), ISIN), null, "a gap");
  assert.equal(parseQuarterly(record({ quarters: [{ period: "2025-12", eps: 3 }, { period: "2026-03", eps: 4 }, { period: "2026-06", eps: 4 }, { period: "2026-09", eps: 5 }] }), ISIN), null, "oldest first");
  assert.equal(parseQuarterly(record({ quarters: [{ period: "2026-09", eps: "5" }, { period: "2026-06", eps: 4 }, { period: "2026-03", eps: 4 }, { period: "2025-12", eps: 3 }] }), ISIN), null, "EPS not a number");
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
  fs.writeFileSync(file, JSON.stringify({ [ISIN]: record(), "INE009A01021": { ...record(), isin: "INE009A01021", quarters: "bad" } }));
  assert.equal(loadQuarterly(ISIN, file)?.quarters.length, 4);
  assert.equal(loadQuarterly("INE009A01021", file), null, "an invalid record for this ISIN is ignored on its own");
  assert.equal(loadQuarterly("INE002A01018", file), null, "no record for this ISIN");
  assert.equal(loadQuarterly("../../etc/passwd", file), null, "a path-like ISIN is refused");
  assert.equal(loadQuarterly(ISIN, path.join(dir, "missing.json")), null, "a missing file yields nothing");
  fs.rmSync(dir, { recursive: true, force: true });
});
