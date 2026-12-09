// Stock overlap between two funds. Unavailable holdings are never reported as zero overlap.
import { test } from "node:test";
import assert from "node:assert/strict";
import { holdingsOverlapPct, OVERLAP_FLAG_PCT } from "./holdings.ts";

test("overlap is the sum of the smaller weight for each stock both funds hold", () => {
  const a = [{ name: "HDFC Bank", weightPct: 10 }, { name: "Infosys", weightPct: 6 }, { name: "ITC", weightPct: 4 }];
  const b = [{ name: "HDFC Bank", weightPct: 7 }, { name: "Infosys", weightPct: 9 }, { name: "Tata Steel", weightPct: 5 }];
  assert.equal(holdingsOverlapPct(a, b), 7 + 6, "HDFC counts 7, Infosys counts 6; ITC and Tata Steel are held by one fund only");
});

test("names are matched ignoring case and punctuation", () => {
  assert.equal(holdingsOverlapPct([{ name: "L&T", weightPct: 5 }], [{ name: "l t", weightPct: 8 }]), 5);
});

test("missing or empty holdings give null, not zero", () => {
  const a = [{ name: "HDFC Bank", weightPct: 10 }];
  assert.equal(holdingsOverlapPct(null, a), null);
  assert.equal(holdingsOverlapPct(a, undefined), null);
  assert.equal(holdingsOverlapPct(a, []), null);
  assert.equal(holdingsOverlapPct([{ name: "X", weightPct: 1 }], a), 0, "two real portfolios with nothing in common really are 0%");
});

test("the flag threshold is 35%", () => {
  assert.equal(OVERLAP_FLAG_PCT, 35);
});
