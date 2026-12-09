// Redemption rules read from category and name: ELSS lock-in, equity exit load, and the 365-day window.
import { test } from "node:test";
import assert from "node:assert/strict";
import { elssUnlockDate, exitLoadApplies, exitLoadEnds, isElss } from "./rules.ts";

test("ELSS is recognised from the category or the name, and never by accident", () => {
  assert.equal(isElss("Equity Scheme - ELSS", "Axis Long Term Equity Fund - Direct Plan - Growth"), true);
  assert.equal(isElss(null, "Mirae Tax Saver Fund - Direct Plan - Growth"), true);
  assert.equal(isElss("Equity Scheme - Flexi Cap Fund", "Parag Parikh Flexi Cap Fund - Direct Plan - Growth"), false);
});

test("exit load applies to equity schemes outside ELSS, and not to hybrids or ELSS", () => {
  assert.equal(exitLoadApplies("Equity Scheme - Flexi Cap Fund", "Flexi - Direct Plan - Growth"), true);
  assert.equal(exitLoadApplies("Equity Scheme - ELSS", "Axis Long Term Equity - Direct Plan - Growth"), false, "ELSS has a lock-in instead");
  assert.equal(exitLoadApplies("Hybrid Scheme - Balanced Advantage", "ICICI BA - Direct Plan - Growth"), false);
  assert.equal(exitLoadApplies(null, "Unknown - Direct Plan - Growth"), false);
});

test("the exit load window ends 365 days after purchase, across a leap year", () => {
  assert.equal(exitLoadEnds("2026-12-09"), "2027-12-09");
  assert.equal(exitLoadEnds("2027-03-01"), "2028-02-29", "2028 is a leap year: 365 days is 29 February 2028");
});

test("an ELSS purchase unlocks three years on, and a leap day falls back to 28 February", () => {
  assert.equal(elssUnlockDate("2026-12-09"), "2029-12-09");
  assert.equal(elssUnlockDate("2024-02-29"), "2027-02-28");
});
