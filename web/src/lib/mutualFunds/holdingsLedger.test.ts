import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { HOLDINGS_HEADER, lotTerms, parseHoldingsCsv, schemeDrift } from "./holdingsLedger.ts";

const H = HOLDINGS_HEADER.join(",");

describe("holdings CSV parsing (fail closed)", () => {
  it("returns nothing for a header-only file", () => {
    assert.deepEqual(parseHoldingsCsv(`${H}\n`), { lots: [], errors: [] });
    assert.deepEqual(parseHoldingsCsv(""), { lots: [], errors: [] });
  });

  it("reads a valid row with its line number and an optional target", () => {
    const { lots, errors } = parseHoldingsCsv(`${H}\n120503,Parag Parikh Flexi Cap,2024-03-01,100,50000,60\n120504,Other Fund,2024-04-01,10,5000,`);
    assert.deepEqual(errors, []);
    assert.equal(lots.length, 2);
    assert.deepEqual(lots[0], { line: 2, schemeCode: 120503, schemeName: "Parag Parikh Flexi Cap", purchaseDate: "2024-03-01", units: 100, investedAmount: 50000, targetWeightPct: 60 });
    assert.equal(lots[1]!.targetWeightPct, null);
  });

  it("rejects a wrong header and returns no lots", () => {
    const r = parseHoldingsCsv("code,name\n120503,X");
    assert.equal(r.lots.length, 0);
    assert.match(r.errors[0]!, /header must be/);
  });

  it("skips each bad row with a reason and keeps the good ones", () => {
    const text = [
      H,
      "120503,A,2024-02-30,10,100,50",   // no such date (2024-02-30)
      "120503,A,2024-03-01,0,100,50",    // units not above zero
      "120503,A,2024-03-01,10,-1,50",    // negative cost
      "120503,A,2024-03-01,10,100,120",  // target over 100
      "120503,A,2024-03-01,10,100",      // five columns
      "120503,A,2024-03-01,10,100,50",   // good: sets this scheme's target
      "120503,A,2024-03-01,10,100,40",   // target differs from the scheme's target
      "120503,A,2024-03-01,10,100,50",   // good
    ].join("\n");
    const { lots, errors } = parseHoldingsCsv(text);
    assert.deepEqual(lots.map((l) => l.line), [7, 9]);
    assert.equal(errors.length, 6);
    assert.match(errors[0]!, /line 2: purchaseDate/);
    assert.match(errors[5]!, /line 8: targetWeightPct differs/);
  });
});

describe("LTCG/STCG badge per lot", () => {
  it("is LTCG from the 12-month anniversary and STCG with days to go before it", () => {
    const { lots } = parseHoldingsCsv(`${H}\n1,A,2024-06-10,10,100,\n1,A,2025-01-15,10,100,`);
    const [old, recent] = lotTerms(lots, "2025-06-10");
    assert.equal(old!.term, "LTCG");
    const r = lotTerms(lots, "2025-06-01")[1]!;
    assert.deepEqual([r.term, r.ltcgFrom, r.daysToLtcg], ["STCG", "2026-01-15", 228]);
    assert.equal(recent!.term, "STCG");
  });
});

describe("allocation drift per scheme", () => {
  const { lots } = parseHoldingsCsv(`${H}\n1,Alpha,2024-01-01,10,100,60\n1,Alpha,2024-06-01,5,50,60\n2,Beta,2024-01-01,10,100,40`);

  it("weights by units × latest NAV and warns beyond 5 points either way", () => {
    // Alpha 15 units × 100 = 1,500; Beta 10 × 50 = 500; total 2,000 → Alpha 75% (target 60), Beta 25% (target 40).
    const [a, b] = schemeDrift(lots, new Map([[1, 100], [2, 50]]));
    assert.equal(a!.currentPct, 75);
    assert.equal(a!.driftPts, 15);
    assert.equal(a!.warning, "drift +15 pts from 60% target");
    assert.equal(b!.currentPct, 25);
    assert.equal(b!.warning, "drift -15 pts from 40% target");
  });

  it("marks a scheme with no NAV as unavailable and leaves it out of the weights", () => {
    const [a, b] = schemeDrift(lots, new Map([[1, 100], [2, null]]));
    assert.equal(b!.currentValue, null);
    assert.equal(b!.warning, "NAV unavailable");
    assert.equal(a!.currentPct, 100);
  });

  it("gives no warning inside the 5-point band, and none for a scheme without a target", () => {
    const { lots: l2 } = parseHoldingsCsv(`${H}\n1,Alpha,2024-01-01,10,100,50\n2,Beta,2024-01-01,10,100,`);
    const [a, b] = schemeDrift(l2, new Map([[1, 100], [2, 100]]));
    assert.equal(a!.currentPct, 50);
    assert.equal(a!.warning, null);
    assert.equal(b!.targetPct, null);
    assert.equal(b!.warning, null);
  });
});
