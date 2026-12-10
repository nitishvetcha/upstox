// Holdings cache and the TER file: parsing rejects a whole holdings file on any bad holding, a TER above 5% is dropped
// on its own, and the loader merges both per scheme without failing on a bad file.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { loadDisclosures, parseDisclosure, parseTerFile } from "./holdingsFeed.ts";

const ISIN_A = "INE040A01034";
const ISIN_B = "INE009A01021";
const good = () => ({
  schemeCode: 122639,
  asOf: "2026-10",
  source: "AMC monthly disclosure",
  holdings: [
    { isin: ISIN_A, name: "HDFC Bank", symbol: "HDFCBANK", weightPct: 9.1 },
    { isin: ISIN_B.toLowerCase(), name: "Infosys", weightPct: 6.2 },
  ],
});

test("a valid holdings file parses, with ISINs upper-cased and no TER of its own", () => {
  const d = parseDisclosure(good());
  assert.ok(d);
  assert.equal(d.schemeCode, 122639);
  assert.equal(d.asOf, "2026-10");
  assert.equal(d.holdings[1]!.isin, ISIN_B);
  assert.equal(d.holdings[0]!.symbol, "HDFCBANK");
  assert.equal(d.expenseRatio, null, "TERs come from mf-ter.json, not the holdings file");
});

test("any malformed holding rejects the whole holdings file, so the scheme stays unavailable", () => {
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

test("the TER file keeps each valid ratio, drops a ratio above 5% on its own, and drops a scheme with neither", () => {
  const ters = parseTerFile({
    funds: {
      "122639": { direct: 0.63, regular: 1.52, asOf: "2026-10" },
      "148990": { direct: 63, regular: 1.9, asOf: "2026-10" }, // 63 is a units error: only the Direct ratio goes
      "149094": { direct: null, regular: null, asOf: "2026-10" },
      "120716": { direct: 0.2, regular: 1.0, asOf: "Oct 2026" }, // bad as-of: the scheme is dropped
      "not-a-code": { direct: 0.2, regular: 1.0, asOf: "2026-10" },
    },
  });
  assert.deepEqual(ters.get(122639), { direct: 0.63, regular: 1.52, asOf: "2026-10" });
  assert.deepEqual(ters.get(148990), { direct: null, regular: 1.9, asOf: "2026-10" });
  assert.equal(ters.has(149094), false);
  assert.equal(ters.has(120716), false);
  assert.equal(ters.size, 2);
});

test("the loader merges holdings with the TER per scheme, keeps a TER-only scheme with no holdings, and skips bad files", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mf-holdings-"));
  const terFile = path.join(dir, "mf-ter.json");
  fs.mkdirSync(path.join(dir, "mf-holdings"));
  fs.writeFileSync(path.join(dir, "mf-holdings", "122639.json"), JSON.stringify(good()));
  fs.writeFileSync(path.join(dir, "mf-holdings", "bad.json"), "{not json");
  fs.writeFileSync(path.join(dir, "mf-holdings", "other.json"), JSON.stringify({ ...good(), schemeCode: 1, asOf: "x" }));
  fs.writeFileSync(terFile, JSON.stringify({ funds: { "122639": { direct: 0.63, regular: 1.52, asOf: "2026-10" }, "148990": { direct: 0.5, regular: 1.5, asOf: "2026-10" } } }));

  const loaded = loadDisclosures(path.join(dir, "mf-holdings"), terFile);
  assert.deepEqual([...loaded.keys()].sort((a, b) => a - b), [122639, 148990]);
  assert.equal(loaded.get(122639)!.holdings.length, 2);
  assert.deepEqual(loaded.get(122639)!.expenseRatio, { direct: 0.63, regular: 1.52, asOf: "2026-10" });
  assert.deepEqual(loaded.get(148990)!.holdings, [], "TER-only scheme: no holdings, so overlap stays unavailable");
  assert.deepEqual(loaded.get(148990)!.expenseRatio, { direct: 0.5, regular: 1.5, asOf: "2026-10" });

  const noFiles = loadDisclosures(path.join(dir, "missing"), path.join(dir, "missing.json"));
  assert.equal(noFiles.size, 0, "a missing directory and TER file give no entries, not an error");
  fs.rmSync(dir, { recursive: true, force: true });
});
