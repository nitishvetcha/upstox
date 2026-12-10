// Disclosure cache: parsing rejects a whole file on any bad holding, and the loader skips bad files without failing.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { loadDisclosures, parseDisclosure } from "./holdingsFeed.ts";

const ISIN_A = "INE040A01034";
const ISIN_B = "INE009A01021";
const good = () => ({
  schemeCode: 122639,
  asOf: "2026-10",
  source: "AMC monthly disclosure",
  expenseRatio: { direct: 0.63, regular: 1.52 },
  holdings: [
    { isin: ISIN_A, name: "HDFC Bank", symbol: "HDFCBANK", weightPct: 9.1 },
    { isin: ISIN_B.toLowerCase(), name: "Infosys", weightPct: 6.2 },
  ],
});

test("a valid disclosure parses, with ISINs upper-cased and the TER as served", () => {
  const d = parseDisclosure(good());
  assert.ok(d);
  assert.equal(d.schemeCode, 122639);
  assert.equal(d.asOf, "2026-10");
  assert.equal(d.holdings[1]!.isin, ISIN_B);
  assert.equal(d.holdings[0]!.symbol, "HDFCBANK");
  assert.deepEqual(d.expenseRatio, { direct: 0.63, regular: 1.52, asOf: "2026-10" });
});

test("any malformed holding rejects the whole disclosure, so the scheme stays unavailable", () => {
  const bad: [string, (b: ReturnType<typeof good>) => void][] = [
    ["no schemeCode", (b) => { (b as { schemeCode?: number }).schemeCode = undefined; }],
    ["bad as-of", (b) => { b.asOf = "Oct 2026"; }],
    ["bad ISIN", (b) => { b.holdings[0]!.isin = "NOTANISIN"; }],
    ["weight above 100", (b) => { b.holdings[0]!.weightPct = 120; }],
    ["weights above 100.5 in total", (b) => { b.holdings[0]!.weightPct = 99; b.holdings[1]!.weightPct = 5; }],
    ["no holdings", (b) => { b.holdings = []; }],
  ];
  for (const [label, mutate] of bad) {
    const b = good();
    mutate(b);
    assert.equal(parseDisclosure(b), null, label);
  }
});

test("a TER above 5% is a units error and is dropped on its own", () => {
  const b = good();
  b.expenseRatio = { direct: 63, regular: 1.52 } as never;
  assert.deepEqual(parseDisclosure(b)?.expenseRatio, { direct: null, regular: 1.52, asOf: "2026-10" });
  b.expenseRatio = { direct: 63, regular: 99 } as never;
  assert.equal(parseDisclosure(b)?.expenseRatio, null);
});

test("the loader reads valid files, skips invalid ones, and returns nothing for a missing directory", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mf-disclosures-"));
  fs.writeFileSync(path.join(dir, "122639.json"), JSON.stringify(good()));
  fs.writeFileSync(path.join(dir, "bad.json"), "{not json");
  fs.writeFileSync(path.join(dir, "other.json"), JSON.stringify({ ...good(), schemeCode: 1, asOf: "x" }));
  const loaded = loadDisclosures(dir);
  assert.deepEqual([...loaded.keys()], [122639]);
  assert.equal(loadDisclosures(path.join(dir, "missing")).size, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});
